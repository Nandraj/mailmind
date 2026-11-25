import { useCallback, useEffect, useRef, useState } from "react";
import { open as pickFiles } from "@tauri-apps/plugin-dialog";
import { Check, Loader2, Paperclip, Send, Sparkles, Undo2, Wand2, X } from "lucide-react";
import { Account, AttachmentRef, RewriteMode, Suggestion, api, errText, fmtSize } from "../api";
import { useFeedback } from "../ui/feedback";

export interface ComposeInit {
  accountId: number;
  to: string[];
  cc: string[];
  bcc?: string[];
  subject: string;
  /** Text for the body when continuing a saved draft. */
  body?: string;
  quote: string;
  inReplyTo?: string | null;
  references?: string | null;
  attachments?: AttachmentRef[];
  /** Message-ID of the server-side draft this started from. */
  draftMessageId?: string | null;
  /** Local id of the message being answered: enables "Suggest replies". */
  replyToId?: number;
  title: string;
}
interface Props {
  accounts: Account[]; init: ComposeInit; aiEnabled: boolean; signature: string;
  /** Called when the window closes without sending (the draft, if any, stays on the server). */
  onClose: (accountId: number) => void;
  onSent: (accountId: number) => void;
}

const REWRITES: { mode: RewriteMode; label: string }[] = [
  { mode: "professional", label: "More professional" }, { mode: "friendly", label: "Friendlier" },
  { mode: "shorter", label: "Shorter" }, { mode: "longer", label: "Longer" }, { mode: "fix", label: "Fix grammar" },
];
const MAX_TOTAL = 25 * 1024 * 1024;

export default function Composer({ accounts, init, aiEnabled, signature, onClose, onSent }: Props) {
  const { toast, confirm } = useFeedback();
  const [accountId, setAccountId] = useState(init.accountId);
  const [to, setTo] = useState(init.to.join(", "));
  const [cc, setCc] = useState(init.cc.join(", "));
  const [bcc, setBcc] = useState((init.bcc ?? []).join(", "));
  const [showCc, setShowCc] = useState(init.cc.length > 0 || (init.bcc ?? []).length > 0);
  const [subject, setSubject] = useState(init.subject);
  const [body, setBody] = useState(init.body ?? "");
  const [files, setFiles] = useState<AttachmentRef[]>(init.attachments ?? []);
  const [prevBody, setPrevBody] = useState<string | null>(null);
  const [showQuote, setShowQuote] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[] | null>(null);
  const [aiBusy, setAiBusy] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [sending, setSending] = useState(false);
  const [draftState, setDraftState] = useState<"" | "saving" | "saved" | "error">("");
  const [savedAt, setSavedAt] = useState<Date | null>(null);

  const draftId = useRef<string | null>(init.draftMessageId ?? null);
  const saving = useRef<Promise<void> | null>(null);
  const dirty = useRef(false);
  const closed = useRef(false);
  const totalSize = files.reduce((n, f) => n + f.size, 0);
  const list = (s: string) => s.split(/[,;]/).map((x) => x.trim()).filter(Boolean);

  const fullBody = () =>
    body.trim() + (signature.trim() ? `\n\n-- \n${signature.trim()}` : "") + (init.quote ? `\n\n${init.quote}` : "");
  const hasContent = () => !!(body.trim() || subject.trim() || files.length || to.trim());

  // ---- drafts: stored on the server's Drafts folder, so they also appear on other devices ----
  const saveNow = useCallback(async (): Promise<void> => {
    if (saving.current) await saving.current;
    if (closed.current || !hasContent()) return;
    dirty.current = false;
    setDraftState("saving");
    const job = (async () => {
      try {
        draftId.current = await api.saveDraft({
          account_id: accountId, to: list(to), cc: list(cc), bcc: list(bcc), subject, body: fullBody(),
          in_reply_to: init.inReplyTo, references: init.references, attachments: files.map((f) => f.path),
        }, draftId.current);
        setDraftState("saved"); setSavedAt(new Date());
      } catch (e) { setDraftState("error"); toast("error", errText(e)); }
    })();
    saving.current = job;
    await job;
    saving.current = null;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, to, cc, bcc, subject, body, files, signature, init.quote]);

  // Autosave a few seconds after you stop typing.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) { firstRun.current = false; return; }
    dirty.current = true;
    const t = setTimeout(() => { if (dirty.current && !sending) saveNow(); }, 6000);
    return () => clearTimeout(t);
  }, [accountId, to, cc, bcc, subject, body, files, saveNow, sending]);

  async function attach() {
    try {
      const picked = await pickFiles({ multiple: true });
      if (!picked) return;
      const paths = (Array.isArray(picked) ? picked : [picked]).filter((p) => !files.some((f) => f.path === p));
      if (!paths.length) return;
      const info = await api.attachmentInfo(paths);
      const next = [...files, ...info];
      if (next.reduce((n, f) => n + f.size, 0) > MAX_TOTAL) { toast("error", "Attachments can't exceed 25 MB in total."); return; }
      setFiles(next);
    } catch (e) { toast("error", errText(e)); }
  }

  async function send() {
    if (sending) return;
    if (!to.trim() && !cc.trim() && !bcc.trim()) { toast("error", "Add at least one recipient."); return; }
    if (!subject.trim() && !(await confirm({ title: "Send without a subject?", confirmLabel: "Send anyway" }))) return;
    setSending(true);
    dirty.current = false;
    if (saving.current) await saving.current; // never let an autosave race the send
    try {
      const msg = await api.sendMail({
        account_id: accountId, to: list(to), cc: list(cc), bcc: list(bcc), subject, body: fullBody(),
        in_reply_to: init.inReplyTo, references: init.references, attachments: files.map((f) => f.path), draft_message_id: draftId.current,
      });
      closed.current = true;
      toast(msg.startsWith("Sent,") ? "info" : "success", msg);
      onSent(accountId);
    } catch (e) { toast("error", errText(e)); setSending(false); }
  }

  /** Closing keeps your work as a draft (like Gmail). */
  async function closeKeepingDraft() {
    if (sending) return;
    if (hasContent() && (dirty.current || !draftId.current)) await saveNow();
    if (draftId.current) toast("info", "Draft saved");
    closed.current = true;
    onClose(accountId);
  }

  async function discard() {
    if (sending) return;
    if (hasContent() && !(await confirm({ title: "Discard this message?", body: draftId.current ? "The saved draft will be deleted too." : "Your text will be lost.", confirmLabel: "Discard", danger: true }))) return;
    if (saving.current) await saving.current;
    closed.current = true;
    if (draftId.current) { try { await api.deleteDraft(accountId, draftId.current); } catch (e) { toast("error", errText(e)); } }
    onClose(accountId);
  }

  useEffect(() => {
    const h = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); send(); } };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  });

  // ---- AI helpers: they only fill the text box; nothing is sent until you press Send ----
  function applyAi(text: string) { setPrevBody(body); setBody(text); }
  async function run<T>(label: string, fn: () => Promise<T>, then: (v: T) => void) {
    setAiBusy(label);
    try { then(await fn()); } catch (e) { toast("error", errText(e)); } finally { setAiBusy(null); }
  }
  const suggest = () => run("Writing options…", () => api.aiSuggestReplies(init.replyToId!), (s) => { setSuggestions(s); if (!s.length) toast("info", "No suggestions came back. Try again."); });
  const draft = () => instruction.trim() && run("Drafting…", () => api.aiDraft(instruction, init.replyToId), (t) => { applyAi(t); setInstruction(""); toast("success", "Draft inserted. Edit it as you like."); });
  const rewrite = (mode: RewriteMode) => run("Rewriting…", () => api.aiRewrite(body, mode), applyAi);

  return (
    <div className="backdrop">
      <div className="dialog compose" role="dialog" aria-modal="true">
        <div className="compose-head">
          <h3>{init.title}</h3>
          <span className="draft-state">
            {draftState === "saving" && <><Loader2 size={12} className="spin" /> Saving draft…</>}
            {draftState === "saved" && savedAt && <><Check size={12} /> Draft saved {savedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</>}
            {draftState === "error" && "Draft not saved"}
          </span>
          <button className="icon-btn" aria-label="Close and keep draft" title="Close (keeps a draft)" onClick={closeKeepingDraft}><X size={16} /></button>
        </div>

        <div className="cfield"><label>From</label>
          <select value={accountId} onChange={(e) => setAccountId(Number(e.target.value))} disabled={!!draftId.current}>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.display_name ? `${a.display_name} <${a.email}>` : a.email}</option>)}
          </select>
        </div>
        <div className="cfield"><label>To</label>
          <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="name@example.com, another@example.com" autoFocus={!init.to.length} />
          {!showCc && <button className="link" onClick={() => setShowCc(true)}>Cc / Bcc</button>}
        </div>
        {showCc && <>
          <div className="cfield"><label>Cc</label><input value={cc} onChange={(e) => setCc(e.target.value)} /></div>
          <div className="cfield"><label>Bcc</label><input value={bcc} onChange={(e) => setBcc(e.target.value)} /></div>
        </>}
        <div className="cfield"><label>Subject</label><input value={subject} onChange={(e) => setSubject(e.target.value)} /></div>

        {aiEnabled && (
          <div className="ai-panel">
            <div className="ai-row">
              <Sparkles size={15} className="accent" />
              <input placeholder={init.replyToId ? "Tell AI what to say, e.g. “say yes, but ask to move it to Friday”" : "Tell AI what to write…"} value={instruction}
                onChange={(e) => setInstruction(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); draft(); } }} disabled={!!aiBusy} />
              <button className="btn btn-accent" onClick={draft} disabled={!!aiBusy || !instruction.trim()}><Wand2 size={14} />Draft</button>
              {init.replyToId && <button className="btn" onClick={suggest} disabled={!!aiBusy}>Suggest replies</button>}
            </div>
            <div className="chips">
              {REWRITES.map((r) => <button key={r.mode} className="chip" disabled={!!aiBusy || !body.trim()} onClick={() => rewrite(r.mode)}>{r.label}</button>)}
              {prevBody !== null && <button className="chip" onClick={() => { setBody(prevBody); setPrevBody(null); }}><Undo2 size={12} />Undo AI edit</button>}
              {aiBusy && <span className="sub"><Loader2 size={13} className="spin" /> {aiBusy}</span>}
            </div>
            {suggestions && suggestions.length > 0 && (
              <div className="suggestions">
                {suggestions.map((s, i) => (
                  <button key={i} className="suggestion" onClick={() => { applyAi(s.text); setSuggestions(null); toast("info", "Inserted. Edit it before sending."); }}>
                    <b>{s.label}</b><span>{s.text}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <textarea className="compose-body" rows={11} placeholder="Write your message…" value={body} onChange={(e) => setBody(e.target.value)} />

        {files.length > 0 && (
          <div className="attach-list">
            {files.map((f) => (
              <span key={f.path} className="attach-chip" title={f.path}>
                <Paperclip size={12} />{f.name}<small>{fmtSize(f.size)}</small>
                <button className="icon-btn" aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((x) => x.path !== f.path))}><X size={12} /></button>
              </span>
            ))}
            {totalSize > MAX_TOTAL * 0.8 && <span className="sub">{fmtSize(totalSize)} of 25 MB</span>}
          </div>
        )}

        {signature.trim() && <div className="appended"><span className="sub">Signature (added when sent)</span><pre>{signature.trim()}</pre></div>}
        {init.quote && (
          <div className="appended">
            <button className="link" onClick={() => setShowQuote((v) => !v)}>{showQuote ? "Hide" : "Show"} {init.title === "Forward" ? "forwarded message" : "quoted message"}</button>
            {showQuote && <pre>{init.quote}</pre>}
          </div>
        )}

        <div className="dialog-actions">
          <button className="btn" onClick={attach} disabled={sending}><Paperclip size={15} />Attach</button>
          <span className="sub" style={{ marginRight: "auto" }}>⌘/Ctrl + Enter to send</span>
          <button className="btn btn-danger-outline" onClick={discard} disabled={sending}>Discard</button>
          <button className="btn btn-primary" onClick={send} disabled={sending}>{sending ? <Loader2 size={15} className="spin" /> : <Send size={15} />}{sending ? "Sending…" : "Send"}</button>
        </div>
      </div>
    </div>
  );
}
