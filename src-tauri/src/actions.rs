use crate::db::Db;
use crate::mail::{connect, get_account, keyring_entry, ImapSession};
use imap::types::NameAttribute;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::time::Duration;
use tauri::State;

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    MarkRead,
    MarkUnread,
    Flag,
    Unflag,
    Archive,
    /// Moves to the provider's Trash folder (recoverable). Permanent deletion is deliberately not offered.
    Trash,
    /// Moves a message back to the INBOX (used from Trash/Archive).
    Restore,
    /// Permanent. Only accepted for messages already in the Trash folder; never offered to the AI.
    DeleteForever,
}

impl Action {
    fn name(self) -> &'static str {
        match self {
            Action::MarkRead => "mark_read",
            Action::MarkUnread => "mark_unread",
            Action::Flag => "flag",
            Action::Unflag => "unflag",
            Action::Archive => "archive",
            Action::Trash => "trash",
            Action::Restore => "restore",
            Action::DeleteForever => "delete_forever",
        }
    }
}

#[derive(Serialize, Default)]
pub struct ActionReport {
    pub done: usize,
    pub failed: Vec<String>,
}

struct Row {
    id: i64,
    uid: u32,
    folder: String,
    subject: String,
    from_addr: String,
    message_id: Option<String>,
}

pub(crate) fn find_folder(s: &mut ImapSession, specials: &[&str], fallbacks: &[&str]) -> Result<Option<String>, String> {
    let names = s.list(Some(""), Some("*")).map_err(|e| e.to_string())?;
    for n in names.iter() {
        let hit = n.attributes().iter().any(|a| match a {
            NameAttribute::Custom(c) => specials.iter().any(|sp| c.eq_ignore_ascii_case(sp)),
            _ => false,
        });
        if hit {
            return Ok(Some(n.name().to_string()));
        }
    }
    for fb in fallbacks {
        if let Some(n) = names.iter().find(|n| n.name().eq_ignore_ascii_case(fb)) {
            return Ok(Some(n.name().to_string()));
        }
    }
    Ok(None)
}

fn move_uids(s: &mut ImapSession, set: &str, dest: &str) -> Result<(), String> {
    if s.uid_mv(set, dest).is_ok() {
        return Ok(());
    }
    s.uid_copy(set, dest).map_err(|e| format!("copy to {dest} failed: {e}"))?;
    s.uid_store(set, "+FLAGS (\\Deleted)").map_err(|e| e.to_string())?;
    if s.uid_expunge(set).is_err() {
        s.expunge().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn log(db: &Db, account_id: i64, r: &Row, action: &str, source: &str, status: &str, dest: Option<&str>) {
    let conn = db.0.lock().unwrap();
    let _ = conn.execute(
        "INSERT INTO action_log(ts, account_id, subject, from_addr, action, source, status, local_id, message_id, folder, dest)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
        params![chrono::Utc::now().timestamp(), account_id, r.subject, r.from_addr, action, source, status, r.id, r.message_id, r.folder, dest],
    );
}

pub fn run_actions(db: &Db, ids: &[i64], action: Action, source: &str) -> Result<ActionReport, String> {
    // Gather rows grouped by (account, folder).
    let mut groups: BTreeMap<(i64, String), Vec<Row>> = BTreeMap::new();
    {
        let conn = db.0.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT id, account_id, folder, uid, subject, from_addr, message_id FROM messages WHERE id=?1")
            .map_err(|e| e.to_string())?;
        for id in ids {
            if let Ok((acct, row)) = stmt.query_row([id], |r| {
                Ok((
                    r.get::<_, i64>(1)?,
                    Row { id: r.get(0)?, folder: r.get(2)?, uid: r.get(3)?, subject: r.get(4)?, from_addr: r.get(5)?, message_id: r.get(6)? },
                ))
            }) {
                groups.entry((acct, row.folder.clone())).or_default().push(row);
            }
        }
    }

    let mut report = ActionReport::default();
    for ((acct_id, folder), rows) in groups {
        let result = (|| -> Result<Option<String>, String> {
            let acct = { let conn = db.0.lock().unwrap(); get_account(&conn, acct_id)? };
            let pw = keyring_entry(acct_id)?.get_password().map_err(|e| format!("keychain: {e}"))?;
            let mut s = connect(&acct.imap_host, acct.imap_port, &acct.username, &pw)?;
            s.select(&folder).map_err(|e| e.to_string())?;
            let set = rows.iter().map(|r| r.uid.to_string()).collect::<Vec<_>>().join(",");
            let dest: Option<String> = match action {
                Action::MarkRead => { s.uid_store(&set, "+FLAGS (\\Seen)").map_err(|e| e.to_string())?; None }
                Action::MarkUnread => { s.uid_store(&set, "-FLAGS (\\Seen)").map_err(|e| e.to_string())?; None }
                Action::Flag => { s.uid_store(&set, "+FLAGS (\\Flagged)").map_err(|e| e.to_string())?; None }
                Action::Unflag => { s.uid_store(&set, "-FLAGS (\\Flagged)").map_err(|e| e.to_string())?; None }
                Action::Trash => {
                    let dest = find_folder(&mut s, &["\\Trash"], &["Trash", "[Gmail]/Trash", "Deleted Items", "Deleted Messages", "INBOX.Trash"])?
                        .ok_or("No Trash folder found on this account")?;
                    move_uids(&mut s, &set, &dest)?;
                    Some(dest)
                }
                Action::Restore => {
                    move_uids(&mut s, &set, "INBOX")?;
                    Some("INBOX".to_string())
                }
                Action::DeleteForever => {
                    let trash = find_folder(&mut s, &["\\Trash"], &["Trash", "[Gmail]/Trash", "Deleted Items", "Deleted Messages", "INBOX.Trash"])?
                        .ok_or("No Trash folder found on this account")?;
                    if !trash.eq_ignore_ascii_case(&folder) {
                        return Err("Only messages already in Trash can be deleted permanently.".into());
                    }
                    s.uid_store(&set, "+FLAGS (\\Deleted)").map_err(|e| e.to_string())?;
                    if s.uid_expunge(&set).is_err() { s.expunge().map_err(|e| e.to_string())?; }
                    None
                }
                Action::Archive => {
                    let dest = find_folder(&mut s, &["\\Archive", "\\All"], &["Archive", "Archives", "[Gmail]/All Mail"])?
                        .ok_or("No Archive folder found on this account")?;
                    move_uids(&mut s, &set, &dest)?;
                    Some(dest)
                }
            };
            let _ = s.logout();
            Ok(dest)
        })();

        match result {
            Ok(dest) => {
                {
                    let conn = db.0.lock().unwrap();
                    for r in &rows {
                        let _ = match action {
                            Action::MarkRead => conn.execute("UPDATE messages SET is_read=1 WHERE id=?1", [r.id]),
                            Action::MarkUnread => conn.execute("UPDATE messages SET is_read=0 WHERE id=?1", [r.id]),
                            Action::Flag => conn.execute("UPDATE messages SET is_flagged=1 WHERE id=?1", [r.id]),
                            Action::Unflag => conn.execute("UPDATE messages SET is_flagged=0 WHERE id=?1", [r.id]),
                            // Left this folder; cache drops it.
                            Action::Trash | Action::Archive | Action::Restore | Action::DeleteForever => conn.execute("DELETE FROM messages WHERE id=?1", [r.id]),
                        };
                    }
                }
                for r in &rows { log(db, acct_id, r, action.name(), source, "ok", dest.as_deref()); }
                report.done += rows.len();
            }
            Err(e) => {
                for r in &rows { log(db, acct_id, r, action.name(), source, &format!("failed: {e}"), None); }
                report.failed.push(format!("account {acct_id}: {e}"));
            }
        }
    }
    Ok(report)
}

#[tauri::command]
pub async fn apply_actions(db: State<'_, Db>, ids: Vec<i64>, action: Action, source: Option<String>) -> Result<ActionReport, String> {
    let db = db.inner().clone();
    let source = source.unwrap_or_else(|| "user".into());
    tokio::task::spawn_blocking(move || run_actions(&db, &ids, action, &source))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum UnsubOutcome {
    /// Sender accepted an RFC 8058 one-click request.
    Done(String),
    /// Needs the user to finish in a browser.
    OpenUrl(String),
    /// Only a mailto: is offered (SMTP sending isn't built yet).
    Mailto(String),
    Unavailable(String),
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() + 0 && i + 2 <= b.len() - 1 {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) { out.push(v); i += 3; continue; }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// mailto:addr?subject=..&body=.. -> (addr, subject, body)
fn parse_mailto(m: &str) -> (String, String, String) {
    let rest = m.trim().strip_prefix("mailto:").or_else(|| m.trim().strip_prefix("MAILTO:")).unwrap_or(m);
    let (addr, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (mut subject, mut body) = ("unsubscribe".to_string(), "unsubscribe".to_string());
    for kv in query.split('&') {
        if let Some((k, v)) = kv.split_once('=') {
            match k.to_lowercase().as_str() { "subject" => subject = percent_decode(v), "body" => body = percent_decode(v), _ => {} }
        }
    }
    (percent_decode(addr), subject, body)
}

fn parse_list_unsub(v: &str) -> Vec<String> {
    v.split('<').skip(1).filter_map(|p| p.split('>').next()).map(|s| s.trim().to_string()).collect()
}

#[tauri::command]
pub async fn unsubscribe(db: State<'_, Db>, id: i64, source: Option<String>) -> Result<UnsubOutcome, String> {
    let (acct, subject, from, lu, lup) = {
        let conn = db.0.lock().unwrap();
        conn.query_row(
            "SELECT account_id, subject, from_addr, list_unsubscribe, list_unsubscribe_post FROM messages WHERE id=?1",
            [id],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, Option<String>>(4)?)),
        )
        .map_err(|e| e.to_string())?
    };
    let source = source.unwrap_or_else(|| "user".into());
    let Some(lu) = lu else { return Ok(UnsubOutcome::Unavailable("This message has no List-Unsubscribe header.".into())) };
    let targets = parse_list_unsub(&lu);
    let https = targets.iter().find(|t| t.to_lowercase().starts_with("https://")).cloned();
    let mailto = targets.iter().find(|t| t.to_lowercase().starts_with("mailto:")).cloned();
    let one_click = lup.map(|p| p.to_lowercase().contains("list-unsubscribe=one-click")).unwrap_or(false);

    let outcome = match (https, mailto) {
        (Some(url), _) if one_click && !crate::models::host_is_local(&url) => {
            let client = reqwest::Client::builder().timeout(Duration::from_secs(15)).build().map_err(|e| e.to_string())?;
            let resp = client
                .post(&url)
                .header("Content-Type", "application/x-www-form-urlencoded")
                .body("List-Unsubscribe=One-Click")
                .send()
                .await
                .map_err(|e| format!("One-click request failed: {e}"))?;
            if resp.status().is_success() {
                UnsubOutcome::Done(format!("Unsubscribed {from} (one-click)."))
            } else {
                UnsubOutcome::OpenUrl(url)
            }
        }
        // Sender wants an email: send it ourselves from this account (falls back to the user's mail app).
        (_, Some(m)) => {
            let (addr, subj, body) = parse_mailto(&m);
            let mail = crate::compose::OutgoingMail { account_id: acct, to: vec![addr], cc: vec![], bcc: vec![], subject: subj, body, in_reply_to: None, references: None, attachments: vec![], draft_message_id: None };
            let dbc = db.inner().clone();
            match tokio::task::spawn_blocking(move || crate::compose::send(&dbc, &mail)).await.map_err(|e| e.to_string())? {
                Ok(_) => UnsubOutcome::Done(format!("Sent an unsubscribe request for {from}.")),
                Err(_) => UnsubOutcome::Mailto(m),
            }
        }
        (Some(url), None) => UnsubOutcome::OpenUrl(url),
        _ => UnsubOutcome::Unavailable("No usable unsubscribe link.".into()),
    };
    let status = match &outcome {
        UnsubOutcome::Done(_) => "ok",
        UnsubOutcome::OpenUrl(_) | UnsubOutcome::Mailto(_) => "handed to user",
        UnsubOutcome::Unavailable(_) => "unavailable",
    };
    let conn = db.0.lock().unwrap();
    let _ = conn.execute(
        "INSERT INTO action_log(ts, account_id, subject, from_addr, action, source, status) VALUES (?1,?2,?3,?4,'unsubscribe',?5,?6)",
        params![chrono::Utc::now().timestamp(), acct, subject, from, source, status],
    );
    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::parse_list_unsub;
    #[test]
    fn parses_mailto() {
        let (a, s, b) = super::parse_mailto("mailto:unsub@x.com?subject=Please%20unsubscribe&body=remove+me");
        assert_eq!((a.as_str(), s.as_str(), b.as_str()), ("unsub@x.com", "Please unsubscribe", "remove me"));
        let (a, s, _) = super::parse_mailto("mailto:u@x.com");
        assert_eq!((a.as_str(), s.as_str()), ("u@x.com", "unsubscribe"));
    }
    #[test]
    fn parses_list_unsubscribe() {
        let v = parse_list_unsub("<mailto:u@x.com?subject=unsub>, <https://x.com/u?id=1>");
        assert_eq!(v, vec!["mailto:u@x.com?subject=unsub", "https://x.com/u?id=1"]);
    }
}

#[derive(Serialize)]
pub struct Activity {
    pub id: i64,
    pub ts: i64,
    pub subject: String,
    pub from_addr: String,
    pub action: String,
    pub source: String,
    pub status: String,
    pub undoable: bool,
    pub undone: bool,
}

#[tauri::command]
pub fn list_activity(db: State<'_, Db>, limit: Option<i64>) -> Result<Vec<Activity>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT id, ts, subject, from_addr, action, source, status, dest, message_id, local_id, undone FROM action_log ORDER BY id DESC LIMIT ?1")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([limit.unwrap_or(200)], |r| {
            let action: String = r.get(4)?;
            let status: String = r.get(6)?;
            let dest: Option<String> = r.get(7)?;
            let mid: Option<String> = r.get(8)?;
            let local: Option<i64> = r.get(9)?;
            let moved = matches!(action.as_str(), "trash" | "archive" | "restore");
            let flag = matches!(action.as_str(), "mark_read" | "mark_unread" | "flag" | "unflag");
            Ok(Activity {
                id: r.get(0)?, ts: r.get(1)?, subject: r.get(2)?, from_addr: r.get(3)?,
                undoable: status == "ok" && ((moved && dest.is_some() && mid.is_some()) || (flag && local.is_some())),
                action, source: r.get(5)?, status, undone: r.get::<_, i64>(10)? != 0,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

fn inverse(a: &str) -> Option<Action> {
    Some(match a {
        "mark_read" => Action::MarkUnread,
        "mark_unread" => Action::MarkRead,
        "flag" => Action::Unflag,
        "unflag" => Action::Flag,
        _ => return None,
    })
}

/// Undo a logged action. Moves are reversed by finding the message in the destination folder by Message-ID.
#[tauri::command]
pub async fn undo_action(db: State<'_, Db>, id: i64) -> Result<String, String> {
    let db = db.inner().clone();
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        let (acct, action, folder, dest, mid, local, status, undone): (i64, String, Option<String>, Option<String>, Option<String>, Option<i64>, String, i64) = {
            let conn = db.0.lock().unwrap();
            conn.query_row(
                "SELECT account_id, action, folder, dest, message_id, local_id, status, undone FROM action_log WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?)),
            )
            .map_err(|e| e.to_string())?
        };
        if undone != 0 { return Err("Already undone.".into()); }
        if status != "ok" { return Err("Only successful actions can be undone.".into()); }

        let msg = if let Some(inv) = inverse(&action) {
            let local = local.ok_or("Message is no longer cached locally.")?;
            let r = run_actions(&db, &[local], inv, "undo")?;
            if r.done == 0 { return Err(r.failed.join("; ")); }
            "Reverted.".to_string()
        } else {
            let (folder, dest, mid) = (folder.ok_or("missing origin folder")?, dest.ok_or("missing destination")?, mid.ok_or("message has no Message-ID, cannot locate it")?);
            let acct_row = { let conn = db.0.lock().unwrap(); get_account(&conn, acct)? };
            let pw = keyring_entry(acct)?.get_password().map_err(|e| format!("keychain: {e}"))?;
            let mut s = connect(&acct_row.imap_host, acct_row.imap_port, &acct_row.username, &pw)?;
            s.select(&dest).map_err(|e| e.to_string())?;
            let safe: String = mid.chars().filter(|c| *c != '"' && *c != '\\').collect();
            let found = s.uid_search(format!("HEADER Message-ID \"{safe}\"")).map_err(|e| e.to_string())?;
            if found.is_empty() { return Err(format!("Message is no longer in {dest}.")); }
            let set = found.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",");
            move_uids(&mut s, &set, &folder)?;
            let _ = s.logout();
            "Restored to the original folder. Press Sync to see it.".to_string()
        };
        let conn = db.0.lock().unwrap();
        conn.execute("UPDATE action_log SET undone=1 WHERE id=?1", [id]).map_err(|e| e.to_string())?;
        Ok(msg)
    })
    .await
    .map_err(|e| e.to_string())?
}
