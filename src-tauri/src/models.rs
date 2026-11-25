use crate::db::Db;
use reqwest::Url;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::net::IpAddr;
use std::time::Duration;
use tauri::State;

const KEYRING_SERVICE: &str = "mailmind-models";

#[derive(Serialize, Clone)]
pub struct ModelConfig {
    pub id: i64,
    pub name: String,
    /// "chat" | "embedding"
    pub kind: String,
    /// "openai_compat" (llama.cpp, LM Studio, vLLM, OpenAI...) | "ollama" | "anthropic"
    pub provider: String,
    pub base_url: String,
    pub model: String,
    /// Computed from the URL host, never user-supplied.
    pub is_local: bool,
    pub is_default: bool,
    pub has_api_key: bool,
}

#[derive(Deserialize)]
pub struct ModelInput {
    pub id: Option<i64>,
    pub name: String,
    pub kind: String,
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub is_default: bool,
    /// None = keep existing key; Some("") = clear it.
    pub api_key: Option<String>,
}

/// True for loopback, private-LAN and *.local hosts: traffic that stays on this machine/network.
pub fn host_is_local(base_url: &str) -> bool {
    let Ok(url) = Url::parse(base_url) else { return false };
    let Some(host) = url.host_str() else { return false };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.eq_ignore_ascii_case("localhost") || host.ends_with(".local") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => ip.is_loopback(),
        Err(_) => false,
    }
}

pub fn local_only(db: &Db) -> bool {
    let conn = db.0.lock().unwrap();
    conn.query_row("SELECT value FROM settings WHERE key='local_only'", [], |r| {
        r.get::<_, String>(0)
    })
    .map(|v| v == "true")
    .unwrap_or(true) // fail closed
}

pub(crate) fn key_entry(id: i64) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, &format!("model-{id}")).map_err(|e| e.to_string())
}

pub(crate) fn row_model(r: &rusqlite::Row) -> rusqlite::Result<ModelConfig> {
    let id: i64 = r.get(0)?;
    let base_url: String = r.get(4)?;
    Ok(ModelConfig {
        id,
        name: r.get(1)?,
        kind: r.get(2)?,
        provider: r.get(3)?,
        is_local: host_is_local(&base_url),
        base_url,
        model: r.get(5)?,
        is_default: r.get(6)?,
        has_api_key: key_entry(id).and_then(|k| k.get_password().map_err(|e| e.to_string())).is_ok(),
    })
}

pub(crate) const COLS: &str = "id, name, kind, provider, base_url, model, is_default";

#[tauri::command]
pub fn list_models(db: State<'_, Db>) -> Result<Vec<ModelConfig>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare(&format!("SELECT {COLS} FROM model_configs ORDER BY kind, id"))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], row_model).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn save_model(db: State<'_, Db>, input: ModelInput) -> Result<ModelConfig, String> {
    if !matches!(input.kind.as_str(), "chat" | "embedding") {
        return Err("kind must be 'chat' or 'embedding'".into());
    }
    if !matches!(input.provider.as_str(), "openai_compat" | "ollama" | "anthropic") {
        return Err("unknown provider".into());
    }
    let base_url = input.base_url.trim().trim_end_matches('/').to_string();
    Url::parse(&base_url).map_err(|e| format!("Invalid base URL: {e}"))?;

    let id = {
        let conn = db.0.lock().unwrap();
        if input.is_default {
            conn.execute(
                "UPDATE model_configs SET is_default=0 WHERE kind=?1",
                [&input.kind],
            )
            .map_err(|e| e.to_string())?;
        }
        match input.id {
            Some(id) => {
                conn.execute(
                    "UPDATE model_configs SET name=?1, kind=?2, provider=?3, base_url=?4, model=?5, is_default=?6 WHERE id=?7",
                    params![input.name, input.kind, input.provider, base_url, input.model, input.is_default, id],
                )
                .map_err(|e| e.to_string())?;
                id
            }
            None => {
                conn.execute(
                    "INSERT INTO model_configs(name, kind, provider, base_url, model, is_local, is_default)
                     VALUES (?1,?2,?3,?4,?5,0,?6)",
                    params![input.name, input.kind, input.provider, base_url, input.model, input.is_default],
                )
                .map_err(|e| e.to_string())?;
                conn.last_insert_rowid()
            }
        }
    };
    match input.api_key.as_deref() {
        Some("") => {
            let _ = key_entry(id)?.delete_credential();
        }
        Some(k) => key_entry(id)?.set_password(k).map_err(|e| e.to_string())?,
        None => {}
    }
    let conn = db.0.lock().unwrap();
    conn.query_row(
        &format!("SELECT {COLS} FROM model_configs WHERE id=?1"),
        [id],
        row_model,
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn delete_model(db: State<'_, Db>, id: i64) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute("DELETE FROM model_configs WHERE id=?1", [id])
        .map_err(|e| e.to_string())?;
    if let Ok(k) = key_entry(id) {
        let _ = k.delete_credential();
    }
    Ok(())
}

#[tauri::command]
pub fn get_local_only(db: State<'_, Db>) -> bool {
    local_only(&db)
}

#[tauri::command]
pub fn set_local_only(db: State<'_, Db>, value: bool) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute(
        "INSERT INTO settings(key, value) VALUES ('local_only', ?1)
         ON CONFLICT(key) DO UPDATE SET value=?1",
        [if value { "true" } else { "false" }],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Connectivity check: lists models on the endpoint and reports whether the configured one is there.
#[tauri::command]
pub async fn test_model(db: State<'_, Db>, id: i64) -> Result<String, String> {
    let (cfg, strict) = {
        let conn = db.0.lock().unwrap();
        let cfg = conn
            .query_row(
                &format!("SELECT {COLS} FROM model_configs WHERE id=?1"),
                [id],
                row_model,
            )
            .map_err(|e| e.to_string())?;
        drop(conn);
        (cfg, local_only(&db))
    };
    if strict && !cfg.is_local {
        return Err("Blocked: local-only mode is on and this endpoint is not on this machine/LAN.".into());
    }
    let key = key_entry(id).and_then(|k| k.get_password().map_err(|e| e.to_string())).ok();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;

    let mut req = match cfg.provider.as_str() {
        "ollama" => client.get(format!("{}/api/tags", cfg.base_url)),
        "anthropic" => {
            let r = client
                .get(format!("{}/v1/models", cfg.base_url))
                .header("anthropic-version", "2023-06-01");
            match &key {
                Some(k) => r.header("x-api-key", k),
                None => r,
            }
        }
        _ => client.get(format!("{}/models", cfg.base_url)),
    };
    if cfg.provider == "openai_compat" {
        if let Some(k) = &key {
            req = req.bearer_auth(k);
        }
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Cannot reach {}: {e}", cfg.base_url))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Endpoint answered HTTP {status}"));
    }
    let body: serde_json::Value = resp.json().await.map_err(|e| format!("Bad JSON: {e}"))?;
    let ids: Vec<String> = body
        .get("data")
        .or_else(|| body.get("models"))
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|m| {
                    m.get("id")
                        .or_else(|| m.get("name"))
                        .or_else(|| m.get("model"))
                        .and_then(|x| x.as_str())
                        .map(String::from)
                })
                .collect()
        })
        .unwrap_or_default();
    // llama.cpp serves whatever it loaded under any alias, so a mismatch is only a hint.
    if ids.is_empty() || ids.iter().any(|i| i.contains(&cfg.model)) {
        Ok(format!("Connected. Models: {}", ids.join(", ")))
    } else {
        Ok(format!(
            "Connected, but '{}' not listed. Server reports: {}",
            cfg.model,
            ids.join(", ")
        ))
    }
}

pub fn get_model(db: &Db, id: Option<i64>) -> Result<ModelConfig, String> {
    let conn = db.0.lock().unwrap();
    let r = match id {
        Some(id) => conn.query_row(
            &format!("SELECT {COLS} FROM model_configs WHERE id=?1"),
            [id],
            row_model,
        ),
        None => conn.query_row(
            &format!("SELECT {COLS} FROM model_configs WHERE kind='chat' ORDER BY is_default DESC, id LIMIT 1"),
            [],
            row_model,
        ),
    };
    r.map_err(|_| "No chat model configured. Add one in the AI models tab.".to_string())
}

#[cfg(test)]
mod tests {
    use super::host_is_local;
    #[test]
    fn local_detection() {
        for u in ["http://127.0.0.1:8080/v1", "http://localhost:11434", "http://192.168.1.20:8080", "http://[::1]:8080", "http://mac.local:1234"] {
            assert!(host_is_local(u), "{u}");
        }
        for u in ["https://api.anthropic.com", "https://api.openai.com/v1", "http://8.8.8.8", "http://127.0.0.1.evil.com", "nonsense"] {
            assert!(!host_is_local(u), "{u}");
        }
    }
}
