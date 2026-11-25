import { useState } from "react";
import { Trash2 } from "lucide-react";
import { Account, api, errText } from "../api";
import { useFeedback } from "../ui/feedback";

const PRESETS: Record<string, { imap_host: string; imap_port: number; smtp_host: string; smtp_port: number; hint: string }> = {
  Gmail: { imap_host: "imap.gmail.com", imap_port: 993, smtp_host: "smtp.gmail.com", smtp_port: 587, hint: "Needs 2-step verification, then create an App Password (Google Account → Security → App passwords). IMAP must be enabled." },
  iCloud: { imap_host: "imap.mail.me.com", imap_port: 993, smtp_host: "smtp.mail.me.com", smtp_port: 587, hint: "Create an app-specific password at appleid.apple.com. Username is your Apple ID email." },
  Yahoo: { imap_host: "imap.mail.yahoo.com", imap_port: 993, smtp_host: "smtp.mail.yahoo.com", smtp_port: 587, hint: "Generate an app password in Yahoo Account Security." },
  Outlook: { imap_host: "outlook.office365.com", imap_port: 993, smtp_host: "smtp.office365.com", smtp_port: 587, hint: "Personal Outlook.com accounts and many work accounts have disabled password IMAP (OAuth only). It may not work until OAuth is added." },
  Custom: { imap_host: "", imap_port: 993, smtp_host: "", smtp_port: 587, hint: "Enter your provider's IMAP/SMTP details." },
};

export default function AccountsView({ accounts, refresh }: { accounts: Account[]; refresh: () => void }) {
  const { toast, confirm } = useFeedback();
  const [preset, setPreset] = useState("Gmail");
  const [f, setF] = useState({ email: "", display_name: "", username: "", password: "", ...PRESETS.Gmail });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");

  function pick(p: string) {
    setPreset(p);
    const { hint: _h, ...rest } = PRESETS[p];
    setF((s) => ({ ...s, ...rest }));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMsg("Testing connection…");
    try {
      await api.addAccount({ ...f, username: f.username || undefined });
      setF((s) => ({ ...s, email: "", display_name: "", username: "", password: "" }));
      setMsg("");
      toast("success", "Account added. Go to Mail and press Sync.");
      refresh();
    } catch (err) {
      setMsg("");
      toast("error", errText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <h2>Accounts</h2>
      <ul className="cards">
        {accounts.map((a) => (
          <li key={a.id}>
            <div><b>{a.email}</b><div className="sub">{a.imap_host}:{a.imap_port}</div></div>
            <button className="btn btn-danger-outline" onClick={async () => {
              if (await confirm({ title: `Remove ${a.email}?`, body: "This deletes the local mail cache and the stored password. Mail on the server is untouched.", confirmLabel: "Remove", danger: true })) {
                try { await api.removeAccount(a.id); toast("success", "Account removed"); refresh(); } catch (e) { toast("error", errText(e)); }
              }
            }}><Trash2 size={14} />Remove</button>
          </li>
        ))}
        {accounts.length === 0 && <li className="none">No accounts yet.</li>}
      </ul>

      <h3>Add account</h3>
      <form onSubmit={submit} className="form">
        <label>Provider
          <select value={preset} onChange={(e) => pick(e.target.value)}>{Object.keys(PRESETS).map((p) => <option key={p}>{p}</option>)}</select>
        </label>
        <p className="hint">{PRESETS[preset].hint}</p>
        <label>Email<input required type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></label>
        <label>Display name<input value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} /></label>
        <label>App password<input required type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
        <label>Username <small>(blank = email)</small><input value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></label>
        <div className="grid2">
          <label>IMAP host<input required value={f.imap_host} onChange={(e) => setF({ ...f, imap_host: e.target.value })} /></label>
          <label>Port<input required type="number" value={f.imap_port} onChange={(e) => setF({ ...f, imap_port: Number(e.target.value) })} /></label>
          <label>SMTP host<input required value={f.smtp_host} onChange={(e) => setF({ ...f, smtp_host: e.target.value })} /></label>
          <label>Port<input required type="number" value={f.smtp_port} onChange={(e) => setF({ ...f, smtp_port: Number(e.target.value) })} /></label>
        </div>
        <button className="btn btn-primary" disabled={busy}>{busy ? "Connecting…" : "Add account"}</button>
        {msg && <div className="status">{msg}</div>}
        <p className="hint">The password is stored in your OS keychain, never in the database.</p>
      </form>
    </div>
  );
}
