use crate::db::Db;
use crate::mail::ImapSession;
use imap::types::NameAttribute;
use rusqlite::params;
use serde::Serialize;
use tauri::State;

pub const ROLES: &[&str] = &["inbox", "sent", "drafts", "archive", "junk", "trash"];

fn role_from_attr(a: &str) -> Option<&'static str> {
    match a.to_lowercase().as_str() {
        "\\sent" => Some("sent"),
        "\\drafts" => Some("drafts"),
        "\\trash" => Some("trash"),
        "\\junk" | "\\spam" => Some("junk"),
        "\\archive" | "\\all" => Some("archive"),
        _ => None,
    }
}

fn role_from_name(n: &str) -> Option<&'static str> {
    match n.to_lowercase().as_str() {
        "inbox" => Some("inbox"),
        "sent" | "sent items" | "sent messages" | "inbox.sent" | "[gmail]/sent mail" => Some("sent"),
        "drafts" | "draft" | "inbox.drafts" | "[gmail]/drafts" => Some("drafts"),
        "trash" | "deleted items" | "deleted messages" | "inbox.trash" | "[gmail]/trash" | "bin" => Some("trash"),
        "junk" | "junk email" | "junk e-mail" | "spam" | "bulk mail" | "[gmail]/spam" => Some("junk"),
        "archive" | "archives" | "[gmail]/all mail" => Some("archive"),
        _ => None,
    }
}

/// Lists the server's folders and caches which one plays each role (special-use flags first, names as fallback).
pub fn ensure_folders(db: &Db, account_id: i64, s: &mut ImapSession) -> Result<(), String> {
    let names = s.list(Some(""), Some("*")).map_err(|e| e.to_string())?;
    let mut found: Vec<(String, &'static str)> = vec![("INBOX".into(), "inbox")];
    let selectable = |n: &imap::types::Name| !n.attributes().iter().any(|a| matches!(a, NameAttribute::NoSelect));
    // Pass 1: explicit special-use attributes. Pass 2: well-known names for roles still unclaimed.
    for n in names.iter().filter(|n| selectable(n)) {
        for a in n.attributes() {
            if let NameAttribute::Custom(c) = a {
                if let Some(role) = role_from_attr(c) {
                    if !found.iter().any(|(_, r)| *r == role) { found.push((n.name().to_string(), role)); }
                }
            }
        }
    }
    for n in names.iter().filter(|n| selectable(n)) {
        if let Some(role) = role_from_name(n.name()) {
            if !found.iter().any(|(_, r)| *r == role) { found.push((n.name().to_string(), role)); }
        }
    }
    let mut conn = db.0.lock().unwrap();
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM folders WHERE account_id=?1", [account_id]).map_err(|e| e.to_string())?;
    for (name, role) in found {
        tx.execute("INSERT OR REPLACE INTO folders(account_id, name, role) VALUES (?1,?2,?3)", params![account_id, name, role])
            .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

pub fn folder_for_role(db: &Db, account_id: i64, role: &str) -> Option<String> {
    if role == "inbox" { return Some("INBOX".into()); }
    let conn = db.0.lock().unwrap();
    conn.query_row("SELECT name FROM folders WHERE account_id=?1 AND role=?2 LIMIT 1", params![account_id, role], |r| r.get(0)).ok()
}

pub fn discovered(db: &Db, account_id: i64) -> bool {
    let conn = db.0.lock().unwrap();
    conn.query_row("SELECT COUNT(*) FROM folders WHERE account_id=?1", [account_id], |r| r.get::<_, i64>(0)).map(|n| n > 1).unwrap_or(false)
}

#[derive(Serialize)]
pub struct FolderStat { pub role: String, pub unread: i64, pub total: i64 }

/// Local counts per role (across one account, or all). Always returns every role, so the UI can show empty folders.
#[tauri::command]
pub fn folder_stats(db: State<'_, Db>, account_id: Option<i64>) -> Result<Vec<FolderStat>, String> {
    let conn = db.0.lock().unwrap();
    let mut out = Vec::new();
    for role in ROLES {
        let (unread, total): (i64, i64) = conn
            .query_row(
                "SELECT COALESCE(SUM(CASE WHEN m.is_read=0 THEN 1 ELSE 0 END),0), COUNT(*) FROM messages m
                 WHERE (?1 IS NULL OR m.account_id=?1)
                   AND ((?2='inbox' AND m.folder='INBOX')
                        OR EXISTS (SELECT 1 FROM folders f WHERE f.account_id=m.account_id AND f.name=m.folder AND f.role=?2))",
                params![account_id, role],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        out.push(FolderStat { role: role.to_string(), unread, total });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roles() {
        assert_eq!(role_from_attr("\\Sent"), Some("sent"));
        assert_eq!(role_from_attr("\\All"), Some("archive"));
        assert_eq!(role_from_name("[Gmail]/Trash"), Some("trash"));
        assert_eq!(role_from_name("Projects"), None);
    }
}
