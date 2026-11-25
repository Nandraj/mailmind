use crate::db::Db;
use std::collections::HashMap;
use tauri::State;

/// Keys the UI may change. Everything else is rejected.
const ALLOWED: &[&str] = &["summary_length", "summary_instructions", "sync_size", "embed_max_chars", "ai_suggestions", "reply_tone", "reply_instructions", "signature"];

pub fn get(db: &Db, key: &str) -> Option<String> {
    let conn = db.0.lock().unwrap();
    conn.query_row("SELECT value FROM settings WHERE key=?1", [key], |r| r.get(0)).ok()
}

pub fn num(db: &Db, key: &str, default: usize, min: usize, max: usize) -> usize {
    get(db, key).and_then(|v| v.parse().ok()).unwrap_or(default).clamp(min, max)
}

#[tauri::command]
pub fn get_settings(db: State<'_, Db>) -> HashMap<String, String> {
    ALLOWED.iter().filter_map(|k| get(&db, k).map(|v| (k.to_string(), v))).collect()
}

#[tauri::command]
pub fn set_setting(db: State<'_, Db>, key: String, value: String) -> Result<(), String> {
    if !ALLOWED.contains(&key.as_str()) { return Err("unknown setting".into()); }
    if value.len() > 1000 { return Err("value too long".into()); }
    let conn = db.0.lock().unwrap();
    conn.execute(
        "INSERT INTO settings(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value=?2",
        [&key, &value],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}
