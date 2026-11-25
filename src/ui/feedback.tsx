import { createContext, useCallback, useContext, useEffect, useRef, useState, ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";

type Kind = "success" | "error" | "info";
interface Toast { id: number; kind: Kind; text: string }
interface ConfirmOpts { title: string; body?: string; confirmLabel?: string; danger?: boolean }

interface Ctx {
  toast: (kind: Kind, text: string) => void;
  confirm: (o: ConfirmOpts) => Promise<boolean>;
}
const FeedbackCtx = createContext<Ctx | null>(null);

export function useFeedback() {
  const c = useContext(FeedbackCtx);
  if (!c) throw new Error("FeedbackProvider missing");
  return c;
}

const ICON = { success: CheckCircle2, error: XCircle, info: Info } as const;

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dialog, setDialog] = useState<(ConfirmOpts & { resolve: (v: boolean) => void }) | null>(null);
  const nextId = useRef(1);

  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);
  const toast = useCallback((kind: Kind, text: string) => {
    const id = nextId.current++;
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    setTimeout(() => dismiss(id), kind === "error" ? 7000 : 3500);
  }, [dismiss]);
  const confirm = useCallback((o: ConfirmOpts) => new Promise<boolean>((resolve) => setDialog({ ...o, resolve })), []);

  const close = (v: boolean) => { dialog?.resolve(v); setDialog(null); };
  useEffect(() => {
    if (!dialog) return;
    const h = (e: KeyboardEvent) => { if (e.key === "Escape") close(false); if (e.key === "Enter") close(true); };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  });

  return (
    <FeedbackCtx.Provider value={{ toast, confirm }}>
      {children}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => {
          const Icon = ICON[t.kind];
          return (
            <div key={t.id} className={`toast ${t.kind}`} role="status">
              <Icon size={18} />
              <span>{t.text}</span>
              <button className="icon-btn" aria-label="Dismiss" onClick={() => dismiss(t.id)}><X size={14} /></button>
            </div>
          );
        })}
      </div>
      {dialog && (
        <div className="backdrop" onMouseDown={() => close(false)}>
          <div className="dialog" role="alertdialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
            <div className={`dialog-icon ${dialog.danger ? "danger" : ""}`}><AlertTriangle size={22} /></div>
            <h3>{dialog.title}</h3>
            {dialog.body && <p>{dialog.body}</p>}
            <div className="dialog-actions">
              <button className="btn" onClick={() => close(false)}>Cancel</button>
              <button className={`btn ${dialog.danger ? "btn-danger" : "btn-primary"}`} autoFocus onClick={() => close(true)}>{dialog.confirmLabel ?? "Confirm"}</button>
            </div>
          </div>
        </div>
      )}
    </FeedbackCtx.Provider>
  );
}
