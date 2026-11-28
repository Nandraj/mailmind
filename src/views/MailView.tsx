import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  Archive, BellOff, Check, ChevronLeft, ChevronRight, Database, ImageOff, Inbox, Loader2, MailOpen, Mail,
  Paperclip, Download, Pencil, Send as SendIcon, FileText, ShieldAlert, ArchiveRestore, RefreshCw, Search, Reply, ReplyAll, Forward, PenSquare, Sparkles, Star, Trash2, X, History, ArrowDownToLine,
} from "lucide-react";
import { Account, Action, AttachmentInfo, FolderRole, MessageParts, fmtSize, FolderStat, MessageDetail, MessageSummary, Proposal, UnsubOutcome, api, errText } from "../api";
import { useFeedback } from "../ui/feedback";
import { Prefs } from "../theme";
import { Tab } from "../nav";
import Composer, { ComposeInit } from "./Composer";

const PAGE_SIZES = [25, 50, 100, 200, 500];
const AI_CHUNK = 40;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function fmtDate(ts: number) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}
function initials(name: string) {
  const p = name.replace(/[<>"]/g, "").trim().split(/\s+/);
  return ((p[0]?.[0] ?? "?") + (p.length > 1 ? p[p.length - 1][0] : "")).toUpperCase();
}
function hue(s: string) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }
const hasRemoteContent = (html: string) => /<img[^>]+src\s*=\s*["']?https?:/i.test(html) || /url\(\s*["']?https?:/i.test(html);

// No scripts (sandbox) and a strict CSP. Remote images only load when the user opts in for this message.
const frame = (html: string, images: boolean, dark: boolean) =>
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: ${images ? "https: http:" : ""}"><base target="_blank">` +
  `<style>body{font-family:-apple-system,system-ui,sans-serif;font-size:14px;line-height:1.5;margin:16px;word-wrap:break-word;color:#1b1e24;background:#fff}img{max-width:100%;height:auto}a{color:#4a4ae0}</style>${html}` +
  (dark ? "" : "");

function Avatar({ name }: { name: string }) {
  return <div className="avatar" style={{ background: `hsl(${hue(name)} 55% 48%)` }}>{initials(name)}</div>;
}

interface Props { accounts: Account[]; prefs: Prefs; goto: (t: Tab) => void; reloadTick: number }

const FOLDERS: { role: FolderRole; label: string; Icon: typeof Inbox }[] = [
  { role: "inbox", label: "Inbox", Icon: Inbox }, { role: "sent", label: "Sent", Icon: SendIcon }, { role: "drafts", label: "Drafts", Icon: FileText },
  { role: "archive", label: "Archive", Icon: Archive }, { role: "junk", label: "Junk", Icon: ShieldAlert }, { role: "trash", label: "Trash", Icon: Trash2 },
];

export default function MailView({ accounts, prefs, goto, reloadTick }: Props) {
  const { toast, confirm } = useFeedback();
  const [accountId, setAccountId] = useState<number | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [semantic, setSemantic] = useState(false);
  const [page, setPage] = useState(0);
  const [folder, setFolder] = useState<FolderRole>("inbox");
  const [stats, setStats] = useState<FolderStat[]>([]);
  const pageSize = prefs.pageSize;
  const [messages, setMessages] = useState<MessageSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [listLoading, setListLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [leaving, setLeaving] = useState<Set<number>>(new Set());
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);

  const [selected, setSelected] = useState<MessageDetail | null>(null);
  const [readerLoading, setReaderLoading] = useState(false);
  const [showImages, setShowImages] = useState(false);
  const [summary, setSummary] = useState<{ text: string; loading: boolean } | null>(null);

  const [syncing, setSyncing] = useState(false);
  const [indexing, setIndexing] = useState<string | null>(null);

  const [instruction, setInstruction] = useState("");
  const [scope, setScope] = useState<"page" | "all">("page");
  const [scan, setScan] = useState<{ done: number; total: number; found: number; stopping?: boolean } | null>(null);
  const cancelScan = useRef(false);
  const [review, setReview] = useState<null | { phase: "review" | "applying" | "done"; proposals: Proposal[]; checked: Set<number>; progress: number; ok: number; fails: string[] }>(null);

  const [composer, setComposer] = useState<null | { init: ComposeInit; ai: boolean; signature: string }>(null);

  async function openCompose(init: ComposeInit) {
    try {
      const st = await api.getSettings();
      setComposer({ init, ai: st.ai_suggestions !== "off", signature: st.signature ?? "" });
    } catch (e) { toast("error", errText(e)); }
  }
  const newMessage = () => openCompose({ accountId: accountId ?? accounts[0].id, to: [], cc: [], subject: "", quote: "", title: "New message" });
  async function startReply(mode: "reply" | "reply_all" | "forward") {
    if (!selected) return;
    try {
      const c = await api.replyContext(selected.id, mode);
      await openCompose({
        accountId: c.account_id, to: c.to, cc: c.cc, subject: c.subject, quote: c.quote, inReplyTo: c.in_reply_to, references: c.references, attachments: c.attachments,
        replyToId: mode === "forward" ? undefined : selected.id, title: mode === "forward" ? "Forward" : mode === "reply_all" ? "Reply all" : "Reply",
      });
    } catch (e) { toast("error", errText(e)); }
  }

  const [parts, setParts] = useState<(MessageParts & { id: number }) | null>(null);

  async function editDraft() {
    if (!selected) return;
    try {
      const [d, st] = await Promise.all([api.openDraft(selected.id), api.getSettings()]);
      setComposer({
        init: { accountId: d.account_id, to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, body: d.body, quote: "", inReplyTo: d.in_reply_to, references: d.references,
          attachments: d.attachments, draftMessageId: d.message_id, title: "Draft" },
        ai: st.ai_suggestions !== "off", signature: "", // a saved draft already contains its signature
      });
    } catch (e) { toast("error", errText(e)); }
  }
  function afterCompose(accountId: number) {
    setComposer(null);
    refresh();
    // Pull the server's copy of the drafts folder so a saved/sent/discarded draft is reflected right away.
    api.syncAccount(accountId, ["drafts", "sent"]).then(refresh).catch(() => {});
  }
  async function saveAtt(a: AttachmentInfo) {
    if (!selected) return;
    try {
      const path = await saveDialog({ defaultPath: a.name });
      if (!path) return;
      await api.saveAttachment(selected.id, a.index, path);
      toast("success", `Saved ${a.name}`);
    } catch (e) { toast("error", errText(e)); }
  }

  const refresh = useCallback(() => setReload((n) => n + 1), []);

  // ---- list loading (debounced on query) ----
  useEffect(() => {
    let alive = true;
    const t = setTimeout(async () => {
      setListLoading(true);
      try {
        if (semantic && query.trim().length > 2) {
          const hits = await api.semanticSearch(query, accountId, 50, folder);
          if (alive) { setMessages(hits); setTotal(hits.length); }
        } else {
          const q = semantic ? "" : query;
          const [rows, count] = await Promise.all([
            api.listMessages({ accountId, query: q, limit: pageSize, offset: page * pageSize, folder }),
            api.countMessages({ accountId, query: q, folder }),
          ]);
          if (alive) { setMessages(rows); setTotal(count); }
        }
      } catch (e) { if (alive) toast("error", errText(e)); }
      finally { if (alive) setListLoading(false); }
      api.folderStats(accountId).then((x) => alive && setStats(x)).catch(() => {});
    }, 180);
    return () => { alive = false; clearTimeout(t); };
  }, [accountId, query, semantic, page, pageSize, reload, reloadTick, folder, toast]);

  // A different folder / query / page / search mode is a different result set: drop the selection.
  useEffect(() => { setPicked(new Set()); }, [accountId, query, semantic, page, folder]);

  const isDark = useMemo(() => document.documentElement.dataset.theme === "dark" ||
    (document.documentElement.dataset.theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches), [prefs.mode]);

  // Images embedded in the message (cid:) are fetched from the server and shown inline; they never touch the network.
  const displayHtml = useMemo(() => {
    if (!selected?.body_html) return null;
    if (!parts || parts.id !== selected.id) return selected.body_html;
    return selected.body_html.replace(/cid:([^"'\s)>]+)/gi, (m, id) => parts.inline[decodeURIComponent(id)] ?? m);
  }, [selected, parts]);

  // ---- sync / index / older ----
  async function syncAll() {
    setSyncing(true);
    try {
      const targets = accountId ? accounts.filter((a) => a.id === accountId) : accounts;
      // One connection per account refreshes Inbox, Drafts and Sent (so drafts from your phone show up) plus the folder you're viewing.
      const roles = Array.from(new Set<FolderRole>(["inbox", "drafts", "sent", folder]));
      let fresh = 0, changed = 0;
      for (const a of targets) {
        const r = await api.syncAccount(a.id, roles);
        fresh += r.new; changed += r.changed;
        if (r.errors.length) toast("error", r.errors.join("; "));
      }
      toast("success", fresh ? `${fresh} new message${fresh === 1 ? "" : "s"}` : changed ? "Updated with changes from your other devices" : "Already up to date");
      refresh();
    } catch (e) { toast("error", errText(e)); } finally { setSyncing(false); }
  }
  async function loadOlder() {
    setSyncing(true);
    try {
      const targets = accountId ? accounts.filter((a) => a.id === accountId) : accounts;
      let n = 0;
      for (const a of targets) n += await api.loadOlder(a.id, 200, folder);
      toast(n ? "success" : "info", n ? `Loaded ${n} older messages` : "No older messages left");
      refresh();
    } catch (e) { toast("error", errText(e)); } finally { setSyncing(false); }
  }
  async function indexMail() {
    setIndexing("Starting…");
    try {
      let left = 1; let total = 0;
      while (left > 0) {
        const p = await api.embedPending(4);
        total += p.done;
        left = p.done === 0 ? 0 : p.remaining;
        setIndexing(left > 0 ? `${left} left` : "Done");
      }
      toast("success", total ? `Indexed ${total} messages` : "Everything is already indexed");
    } catch (e) { toast("error", errText(e)); } finally { setIndexing(null); }
  }

  async function selectFolder(role: FolderRole) {
    if (role === folder) return;
    setFolder(role); setPage(0); setSelected(null); setSummary(null);
    // First visit to a folder that has nothing cached yet: fetch it in the background.
    if (role !== "inbox" && (stats.find((x) => x.role === role)?.total ?? 0) === 0) {
      try {
        const targets = accountId ? accounts.filter((a) => a.id === accountId) : accounts;
        for (const a of targets) await api.syncAccount(a.id, [role]);
        refresh();
      } catch (e) { toast("error", errText(e)); }
    }
  }

  // ---- reading ----
  async function open(m: MessageSummary) {
    setReaderLoading(true); setSummary(null);
    try {
      const d = await api.getMessage(m.id);
      setSelected(d); setShowImages(prefs.loadImages); setParts(null);
      if (d.has_attachments || d.body_html?.includes("cid:")) api.messageParts(d.id).then((p) => setParts({ ...p, id: d.id })).catch(() => {});
    } catch (e) { toast("error", errText(e)); } finally { setReaderLoading(false); }
  }

  async function animateOut(ids: number[]) {
    setLeaving(new Set(ids));
    await sleep(240);
    setLeaving(new Set());
  }

  const LABEL: Record<Action, string> = {
    mark_read: "Marked as read", mark_unread: "Marked as unread", flag: "Starred", unflag: "Star removed",
    archive: "Archived", trash: "Moved to Trash", restore: "Moved back to Inbox", delete_forever: "Deleted permanently",
  };
  async function act(action: Action) {
    if (!selected) return;
    if (action === "delete_forever" && !(await confirm({ title: "Delete permanently?", body: `"${selected.subject}" will be erased from the server. This cannot be undone.`, confirmLabel: "Delete forever", danger: true }))) return;
    if (action === "trash" && !(await confirm({ title: "Move to Trash?", body: `"${selected.subject}" will go to your Trash folder. You can restore it from the Activity tab.`, confirmLabel: "Move to Trash", danger: true }))) return;
    const id = selected.id;
    try {
      const r = await api.applyActions([id], action);
      if (r.failed.length) { toast("error", r.failed.join("; ")); return; }
      toast("success", LABEL[action] + (["archive", "trash", "restore"].includes(action) ? " · undo in Activity" : ""));
      if (["archive", "trash", "restore", "delete_forever"].includes(action)) { await animateOut([id]); setSelected(null); }
      else setSelected(await api.getMessage(id));
      refresh();
    } catch (e) { toast("error", errText(e)); }
  }

  const allPicked = messages.length > 0 && messages.every((m) => picked.has(m.id));
  function togglePick(id: number) {
    setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }
  async function bulkAct(action: Action) {
    const ids = messages.filter((m) => picked.has(m.id)).map((m) => m.id);
    if (!ids.length || bulkBusy) return;
    const n = ids.length, noun = `${n} message${n === 1 ? "" : "s"}`;
    if (action === "trash" && !(await confirm({ title: `Move ${noun} to Trash?`, body: "They will go to your Trash folder. You can restore them from the Activity tab.", confirmLabel: "Move to Trash", danger: true }))) return;
    setBulkBusy(true);
    try {
      const r = await api.applyActions(ids, action);
      if (r.failed.length) toast("error", r.failed.join("; "));
      if (r.done > 0) toast("success", `${LABEL[action]}: ${r.done} message${r.done === 1 ? "" : "s"}` + (["archive", "trash"].includes(action) ? " · undo in Activity" : ""));
      if (["archive", "trash"].includes(action)) {
        await animateOut(ids);
        if (selected && ids.includes(selected.id)) setSelected(null);
      } else if (selected && ids.includes(selected.id)) setSelected(await api.getMessage(selected.id));
      setPicked(new Set());
      refresh();
    } catch (e) { toast("error", errText(e)); } finally { setBulkBusy(false); }
  }

  async function handleUnsub(o: UnsubOutcome) {
    if (o.kind === "open_url" || o.kind === "mailto") { await openUrl(o.value); toast("info", o.kind === "open_url" ? "Opened the unsubscribe page in your browser" : "Opened your mail app to send the request"); }
    else toast(o.kind === "done" ? "success" : "info", o.value);
  }
  async function unsub() {
    if (!selected) return;
    if (!(await confirm({ title: "Unsubscribe?", body: `This contacts the sender's server to stop mail from ${selected.from_addr}.`, confirmLabel: "Unsubscribe" }))) return;
    try { await handleUnsub(await api.unsubscribe(selected.id)); } catch (e) { toast("error", errText(e)); }
  }

  async function summarize() {
    if (!selected) return;
    setSummary({ text: "", loading: true });
    try { setSummary({ text: await api.summarize(selected.id), loading: false }); }
    catch (e) { setSummary(null); toast("error", errText(e)); }
  }

  // ---- AI triage ----
  async function askAi(e: React.FormEvent) {
    e.preventDefault();
    if (!instruction.trim() || scan) return;
    cancelScan.current = false;
    try {
      await api.setAiCancel(false);
      let ids: number[];
      if (scope === "all") ids = await api.listMessageIds({ accountId, query: semantic ? "" : query, folder });
      else ids = messages.map((m) => m.id);
      if (!ids.length) { toast("info", "No messages to scan"); return; }
      const found: Proposal[] = [];
      setScan({ done: 0, total: ids.length, found: 0 });
      for (let i = 0; i < ids.length && !cancelScan.current; i += AI_CHUNK) {
        try {
          found.push(...(await api.proposeActions(instruction, ids.slice(i, i + AI_CHUNK))));
        } catch (err) {
          if (cancelScan.current) break; // aborted by Stop
          throw err;
        }
        setScan({ done: Math.min(i + AI_CHUNK, ids.length), total: ids.length, found: found.length });
      }
      setScan(null);
      // Pointless in-place suggestions (e.g. "trash" while already in Trash) are dropped.
      for (let i = found.length - 1; i >= 0; i--) if ((folder === "trash" && found[i].action === "trash") || (folder === "archive" && found[i].action === "archive")) found.splice(i, 1);
      if (!found.length) { toast("info", cancelScan.current ? "Stopped. Nothing found yet." : "AI found nothing matching"); return; }
      setReview({ phase: "review", proposals: found, checked: new Set(found.map((p) => p.message_id)), progress: 0, ok: 0, fails: [] });
    } catch (err) { setScan(null); toast("error", errText(err)); }
  }

  async function applyReview() {
    if (!review) return;
    const chosen = review.proposals.filter((p) => review.checked.has(p.message_id));
    let ok = 0, progress = 0; const fails: string[] = [];
    const upd = () => setReview((r) => r && { ...r, phase: "applying", progress, ok, fails: [...fails] });
    upd();
    try {
      for (const kind of ["mark_read", "archive", "trash"] as const) {
        const ids = chosen.filter((p) => p.action === kind).map((p) => p.message_id);
        if (!ids.length) continue;
        const r = await api.applyActions(ids, kind, "ai");
        ok += r.done; fails.push(...r.failed); progress += ids.length; upd();
      }
      for (const p of chosen.filter((p) => p.action === "unsubscribe")) {
        const o = await api.unsubscribe(p.message_id, "ai");
        if (o.kind === "done") ok++;
        else if (o.kind === "unavailable") fails.push(`${p.from}: ${o.value}`);
        else { await openUrl(o.value); ok++; }
        progress++; upd();
      }
    } catch (err) { fails.push(errText(err)); }
    setReview((r) => r && { ...r, phase: "done", progress: chosen.length, ok, fails });
    setSelected(null);
    refresh();
  }

  const toggleChecked = (ids: number[], on: boolean) =>
    setReview((r) => { if (!r) return r; const c = new Set(r.checked); ids.forEach((i) => (on ? c.add(i) : c.delete(i))); return { ...r, checked: c }; });

  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : page * pageSize + 1;
  const to = Math.min(total, (page + 1) * pageSize);

  if (accounts.length === 0)
    return (
      <div className="empty-state">
        <Inbox size={44} />
        <h2>No email accounts yet</h2>
        <p>Add an account to start syncing and organizing your mail locally.</p>
        <button className="btn btn-primary" onClick={() => goto("accounts")}>Add account</button>
      </div>
    );

  return (
    <div className="mail">
      <section className="list-pane">
        <div className="compose-row"><button className="btn btn-primary" onClick={newMessage}><PenSquare size={15} />Compose</button></div>
        <div className="folders" role="tablist">
          {FOLDERS.map(({ role, label, Icon }) => {
            const st = stats.find((x) => x.role === role);
            return (
              <button key={role} role="tab" aria-selected={folder === role} aria-label={label} title={label} className={`folder ${folder === role ? "on" : ""}`} onClick={() => selectFolder(role)}>
                <Icon size={16} /><span className="flabel">{label}</span>{role === "inbox" && st && st.unread > 0 && <span className="badge">{st.unread > 999 ? "999+" : st.unread}</span>}
              </button>
            );
          })}
        </div>
        <div className="toolbar">
          <select value={accountId ?? ""} onChange={(e) => { setAccountId(e.target.value ? Number(e.target.value) : undefined); setPage(0); }}>
            <option value="">All accounts</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.email}</option>)}
          </select>
          <button className="btn" onClick={syncAll} disabled={syncing} title="Fetch new mail">
            <RefreshCw size={15} className={syncing ? "spin" : ""} />{syncing ? "Syncing" : "Sync"}
          </button>
          <button className="btn" onClick={indexMail} disabled={indexing !== null} title="Embed mail with your local embedding model for semantic search">
            {indexing ? <Loader2 size={15} className="spin" /> : <Database size={15} />}{indexing ?? "Index"}
          </button>
        </div>

        <div className="searchrow">
          <div className="input-icon"><Search size={15} />
            <input placeholder={semantic ? "Search by meaning…" : "Search mail…"} value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} />
            {query && <button className="icon-btn" aria-label="Clear" onClick={() => setQuery("")}><X size={14} /></button>}
          </div>
          <label className="chip-toggle" title="Use embeddings (run Index first)">
            <input type="checkbox" checked={semantic} onChange={(e) => { setSemantic(e.target.checked); setPage(0); }} />
            <span>Semantic</span>
          </label>
        </div>

        <form className="askai" onSubmit={askAi}>
          <div className="input-icon"><Sparkles size={15} />
            <input placeholder="Ask AI… e.g. “trash promotional emails”" value={instruction} onChange={(e) => setInstruction(e.target.value)} disabled={!!scan} />
          </div>
          <select value={scope} onChange={(e) => setScope(e.target.value as "page" | "all")} disabled={!!scan} title="Which messages the AI should look at">
            <option value="page">This page</option>
            <option value="all">All matching ({total})</option>
          </select>
          <button className="btn btn-primary" disabled={!!scan || !instruction.trim()}>Ask</button>
        </form>

        {scan && (
          <div className="scan">
            <div className="scan-row">
              <span><Loader2 size={14} className="spin" /> {scan.stopping ? "Stopping, " : ""}Scanning {scan.done} / {scan.total} · {scan.found} proposed</span>
              <button className="btn btn-sm" disabled={scan.stopping} onClick={() => { cancelScan.current = true; api.setAiCancel(true).catch(() => {}); setScan((x) => x && { ...x, stopping: true }); }}>{scan.stopping ? "Stopping…" : "Stop"}</button>
            </div>
            <div className="bar"><div style={{ width: `${(scan.done / scan.total) * 100}%` }} /></div>
          </div>
        )}

        {messages.length > 0 && (
          <div className={`bulkbar ${picked.size ? "on" : ""}`}>
            <label className="bulk-all" title="Select all results shown">
              <input type="checkbox" checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(messages.map((m) => m.id)))} />
              <span>{picked.size ? `${picked.size} selected` : semantic && query.trim().length > 2 ? "Select search results" : "Select all"}</span>
            </label>
            {picked.size > 0 && (<>
              <button className="btn btn-sm" disabled={bulkBusy} onClick={() => bulkAct("mark_read")}><MailOpen size={14} />Read</button>
              <button className="btn btn-sm" disabled={bulkBusy} onClick={() => bulkAct("mark_unread")}><Mail size={14} />Unread</button>
              {folder !== "archive" && folder !== "trash" && <button className="btn btn-sm" disabled={bulkBusy} onClick={() => bulkAct("archive")}><Archive size={14} />Archive</button>}
              {folder !== "trash" && <button className="btn btn-sm" disabled={bulkBusy} onClick={() => bulkAct("trash")}><Trash2 size={14} />Trash</button>}
              <button className="icon-btn" aria-label="Clear selection" onClick={() => setPicked(new Set())}><X size={14} /></button>
            </>)}
          </div>
        )}

        <ul className="messages">
          {listLoading && messages.length === 0 && Array.from({ length: 8 }).map((_, i) => (
            <li key={i} className="skeleton-row"><div className="sk sk-line w40" /><div className="sk sk-line w80" /><div className="sk sk-line w60" /></li>
          ))}
          {messages.map((m, i) => (
            <li key={m.id}
              style={{ animationDelay: `${Math.min(i, 12) * 18}ms` }}
              className={`msg ${m.is_read ? "" : "unread"} ${selected?.id === m.id ? "active" : ""} ${leaving.has(m.id) ? "leaving" : ""} ${picked.has(m.id) ? "picked" : ""}`}
              onClick={() => open(m)}>
              <input type="checkbox" className="pick" aria-label="Select message" checked={picked.has(m.id)}
                onClick={(e) => e.stopPropagation()} onChange={() => togglePick(m.id)} />
              <span className="dot" aria-label={m.is_read ? "read" : "unread"} />
              <div className="msg-body">
                <div className="row"><span className="from">{folder === "sent" || folder === "drafts" ? `To: ${m.to_addrs || "—"}` : m.from_name || m.from_addr}</span><span className="date">{fmtDate(m.date)}</span></div>
                <div className="subject">{m.is_flagged && <Star size={12} className="starred" fill="currentColor" />}{m.has_attachments && <Paperclip size={12} className="clip" />}{m.subject}</div>
                <div className="snippet">{m.snippet}</div>
              </div>
            </li>
          ))}
          {!listLoading && messages.length === 0 && (
            <li className="none"><Inbox size={28} /><span>{query ? "No matches" : folder === "inbox" ? "No messages yet. Press Sync." : `${FOLDERS.find((f) => f.role === folder)?.label} is empty`}</span></li>
          )}
        </ul>

        {!(semantic && query.trim().length > 2) && (
          <div className="pager">
            <button className="icon-btn" aria-label="Previous page" disabled={page === 0} onClick={() => setPage((p) => p - 1)}><ChevronLeft size={16} /></button>
            <span className="pager-info">{from}–{to} of {total}</span>
            <button className="icon-btn" aria-label="Next page" disabled={page + 1 >= pages} onClick={() => setPage((p) => p + 1)}><ChevronRight size={16} /></button>
            <select value={pageSize} onChange={(e) => { prefs.setPageSize(Number(e.target.value)); setPage(0); }} title="Messages per page">
              {PAGE_SIZES.map((n) => <option key={n} value={n}>{n} / page</option>)}
            </select>
            <button className="btn btn-sm" onClick={loadOlder} disabled={syncing} title="Download older mail from the server"><ArrowDownToLine size={14} />Older</button>
          </div>
        )}
      </section>

      <section className="reader">
        {readerLoading && !selected && <div className="sk sk-block" />}
        {selected ? (
          <div className="reader-inner" key={selected.id}>
            <div className="actionbar">
              {folder === "drafts" ? (
                <button className="btn btn-primary" onClick={editDraft}><Pencil size={15} />Edit draft</button>
              ) : (<>
                <button className="btn btn-accent" onClick={() => startReply("reply")}><Reply size={15} />Reply</button>
                <button className="btn" onClick={() => startReply("reply_all")}><ReplyAll size={15} />Reply all</button>
                <button className="btn" onClick={() => startReply("forward")}><Forward size={15} />Forward</button>
              </>)}
              <span className="sep" />
              {(folder === "trash" || folder === "archive" || folder === "junk") && <button className="btn" onClick={() => act("restore")}><ArchiveRestore size={15} />{folder === "junk" ? "Not junk" : "Move to inbox"}</button>}
              {folder !== "archive" && folder !== "trash" && <button className="btn" onClick={() => act("archive")}><Archive size={15} />Archive</button>}
              {folder !== "trash" && <button className="btn" onClick={() => act("trash")}><Trash2 size={15} />Trash</button>}
              {folder === "trash" && <button className="btn btn-danger-outline" onClick={() => act("delete_forever")}><Trash2 size={15} />Delete forever</button>}
              <button className="btn" onClick={() => act(selected.is_read ? "mark_unread" : "mark_read")}>
                {selected.is_read ? <Mail size={15} /> : <MailOpen size={15} />}{selected.is_read ? "Mark unread" : "Mark read"}
              </button>
              <button className="btn" onClick={() => act(selected.is_flagged ? "unflag" : "flag")}><Star size={15} fill={selected.is_flagged ? "currentColor" : "none"} />{selected.is_flagged ? "Unstar" : "Star"}</button>
              {selected.has_unsubscribe && <button className="btn" onClick={unsub}><BellOff size={15} />Unsubscribe</button>}
              <button className="btn btn-accent" onClick={summarize} disabled={summary?.loading}><Sparkles size={15} />Summarize</button>
            </div>

            {summary && (
              <div className="summary">
                <div className="summary-head"><Sparkles size={14} />AI summary {summary.loading && <Loader2 size={13} className="spin" />}
                  <button className="icon-btn" aria-label="Close summary" onClick={() => setSummary(null)}><X size={14} /></button></div>
                {summary.loading ? <><div className="sk sk-line w80" /><div className="sk sk-line w60" /><div className="sk sk-line w40" /></> : <p>{summary.text}</p>}
              </div>
            )}

            <header className="mail-head">
              <Avatar name={selected.from_name || selected.from_addr} />
              <div>
                <h2>{selected.subject}</h2>
                <div className="meta"><b>{selected.from_name || selected.from_addr}</b> &lt;{selected.from_addr}&gt; · {new Date(selected.date * 1000).toLocaleString()}</div>
                <div className="meta">To {selected.to_addrs || "—"}</div>
              </div>
            </header>

            {parts && parts.id === selected.id && parts.attachments.length > 0 && (
              <div className="attach-list">
                {parts.attachments.map((a) => (
                  <span key={a.index} className="attach-chip" title={a.mime}>
                    <Paperclip size={12} />{a.name}<small>{fmtSize(a.size)}</small>
                    <button className="icon-btn" aria-label={`Save ${a.name}`} title="Save to disk" onClick={() => saveAtt(a)}><Download size={13} /></button>
                  </span>
                ))}
              </div>
            )}
            {selected.has_attachments && !parts && <div className="attach-list"><span className="sk sk-line w40" /></div>}

            {selected.body_html && hasRemoteContent(selected.body_html) && !showImages && (
              <div className="banner"><ImageOff size={16} />Remote images are blocked to protect your privacy (they can reveal when you read mail).
                <button className="btn btn-sm" onClick={() => setShowImages(true)}>Load images</button></div>
            )}
            {selected.body_html ? (
              <iframe title="message" sandbox="" className={isDark ? "frame-dark" : ""} srcDoc={frame(displayHtml ?? selected.body_html, showImages, isDark)} />
            ) : (
              <pre>{selected.body_text}</pre>
            )}
          </div>
        ) : (
          !readerLoading && <div className="empty-state"><Mail size={40} /><p>Select a message to read it</p></div>
        )}
      </section>

      {composer && (
        <Composer accounts={accounts} init={composer.init} aiEnabled={composer.ai} signature={composer.signature}
          onClose={afterCompose} onSent={afterCompose} />
      )}

      {review && (
        <div className="backdrop" onMouseDown={() => review.phase === "review" && setReview(null)}>
          <div className="dialog wide" onMouseDown={(e) => e.stopPropagation()}>
            {review.phase === "review" && (
              <>
                <h3><Sparkles size={18} /> AI proposes {review.proposals.length} action{review.proposals.length === 1 ? "" : "s"}</h3>
                <p className="hint">Nothing happens until you press Apply. Untick anything you don't want. Trash is recoverable.</p>
                <div className="props">
                  {(["trash", "archive", "unsubscribe", "mark_read"] as const).map((kind) => {
                    const items = review.proposals.filter((p) => p.action === kind);
                    if (!items.length) return null;
                    const ids = items.map((p) => p.message_id);
                    const allOn = ids.every((i) => review.checked.has(i));
                    return (
                      <div key={kind} className="prop-group">
                        <label className="prop-head"><input type="checkbox" checked={allOn} onChange={(e) => toggleChecked(ids, e.target.checked)} />
                          <span className={`tag act-${kind}`}>{kind.replace("_", " ")}</span> {items.length}</label>
                        {items.map((p) => (
                          <label key={p.message_id} className="prop">
                            <input type="checkbox" checked={review.checked.has(p.message_id)} onChange={(e) => toggleChecked([p.message_id], e.target.checked)} />
                            <span className="ptext"><b>{p.subject}</b><span className="sub"> {p.from}{p.reason && ` — ${p.reason}`}</span></span>
                          </label>
                        ))}
                      </div>
                    );
                  })}
                </div>
                <div className="dialog-actions">
                  <button className="btn" onClick={() => setReview(null)}>Cancel</button>
                  <button className="btn btn-primary" disabled={review.checked.size === 0} onClick={applyReview}>Apply {review.checked.size}</button>
                </div>
              </>
            )}
            {review.phase === "applying" && (
              <div className="center-col">
                <Loader2 size={34} className="spin accent" />
                <h3>Applying changes…</h3>
                <div className="bar big"><div style={{ width: `${(review.progress / Math.max(1, review.checked.size)) * 100}%` }} /></div>
                <p className="hint">{review.progress} of {review.checked.size}. Please keep the app open.</p>
              </div>
            )}
            {review.phase === "done" && (
              <div className="center-col">
                <svg className="check-anim" viewBox="0 0 52 52"><circle cx="26" cy="26" r="24" /><path d="M14 27l8 8 16-17" /></svg>
                <h3>{review.ok} action{review.ok === 1 ? "" : "s"} applied</h3>
                {review.fails.length > 0 && <div className="fail-list"><b>{review.fails.length} problem{review.fails.length === 1 ? "" : "s"}:</b>{review.fails.slice(0, 5).map((f, i) => <div key={i}>{f}</div>)}</div>}
                <div className="dialog-actions">
                  <button className="btn" onClick={() => { setReview(null); goto("activity"); }}><History size={15} />View activity</button>
                  <button className="btn btn-primary" onClick={() => setReview(null)}><Check size={15} />Done</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
