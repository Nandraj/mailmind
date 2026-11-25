import { useCallback, useEffect, useState } from "react";
import { Undo2 } from "lucide-react";
import { Activity, api, errText } from "../api";
import { useFeedback } from "../ui/feedback";

export default function ActivityView() {
  const [rows, setRows] = useState<Activity[]>([]);
  const { toast } = useFeedback();
  const load = useCallback(() => { api.listActivity().then(setRows).catch((e) => toast("error", errText(e))); }, []);
  useEffect(load, [load]);

  async function undo(id: number) {
    try { toast("success", await api.undoAction(id)); } catch (e) { toast("error", errText(e)); }
    load();
  }

  return (
    <div className="page">
      <h2>Activity</h2>
      <p className="hint">Every change MailMind makes to your mailbox, by you or by the AI. Moves and read/flag changes can be undone.</p>
            <ul className="cards">
        {rows.map((r) => (
          <li key={r.id}>
            <div style={{ minWidth: 0 }}>
              <span className={`tag act-${r.action}`}>{r.action.replace("_", " ")}</span>
              <span className={`tag ${r.source === "ai" ? "warn" : ""}`}>{r.source}</span>
              <b> {r.subject || "(no subject)"}</b>
              <div className="sub">{r.from_addr} · {new Date(r.ts * 1000).toLocaleString()} · {r.undone ? "undone" : r.status}</div>
            </div>
            {r.undoable && !r.undone && <button className="btn" onClick={() => undo(r.id)}><Undo2 size={14} />Undo</button>}
          </li>
        ))}
        {rows.length === 0 && <li className="none">Nothing yet.</li>}
      </ul>
    </div>
  );
}
