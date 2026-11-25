use crate::db::Db;
use crate::mail::{connect, get_account, keyring_entry};
use base64::Engine;
use mail_parser::MessageParser;
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

const MAX_INLINE_IMAGE: usize = 3 * 1024 * 1024;

#[derive(Serialize, Clone)]
pub struct AttachmentRef {
    pub path: String,
    pub name: String,
    pub size: u64,
}

#[derive(Serialize)]
pub struct AttachmentInfo {
    /// Position among the message's attachment parts (used by save_attachment).
    pub index: usize,
    pub name: String,
    pub mime: String,
    pub size: usize,
}

#[derive(Serialize)]
pub struct MessageParts {
    pub attachments: Vec<AttachmentInfo>,
    /// Content-ID (without <>) -> data: URI for small inline images, so cid: images can be displayed.
    pub inline: HashMap<String, String>,
}

/// Downloads the full raw message from the server (blocking).
pub fn fetch_raw(db: &Db, local_id: i64) -> Result<Vec<u8>, String> {
    let (acct_id, folder, uid): (i64, String, u32) = {
        let conn = db.0.lock().unwrap();
        conn.query_row("SELECT account_id, folder, uid FROM messages WHERE id=?1", [local_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(|e| format!("Message not found: {e}"))?
    };
    let acct = { let conn = db.0.lock().unwrap(); get_account(&conn, acct_id)? };
    let pw = keyring_entry(acct_id)?.get_password().map_err(|e| format!("keychain: {e}"))?;
    let mut s = connect(&acct.imap_host, acct.imap_port, &acct.username, &pw)?;
    s.select(&folder).map_err(|e| e.to_string())?;
    let fetches = s.uid_fetch(uid.to_string(), "BODY.PEEK[]").map_err(|e| e.to_string())?;
    let raw = fetches.iter().find_map(|f| f.body().map(|b| b.to_vec())).ok_or("The server no longer has this message.")?;
    let _ = s.logout();
    Ok(raw)
}

fn clean_cid(c: &str) -> String { c.trim().trim_start_matches('<').trim_end_matches('>').to_string() }

fn safe_name(n: &str, fallback: &str) -> String {
    let base = Path::new(n).file_name().and_then(|s| s.to_str()).unwrap_or("").trim().replace(['/', '\\', '\0'], "_");
    if base.is_empty() || base == "." || base == ".." { fallback.to_string() } else { base }
}

#[tauri::command]
pub async fn message_parts(db: State<'_, Db>, id: i64) -> Result<MessageParts, String> {
    let db = db.inner().clone();
    tokio::task::spawn_blocking(move || -> Result<MessageParts, String> {
        let raw = fetch_raw(&db, id)?;
        let msg = MessageParser::default().parse(&raw).ok_or("Could not parse message")?;
        let mut out = MessageParts { attachments: vec![], inline: HashMap::new() };
        let mut inline_total = 0usize;
        for (i, part) in msg.attachments().enumerate() {
            let ct = part.content_type();
            let mime = ct.as_ref().map(|c| format!("{}/{}", c.ctype(), c.subtype().unwrap_or("octet-stream"))).unwrap_or_else(|| "application/octet-stream".into());
            let size = part.decoded_len();
            if let Some(cid) = part.content_id() {
                if mime.starts_with("image/") && size <= MAX_INLINE_IMAGE && inline_total + size <= 8 * 1024 * 1024 {
                    inline_total += size;
                    let b64 = base64::engine::general_purpose::STANDARD.encode(part.decoded());
                    out.inline.insert(clean_cid(cid), format!("data:{mime};base64,{b64}"));
                    continue; // shown inside the message, not listed as a download
                }
            }
            out.attachments.push(AttachmentInfo { index: i, name: safe_name(part.attachment_name().unwrap_or(""), &format!("attachment-{}", i + 1)), mime, size });
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn save_attachment(db: State<'_, Db>, id: i64, index: usize, path: String) -> Result<(), String> {
    let db = db.inner().clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let raw = fetch_raw(&db, id)?;
        let msg = MessageParser::default().parse(&raw).ok_or("Could not parse message")?;
        let part = msg.attachments().nth(index).ok_or("Attachment not found")?;
        std::fs::write(&path, part.decoded()).map_err(|e| format!("Could not write file: {e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Writes every non-inline attachment of a cached message into `dir` and returns where they went (for forwards and restored drafts).
pub fn extract_to_dir(db: &Db, local_id: i64, dir: &Path) -> Result<Vec<AttachmentRef>, String> {
    let raw = fetch_raw(db, local_id)?;
    extract_raw(&raw, dir)
}

pub fn extract_raw(raw: &[u8], dir: &Path) -> Result<Vec<AttachmentRef>, String> {
    let msg = MessageParser::default().parse(raw).ok_or("Could not parse message")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for (i, part) in msg.attachments().enumerate() {
        let is_inline_image = part.content_id().is_some() && part.content_type().map(|c| c.ctype() == "image").unwrap_or(false);
        if is_inline_image { continue; }
        let mut name = safe_name(part.attachment_name().unwrap_or(""), &format!("attachment-{}", i + 1));
        let mut path: PathBuf = dir.join(&name);
        if path.exists() { name = format!("{}-{}", i + 1, name); path = dir.join(&name); }
        let bytes = part.decoded();
        std::fs::write(&path, &*bytes).map_err(|e| e.to_string())?;
        out.push(AttachmentRef { path: path.to_string_lossy().into_owned(), name, size: bytes.len() as u64 });
    }
    Ok(out)
}

pub fn scratch_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("attachments");
    let unique = format!("{}-{}", chrono::Utc::now().timestamp_millis(), std::process::id());
    Ok(base.join(unique))
}

/// Name and size of files the user picked in the file dialog.
#[tauri::command]
pub fn attachment_info(paths: Vec<String>) -> Result<Vec<AttachmentRef>, String> {
    paths.into_iter().map(|p| {
        let meta = std::fs::metadata(&p).map_err(|e| format!("Cannot read {p}: {e}"))?;
        if !meta.is_file() { return Err(format!("{p} is not a file")); }
        let name = Path::new(&p).file_name().and_then(|s| s.to_str()).unwrap_or("file").to_string();
        Ok(AttachmentRef { path: p, name, size: meta.len() })
    }).collect()
}
