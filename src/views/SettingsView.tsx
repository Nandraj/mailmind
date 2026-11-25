import { useEffect, useRef, useState } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { api, errText } from "../api";
import { ACCENTS, Accent, Prefs, ThemeMode } from "../theme";
import { useFeedback } from "../ui/feedback";

function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { v: T; label: React.ReactNode }[]; onChange: (v: T) => void }) {
  return (
    <div className="segmented" role="radiogroup">
      {options.map((o) => (
        <button key={o.v} role="radio" aria-checked={value === o.v} className={value === o.v ? "on" : ""} onClick={() => onChange(o.v)}>{o.label}</button>
      ))}
    </div>
  );
}

export default function SettingsView({ prefs }: { prefs: Prefs }) {
  const { toast } = useFeedback();
  const [s, setS] = useState<Record<string, string>>({});
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => { api.getSettings().then(setS).catch((e) => toast("error", errText(e))); }, [toast]);

  async function save(key: string, value: string, quiet = false) {
    setS((x) => ({ ...x, [key]: value }));
    try { await api.setSetting(key, value); if (!quiet) toast("success", "Saved"); } catch (e) { toast("error", errText(e)); }
  }
  const saveDebounced = (key: string, value: string) => {
    setS((x) => ({ ...x, [key]: value }));
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => save(key, value), 700);
  };

  return (
    <div className="page">
      <h2>Settings</h2>

      <section className="card">
        <h3>Appearance</h3>
        <div className="field"><label>Theme</label>
          <Segmented<ThemeMode> value={prefs.mode} onChange={prefs.setMode} options={[
            { v: "system", label: <><Monitor size={14} /> System</> },
            { v: "light", label: <><Sun size={14} /> Light</> },
            { v: "dark", label: <><Moon size={14} /> Dark</> },
          ]} />
        </div>
        <div className="field"><label>Accent color</label>
          <div className="swatches">
            {(Object.keys(ACCENTS) as Accent[]).map((a) => (
              <button key={a} className={`swatch ${prefs.accent === a ? "on" : ""}`} style={{ background: ACCENTS[a] }} aria-label={a} title={a} onClick={() => prefs.setAccent(a)} />
            ))}
          </div>
        </div>
      </section>

      <section className="card">
        <h3>Mail</h3>
        <div className="field"><label>Messages per page</label>
          <select value={prefs.pageSize} onChange={(e) => prefs.setPageSize(Number(e.target.value))}>
            {[25, 50, 100, 200, 500].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </div>
        <div className="field"><label>Check for new mail automatically <small>(Inbox of every account while MailMind is open; you get a notification for new mail)</small></label>
          <select value={prefs.autoSync} onChange={(e) => prefs.setAutoSync(Number(e.target.value))}>
            <option value={0}>Off</option>
            {[1, 5, 15, 30].map((n) => <option key={n} value={n}>Every {n} minute{n === 1 ? "" : "s"}</option>)}
          </select>
        </div>
        <div className="field"><label>Messages fetched per sync <small>(newest first; use “Older” in Mail to go further back)</small></label>
          <select value={s.sync_size ?? "300"} onChange={(e) => save("sync_size", e.target.value)}>
            {[100, 300, 500, 1000, 2000, 5000].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </div>
        <label className="switch-row">
          <input type="checkbox" checked={prefs.loadImages} onChange={(e) => prefs.setLoadImages(e.target.checked)} />
          <span><b>Always load remote images</b><small>Off is more private: senders can't tell when you opened a message.</small></span>
        </label>
      </section>

      <section className="card">
        <h3>AI summaries</h3>
        <div className="field"><label>Summary length</label>
          <Segmented value={s.summary_length ?? "medium"} onChange={(v) => save("summary_length", v)} options={[
            { v: "short", label: "Short (1–2 sentences)" }, { v: "medium", label: "Medium" }, { v: "detailed", label: "Detailed" },
          ]} />
        </div>
        <div className="field"><label>Extra instructions <small>(optional, e.g. “write in bullet points” or “reply in Hindi”)</small></label>
          <textarea rows={3} maxLength={400} value={s.summary_instructions ?? ""} onChange={(e) => saveDebounced("summary_instructions", e.target.value)} />
        </div>
      </section>

      <section className="card">
        <h3>Compose &amp; reply</h3>
        <label className="switch-row">
          <input type="checkbox" checked={s.ai_suggestions !== "off"} onChange={(e) => save("ai_suggestions", e.target.checked ? "on" : "off")} />
          <span><b>AI suggestions</b><small>Reply options, “draft this for me” and one-click rewrites while writing. The AI only fills the text box. Nothing is sent without you pressing Send. Turn off to hide all AI help when composing.</small></span>
        </label>
        <div className="field" style={{ marginTop: 14 }}><label>Writing tone</label>
          <Segmented value={s.reply_tone ?? "professional"} onChange={(v) => save("reply_tone", v)} options={[
            { v: "professional", label: "Professional" }, { v: "friendly", label: "Friendly" }, { v: "casual", label: "Casual" }, { v: "concise", label: "Concise" },
          ]} />
        </div>
        <div className="field"><label>Extra instructions for AI writing <small>(optional, e.g. “always sign off with Regards” or “write in British English”)</small></label>
          <textarea rows={2} maxLength={400} value={s.reply_instructions ?? ""} onChange={(e) => saveDebounced("reply_instructions", e.target.value)} />
        </div>
        <div className="field"><label>Signature <small>(added to the end of every message you send)</small></label>
          <textarea rows={3} maxLength={600} value={s.signature ?? ""} onChange={(e) => saveDebounced("signature", e.target.value)} />
        </div>
      </section>

      <section className="card">
        <h3>Semantic search</h3>
        <div className="field"><label>Characters of each email to embed <small>(lower if your embedding server reports “input too large”)</small></label>
          <select value={s.embed_max_chars ?? "1000"} onChange={(e) => save("embed_max_chars", e.target.value)}>
            {[400, 700, 1000, 2000, 4000].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </div>
      </section>
    </div>
  );
}
