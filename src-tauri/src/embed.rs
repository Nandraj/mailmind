use crate::db::Db;
use crate::mail::MessageSummary;
use crate::models::{key_entry, local_only, row_model, ModelConfig, COLS};
use serde::Serialize;
use serde_json::{json, Value};
use std::time::Duration;
use tauri::State;

const BATCH: usize = 16;
const MAX_CHARS: usize = 1000;

fn default_embedding_model(db: &Db) -> Result<ModelConfig, String> {
    let conn = db.0.lock().unwrap();
    conn.query_row(
        &format!("SELECT {COLS} FROM model_configs WHERE kind='embedding' ORDER BY is_default DESC, id LIMIT 1"),
        [],
        row_model,
    )
    .map_err(|_| "No embedding model configured. Add one in the AI models tab.".to_string())
}

fn normalize(mut v: Vec<f32>) -> Vec<f32> {
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 0.0 { v.iter_mut().for_each(|x| *x /= n); }
    v
}

fn to_blob(v: &[f32]) -> Vec<u8> { v.iter().flat_map(|x| x.to_le_bytes()).collect() }
fn from_blob(b: &[u8]) -> Vec<f32> { b.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect() }
fn dot(a: &[f32], b: &[f32]) -> f32 { a.iter().zip(b).map(|(x, y)| x * y).sum() }

async fn embed_texts(db: &Db, cfg: &ModelConfig, inputs: &[String]) -> Result<Vec<Vec<f32>>, String> {
    if local_only(db) && !cfg.is_local {
        return Err("Blocked: local-only mode is on and the embedding model is not local.".into());
    }
    let key = key_entry(cfg.id).and_then(|k| k.get_password().map_err(|e| e.to_string())).ok();
    let client = reqwest::Client::builder().timeout(Duration::from_secs(120)).build().map_err(|e| e.to_string())?;
    let req = match cfg.provider.as_str() {
        "ollama" => client.post(format!("{}/api/embed", cfg.base_url)).json(&json!({"model": cfg.model, "input": inputs})),
        "openai_compat" => {
            let r = client.post(format!("{}/embeddings", cfg.base_url)).json(&json!({"model": cfg.model, "input": inputs}));
            match &key { Some(k) => r.bearer_auth(k), None => r }
        }
        p => return Err(format!("Provider '{p}' has no embeddings API; use an OpenAI-compatible or Ollama endpoint.")),
    };
    let resp = req.send().await.map_err(|e| format!("Cannot reach embedding model at {}: {e}", cfg.base_url))?;
    let status = resp.status();
    let body: Value = resp.json().await.map_err(|e| format!("Bad embedding response: {e}"))?;
    if !status.is_success() { return Err(format!("Embedding server HTTP {status}: {body}")); }

    let arr = |v: &Value| -> Option<Vec<f32>> {
        v.as_array().map(|a| a.iter().filter_map(|x| x.as_f64().map(|f| f as f32)).collect())
    };
    let vecs: Vec<Vec<f32>> = if cfg.provider == "ollama" {
        body["embeddings"].as_array().map(|a| a.iter().filter_map(arr).collect()).unwrap_or_default()
    } else {
        let mut items: Vec<&Value> = body["data"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
        items.sort_by_key(|i| i["index"].as_u64().unwrap_or(0));
        items.iter().filter_map(|i| arr(&i["embedding"])).collect()
    };
    if vecs.len() != inputs.len() || vecs.iter().any(|v| v.is_empty() || v.len() != vecs[0].len()) {
        return Err(format!("Embedding server returned {} usable vectors for {} inputs", vecs.len(), inputs.len()));
    }
    Ok(vecs.into_iter().map(normalize).collect())
}

#[derive(Serialize)]
pub struct EmbedProgress { pub done: usize, pub remaining: i64 }

/// Embeds one batch of not-yet-embedded messages (newest first). The UI calls this repeatedly until remaining == 0.
#[tauri::command]
pub async fn embed_pending(db: State<'_, Db>, batches: Option<usize>) -> Result<EmbedProgress, String> {
    let cfg = default_embedding_model(&db)?;
    let mut done = 0;
    for _ in 0..batches.unwrap_or(1) {
        let rows: Vec<(i64, String)> = {
            let conn = db.0.lock().unwrap();
            let mut stmt = conn
                .prepare(
                    "SELECT id, subject || char(10) || from_name || ' <' || from_addr || '>' || char(10) || body_text
                     FROM messages WHERE id NOT IN (SELECT message_id FROM embeddings WHERE model_id=?1)
                     ORDER BY date DESC LIMIT ?2",
                )
                .map_err(|e| e.to_string())?;
            let r = stmt.query_map(rusqlite::params![cfg.id, BATCH as i64], |r| Ok((r.get(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?
                .collect::<Result<_, _>>()
                .map_err(|e| e.to_string())?;
            r
        };
        if rows.is_empty() { break; }
        // Token counts vary wildly (URLs, non-English). If the server says the input is too large,
        // retry the batch with progressively shorter text instead of failing the whole index run.
        let mut limit = crate::settings::num(&db, "embed_max_chars", MAX_CHARS, 200, 8000);
        let vecs = loop {
            let texts: Vec<String> = rows.iter().map(|(_, t)| t.chars().take(limit).collect()).collect();
            match embed_texts(&db, &cfg, &texts).await {
                Ok(v) => break v,
                Err(e) if limit > 200 && (e.contains("too large") || e.contains("batch size") || e.contains("context")) => limit /= 2,
                Err(e) => return Err(e),
            }
        };
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for ((id, _), v) in rows.iter().zip(&vecs) {
            tx.execute(
                "INSERT OR REPLACE INTO embeddings(message_id, model_id, dim, vec) VALUES (?1,?2,?3,?4)",
                rusqlite::params![id, cfg.id, v.len() as i64, to_blob(v)],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        done += rows.len();
    }
    let conn = db.0.lock().unwrap();
    let remaining: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE id NOT IN (SELECT message_id FROM embeddings WHERE model_id=?1)",
            [cfg.id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(EmbedProgress { done, remaining })
}

#[derive(Serialize)]
pub struct Hit {
    #[serde(flatten)]
    pub summary: MessageSummary,
    pub score: f32,
}

#[tauri::command]
pub async fn semantic_search(db: State<'_, Db>, query: String, account_id: Option<i64>, limit: Option<usize>, folder: Option<String>) -> Result<Vec<Hit>, String> {
    let cfg = default_embedding_model(&db)?;
    let q = embed_texts(&db, &cfg, &[query.chars().take(MAX_CHARS).collect::<String>()]).await?.remove(0);

    let conn = db.0.lock().unwrap();
    let mut scored: Vec<(i64, f32)> = {
        let mut stmt = conn
            .prepare(
                "SELECT e.message_id, e.vec FROM embeddings e JOIN messages m ON m.id = e.message_id
                 WHERE e.model_id=?1 AND (?2 IS NULL OR m.account_id=?2)
                   AND (?3 IS NULL OR (?3='inbox' AND m.folder='INBOX') OR EXISTS (SELECT 1 FROM folders f WHERE f.account_id=m.account_id AND f.name=m.folder AND f.role=?3))",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(rusqlite::params![cfg.id, account_id, folder], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Vec<u8>>(1)?)))
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let (id, blob) = r.map_err(|e| e.to_string())?;
            let v = from_blob(&blob);
            if v.len() == q.len() { out.push((id, dot(&q, &v))); }
        }
        out
    };
    scored.sort_by(|a, b| b.1.total_cmp(&a.1));
    scored.truncate(limit.unwrap_or(50));

    let mut stmt = conn
        .prepare(
            "SELECT id, account_id, subject, from_name, from_addr, date, snippet, is_read, is_flagged, list_unsubscribe IS NOT NULL, to_addrs, has_attachments
             FROM messages WHERE id=?1",
        )
        .map_err(|e| e.to_string())?;
    let mut hits = Vec::new();
    for (id, score) in scored {
        if let Ok(summary) = stmt.query_row([id], |r| {
            Ok(MessageSummary {
                id: r.get(0)?, account_id: r.get(1)?, subject: r.get(2)?, from_name: r.get(3)?, from_addr: r.get(4)?,
                date: r.get(5)?, snippet: r.get(6)?, is_read: r.get(7)?, is_flagged: r.get(8)?, has_unsubscribe: r.get(9)?, to_addrs: r.get(10)?, has_attachments: r.get(11)?,
            })
        }) {
            hits.push(Hit { summary, score });
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn blob_roundtrip_and_cosine() {
        let a = normalize(vec![3.0, 4.0]);
        assert_eq!(from_blob(&to_blob(&a)), a);
        assert!((dot(&a, &a) - 1.0).abs() < 1e-6);
        assert!(dot(&a, &normalize(vec![-4.0, 3.0])).abs() < 1e-6);
    }
}
