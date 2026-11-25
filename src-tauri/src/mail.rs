use crate::db::Db;
use imap::types::Flag;
use mail_parser::MessageParser;
use rusqlite::{params, Connection};
use std::collections::{HashMap, HashSet};
use serde::{Deserialize, Serialize};
use std::net::TcpStream;
use tauri::State;

const KEYRING_SERVICE: &str = "mailmind";
const FETCH_CHUNK: usize = 25;

pub(crate) type ImapSession = imap::Session<native_tls::TlsStream<TcpStream>>;

#[derive(Serialize, Clone)]
pub struct Account {
    pub id: i64,
    pub email: String,
    pub display_name: String,
    pub username: String,
    pub imap_host: String,
    pub imap_port: u16,
    pub smtp_host: String,
    pub smtp_port: u16,
}

#[derive(Deserialize)]
pub struct NewAccount {
    pub email: String,
    pub display_name: String,
    pub username: Option<String>,
    pub password: String,
    pub imap_host: String,
    pub imap_port: u16,
    pub smtp_host: String,
    pub smtp_port: u16,
}

#[derive(Serialize)]
pub struct MessageSummary {
    pub id: i64,
    pub account_id: i64,
    pub subject: String,
    pub from_name: String,
    pub from_addr: String,
    pub date: i64,
    pub snippet: String,
    pub is_read: bool,
    pub is_flagged: bool,
    pub has_unsubscribe: bool,
    pub to_addrs: String,
    pub has_attachments: bool,
}

#[derive(Serialize)]
pub struct MessageDetail {
    #[serde(flatten)]
    pub summary: MessageSummary,
    pub body_text: String,
    pub body_html: Option<String>,
    pub list_unsubscribe: Option<String>,
}

pub(crate) fn keyring_entry(account_id: i64) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, &format!("account-{account_id}")).map_err(|e| e.to_string())
}

pub(crate) fn connect(host: &str, port: u16, user: &str, pass: &str) -> Result<ImapSession, String> {
    let tls = native_tls::TlsConnector::builder()
        .build()
        .map_err(|e| e.to_string())?;
    let client = imap::connect((host, port), host, &tls)
        .map_err(|e| format!("Cannot connect to {host}:{port}: {e}"))?;
    client
        .login(user, pass)
        .map_err(|e| format!("Login failed (check app password / IMAP enabled): {}", e.0))
}

fn row_account(r: &rusqlite::Row) -> rusqlite::Result<Account> {
    Ok(Account {
        id: r.get(0)?,
        email: r.get(1)?,
        display_name: r.get(2)?,
        username: r.get(3)?,
        imap_host: r.get(4)?,
        imap_port: r.get(5)?,
        smtp_host: r.get(6)?,
        smtp_port: r.get(7)?,
    })
}

const ACCOUNT_COLS: &str =
    "id, email, display_name, username, imap_host, imap_port, smtp_host, smtp_port";

pub(crate) fn get_account(conn: &Connection, id: i64) -> Result<Account, String> {
    conn.query_row(
        &format!("SELECT {ACCOUNT_COLS} FROM accounts WHERE id=?1"),
        [id],
        row_account,
    )
    .map_err(|e| format!("Account not found: {e}"))
}

#[tauri::command]
pub async fn add_account(db: State<'_, Db>, input: NewAccount) -> Result<Account, String> {
    let username = input
        .username
        .clone()
        .filter(|u| !u.trim().is_empty())
        .unwrap_or_else(|| input.email.clone());
    // Verify credentials before saving anything.
    {
        let (h, p, u, pw) = (
            input.imap_host.clone(),
            input.imap_port,
            username.clone(),
            input.password.clone(),
        );
        tokio::task::spawn_blocking(move || {
            let mut s = connect(&h, p, &u, &pw)?;
            let _ = s.logout();
            Ok::<(), String>(())
        })
        .await
        .map_err(|e| e.to_string())??;
    }
    let id = {
        let conn = db.0.lock().unwrap();
        conn.execute(
            "INSERT INTO accounts(email, display_name, username, imap_host, imap_port, smtp_host, smtp_port, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![
                input.email.trim(),
                input.display_name.trim(),
                username,
                input.imap_host.trim(),
                input.imap_port,
                input.smtp_host.trim(),
                input.smtp_port,
                chrono::Utc::now().timestamp()
            ],
        )
        .map_err(|e| format!("Could not save account (already added?): {e}"))?;
        conn.last_insert_rowid()
    };
    if let Err(e) = keyring_entry(id).and_then(|k| k.set_password(&input.password).map_err(|e| e.to_string())) {
        let conn = db.0.lock().unwrap();
        let _ = conn.execute("DELETE FROM accounts WHERE id=?1", [id]);
        return Err(format!("Could not store password in OS keychain: {e}"));
    }
    let conn = db.0.lock().unwrap();
    get_account(&conn, id)
}

#[tauri::command]
pub fn list_accounts(db: State<'_, Db>) -> Result<Vec<Account>, String> {
    let conn = db.0.lock().unwrap();
    let mut stmt = conn
        .prepare(&format!("SELECT {ACCOUNT_COLS} FROM accounts ORDER BY id"))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], row_account).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn remove_account(db: State<'_, Db>, id: i64) -> Result<(), String> {
    let conn = db.0.lock().unwrap();
    conn.execute("DELETE FROM accounts WHERE id=?1", [id])
        .map_err(|e| e.to_string())?;
    if let Ok(k) = keyring_entry(id) {
        let _ = k.delete_credential();
    }
    Ok(())
}

/// Value of a top-level header (unfolded), read straight from the raw RFC 5322 header block.
pub(crate) fn raw_header(raw: &[u8], name: &str) -> Option<String> {
    let end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .or_else(|| raw.windows(2).position(|w| w == b"\n\n"))
        .unwrap_or(raw.len());
    let head = String::from_utf8_lossy(&raw[..end]);
    let mut out: Option<String> = None;
    for line in head.lines() {
        if let Some(v) = out.as_mut() {
            if line.starts_with(' ') || line.starts_with('\t') {
                v.push(' ');
                v.push_str(line.trim());
                continue;
            }
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case(name) {
                out = Some(v.trim().to_string());
            }
        }
    }
    out.filter(|v| !v.is_empty())
}

fn collapse_ws(s: &str, max: usize) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

/// Fetch and cache the given UIDs from the currently selected folder. Returns (inserted, highest uid seen).
fn store_uids(db: &Db, session: &mut ImapSession, acct: &Account, folder: &str, uids: &[u32]) -> Result<(usize, u32), String> {
    let mut inserted = 0usize;
    let mut max_uid = 0u32;
    let parser = MessageParser::default();

    for chunk in uids.chunks(FETCH_CHUNK) {
        let set = chunk.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",");
        let fetches = session
            .uid_fetch(&set, "(UID FLAGS BODY.PEEK[])")
            .map_err(|e| e.to_string())?;
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for f in fetches.iter() {
            let (Some(uid), Some(raw)) = (f.uid, f.body()) else { continue };
            max_uid = max_uid.max(uid);
            let Some(msg) = parser.parse(raw) else { continue };
            let from = msg.from().and_then(|a| a.first());
            let from_name = from.and_then(|a| a.name()).unwrap_or("").to_string();
            let from_addr = from
                .and_then(|a| a.address())
                .unwrap_or("")
                .to_lowercase();
            let to_addrs = msg
                .to()
                .map(|a| {
                    a.mailboxes()
                        .filter_map(|x| x.address())
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let body_text = msg.body_text(0).map(|c| c.to_string()).unwrap_or_default();
            let body_html = msg.body_html(0).map(|c| c.to_string());
            let seen = f.flags().iter().any(|fl| matches!(fl, Flag::Seen));
            let flagged = f.flags().iter().any(|fl| matches!(fl, Flag::Flagged));
            let header = |n: &str| raw_header(raw, n);
            let n = tx
                .execute(
                    "INSERT OR IGNORE INTO messages
                     (account_id, folder, uid, message_id, subject, from_name, from_addr, to_addrs,
                      date, snippet, body_text, body_html, is_read, is_flagged,
                      list_unsubscribe, list_unsubscribe_post, has_attachments)
                     VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
                    params![
                        acct.id,
                        folder,
                        uid,
                        msg.message_id(),
                        msg.subject().unwrap_or("(no subject)"),
                        from_name,
                        from_addr,
                        to_addrs,
                        msg.date().map(|d| d.to_timestamp()).unwrap_or(0),
                        collapse_ws(&body_text, 200),
                        body_text,
                        body_html,
                        seen,
                        flagged,
                        header("List-Unsubscribe"),
                        header("List-Unsubscribe-Post"),
                        msg.has_attachments(),
                    ],
                )
                .map_err(|e| e.to_string())?;
            inserted += n;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok((inserted, max_uid))
}

#[derive(Serialize, Default)]
pub struct SyncResult {
    /// Messages downloaded.
    pub new: usize,
    /// Messages removed or whose read/star flags changed because of changes made elsewhere.
    pub changed: usize,
    /// Roles this account has no folder for (e.g. no Drafts folder on the server).
    pub missing: Vec<String>,
    pub errors: Vec<String>,
}

/// Brings one folder in line with the server: drops messages deleted/moved elsewhere, refreshes flags, downloads new mail.
fn sync_role(db: &Db, acct: &Account, session: &mut ImapSession, role: &str) -> Result<Option<(usize, usize)>, String> {
    if !crate::folders::discovered(db, acct.id) || (role != "inbox" && crate::folders::folder_for_role(db, acct.id, role).is_none()) {
        crate::folders::ensure_folders(db, acct.id, session)?;
    }
    let Some(folder) = crate::folders::folder_for_role(db, acct.id, role) else { return Ok(None) };
    let folder = folder.as_str();

    let (stored_validity, mut last_uid): (u32, u32) = {
        let conn = db.0.lock().unwrap();
        conn.query_row(
            "SELECT uid_validity, last_uid FROM sync_state WHERE account_id=?1 AND folder=?2",
            params![acct.id, folder],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((0, 0))
    };
    let mailbox = session.select(folder).map_err(|e| e.to_string())?;
    let validity = mailbox.uid_validity.unwrap_or(0);
    if stored_validity != 0 && stored_validity != validity {
        // Server renumbered UIDs; our cache for this folder is invalid.
        let conn = db.0.lock().unwrap();
        conn.execute("DELETE FROM messages WHERE account_id=?1 AND folder=?2", params![acct.id, folder]).map_err(|e| e.to_string())?;
        last_uid = 0;
    }

    let server: HashSet<u32> = session.uid_search("ALL").map_err(|e| e.to_string())?.into_iter().collect();
    let mut changed = 0usize;

    // --- two-way part: reflect deletions/moves and flag changes made on other devices ---
    let local: Vec<(u32, bool, bool)> = {
        let conn = db.0.lock().unwrap();
        let mut stmt = conn.prepare("SELECT uid, is_read, is_flagged FROM messages WHERE account_id=?1 AND folder=?2").map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![acct.id, folder], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    let gone: Vec<u32> = local.iter().filter(|(u, ..)| !server.contains(u)).map(|(u, ..)| *u).collect();
    if !gone.is_empty() {
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for u in &gone {
            tx.execute("DELETE FROM messages WHERE account_id=?1 AND folder=?2 AND uid=?3", params![acct.id, folder, u]).map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        changed += gone.len();
    }
    let alive: Vec<&(u32, bool, bool)> = local.iter().filter(|(u, ..)| server.contains(u)).collect();
    let known: HashMap<u32, (bool, bool)> = alive.iter().map(|(u, r, f)| (*u, (*r, *f))).collect();
    for chunk in alive.chunks(400) {
        let set = chunk.iter().map(|(u, ..)| u.to_string()).collect::<Vec<_>>().join(",");
        let fetches = session.uid_fetch(&set, "(UID FLAGS)").map_err(|e| e.to_string())?;
        let mut conn = db.0.lock().unwrap();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for f in fetches.iter() {
            let Some(uid) = f.uid else { continue };
            let Some(&(was_read, was_flagged)) = known.get(&uid) else { continue };
            let seen = f.flags().iter().any(|fl| matches!(fl, Flag::Seen));
            let flagged = f.flags().iter().any(|fl| matches!(fl, Flag::Flagged));
            if seen != was_read || flagged != was_flagged {
                tx.execute("UPDATE messages SET is_read=?4, is_flagged=?5 WHERE account_id=?1 AND folder=?2 AND uid=?3", params![acct.id, folder, uid, seen, flagged])
                    .map_err(|e| e.to_string())?;
                changed += 1;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
    }

    // --- new mail ---
    let mut uids: Vec<u32> = server.iter().copied().filter(|u| *u > last_uid).collect();
    uids.sort_unstable_by(|a, b| b.cmp(a));
    uids.truncate(crate::settings::num(db, "sync_size", 300, 50, 5000));
    let (inserted, got_max) = store_uids(db, session, acct, folder, &uids)?;
    let max_uid = last_uid.max(got_max);
    {
        let conn = db.0.lock().unwrap();
        conn.execute(
            "INSERT INTO sync_state(account_id, folder, uid_validity, last_uid) VALUES (?1,?2,?3,?4)
             ON CONFLICT(account_id, folder) DO UPDATE SET uid_validity=?3, last_uid=?4",
            params![acct.id, folder, validity, max_uid],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(Some((inserted, changed)))
}

/// Syncs the requested folder roles over ONE connection. A failing folder doesn't stop the others.
#[tauri::command]
pub async fn sync_account(db: State<'_, Db>, id: i64, roles: Option<Vec<String>>) -> Result<SyncResult, String> {
    let acct = { let conn = db.0.lock().unwrap(); get_account(&conn, id)? };
    let password = keyring_entry(id)?.get_password().map_err(|e| format!("Password missing from keychain: {e}"))?;
    let db = db.inner().clone();
    let roles = roles.unwrap_or_else(|| vec!["inbox".into()]);
    tokio::task::spawn_blocking(move || -> Result<SyncResult, String> {
        let mut session = connect(&acct.imap_host, acct.imap_port, &acct.username, &password)?;
        let mut res = SyncResult::default();
        for role in &roles {
            match sync_role(&db, &acct, &mut session, role) {
                Ok(Some((n, c))) => { res.new += n; res.changed += c; }
                Ok(None) => res.missing.push(role.clone()),
                Err(e) => res.errors.push(format!("{role}: {e}")),
            }
        }
        let _ = session.logout();
        Ok(res)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn list_messages(
    db: State<'_, Db>,
    account_id: Option<i64>,
    query: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
    folder: Option<String>,
) -> Result<Vec<MessageSummary>, String> {
    let conn = db.0.lock().unwrap();
    let like = format!("%{}%", query.unwrap_or_default().trim());
    let mut stmt = conn
        .prepare(
            "SELECT id, account_id, subject, from_name, from_addr, date, snippet, is_read, is_flagged,
                    list_unsubscribe IS NOT NULL, to_addrs, has_attachments
             FROM messages
             WHERE (?1 IS NULL OR account_id = ?1)
               AND (subject LIKE ?2 OR from_addr LIKE ?2 OR from_name LIKE ?2 OR body_text LIKE ?2)
               AND (?5 IS NULL OR (?5='inbox' AND folder='INBOX') OR EXISTS (SELECT 1 FROM folders f WHERE f.account_id=messages.account_id AND f.name=messages.folder AND f.role=?5))
             ORDER BY date DESC LIMIT ?3 OFFSET ?4",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params![account_id, like, limit.unwrap_or(100), offset.unwrap_or(0), folder],
            |r| {
                Ok(MessageSummary {
                    id: r.get(0)?,
                    account_id: r.get(1)?,
                    subject: r.get(2)?,
                    from_name: r.get(3)?,
                    from_addr: r.get(4)?,
                    date: r.get(5)?,
                    snippet: r.get(6)?,
                    is_read: r.get(7)?,
                    is_flagged: r.get(8)?,
                    has_unsubscribe: r.get(9)?,
                    to_addrs: r.get(10)?,
                    has_attachments: r.get(11)?,
                })
            },
        )
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_message(db: State<'_, Db>, id: i64) -> Result<MessageDetail, String> {
    let conn = db.0.lock().unwrap();
    conn.query_row(
        "SELECT id, account_id, subject, from_name, from_addr, date, snippet, is_read, is_flagged,
                list_unsubscribe IS NOT NULL, to_addrs, body_text, body_html, list_unsubscribe, has_attachments
         FROM messages WHERE id=?1",
        [id],
        |r| {
            Ok(MessageDetail {
                summary: MessageSummary {
                    id: r.get(0)?,
                    account_id: r.get(1)?,
                    subject: r.get(2)?,
                    from_name: r.get(3)?,
                    from_addr: r.get(4)?,
                    date: r.get(5)?,
                    snippet: r.get(6)?,
                    is_read: r.get(7)?,
                    is_flagged: r.get(8)?,
                    has_unsubscribe: r.get(9)?,
                    to_addrs: r.get(10)?,
                    has_attachments: r.get(14)?,
                },
                body_text: r.get(11)?,
                body_html: r.get(12)?,
                list_unsubscribe: r.get(13)?,
            })
        },
    )
    .map_err(|e| format!("Message not found: {e}"))
}

/// Fetch the next `count` older messages from INBOX than the oldest one cached.
#[tauri::command]
pub async fn load_older(db: State<'_, Db>, id: i64, count: Option<usize>, role: Option<String>) -> Result<usize, String> {
    let acct = { let conn = db.0.lock().unwrap(); get_account(&conn, id)? };
    let password = keyring_entry(id)?.get_password().map_err(|e| format!("Password missing from keychain: {e}"))?;
    let db = db.inner().clone();
    let count = count.unwrap_or(200).clamp(10, 2000);
    tokio::task::spawn_blocking(move || -> Result<usize, String> {
        let Some(folder) = crate::folders::folder_for_role(&db, acct.id, role.as_deref().unwrap_or("inbox")) else { return Ok(0) };
        let folder_name = folder.as_str();
        let min_uid: u32 = {
            let conn = db.0.lock().unwrap();
            conn.query_row("SELECT COALESCE(MIN(uid), 0) FROM messages WHERE account_id=?1 AND folder=?2", params![acct.id, folder_name], |r| r.get(0))
                .map_err(|e| e.to_string())?
        };
        let mut session = connect(&acct.imap_host, acct.imap_port, &acct.username, &password)?;
        session.select(folder_name).map_err(|e| e.to_string())?;
        let mut uids: Vec<u32> = session.uid_search("ALL").map_err(|e| e.to_string())?.into_iter().filter(|u| min_uid == 0 || *u < min_uid).collect();
        uids.sort_unstable_by(|a, b| b.cmp(a));
        uids.truncate(count);
        let (inserted, _) = store_uids(&db, &mut session, &acct, folder_name, &uids)?;
        let _ = session.logout();
        Ok(inserted)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn count_messages(db: State<'_, Db>, account_id: Option<i64>, query: Option<String>, folder: Option<String>) -> Result<i64, String> {
    let conn = db.0.lock().unwrap();
    let like = format!("%{}%", query.unwrap_or_default().trim());
    conn.query_row(
        "SELECT COUNT(*) FROM messages WHERE (?1 IS NULL OR account_id = ?1)
         AND (subject LIKE ?2 OR from_addr LIKE ?2 OR from_name LIKE ?2 OR body_text LIKE ?2)
         AND (?3 IS NULL OR (?3='inbox' AND folder='INBOX') OR EXISTS (SELECT 1 FROM folders f WHERE f.account_id=messages.account_id AND f.name=messages.folder AND f.role=?3))",
        params![account_id, like, folder],
        |r| r.get(0),
    )
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn list_message_ids(db: State<'_, Db>, account_id: Option<i64>, query: Option<String>, folder: Option<String>) -> Result<Vec<i64>, String> {
    let conn = db.0.lock().unwrap();
    let like = format!("%{}%", query.unwrap_or_default().trim());
    let mut stmt = conn
        .prepare(
            "SELECT id FROM messages WHERE (?1 IS NULL OR account_id = ?1)
             AND (subject LIKE ?2 OR from_addr LIKE ?2 OR from_name LIKE ?2 OR body_text LIKE ?2)
             AND (?3 IS NULL OR (?3='inbox' AND folder='INBOX') OR EXISTS (SELECT 1 FROM folders f WHERE f.account_id=messages.account_id AND f.name=messages.folder AND f.role=?3)) ORDER BY date DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![account_id, like, folder], |r| r.get(0)).map_err(|e| e.to_string())?;
    rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
}
