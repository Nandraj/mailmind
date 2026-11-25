import { useCallback, useEffect, useState } from "react";
import { useFeedback } from "../ui/feedback";
import { ModelConfig, ModelInput, ModelKind, Provider, api, errText } from "../api";

const DEFAULTS: Record<ModelKind, ModelInput> = {
  chat: { name: "llama.cpp chat", kind: "chat", provider: "openai_compat", base_url: "http://127.0.0.1:8080/v1", model: "mimo-v2.6", is_default: true },
  embedding: { name: "llama.cpp embeddings", kind: "embedding", provider: "openai_compat", base_url: "http://127.0.0.1:8081/v1", model: "bge-m3", is_default: true },
};

const PROVIDER_URL: Record<Provider, string> = {
  openai_compat: "http://127.0.0.1:8080/v1",
  ollama: "http://127.0.0.1:11434",
  anthropic: "https://api.anthropic.com",
};

export default function ModelsView() {
  const { toast, confirm } = useFeedback();
  const [models, setModels] = useState<ModelConfig[]>([]);
  const [localOnly, setLocalOnly] = useState(true);
  const [form, setForm] = useState<ModelInput | null>(null);
  const [results, setResults] = useState<Record<number, string>>({});
  const [err, setErr] = useState("");

  const refresh = useCallback(async () => {
    setModels(await api.listModels());
    setLocalOnly(await api.getLocalOnly());
  }, []);
  useEffect(() => { refresh().catch((e) => setErr(errText(e))); }, [refresh]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!form) return;
    try {
      await api.saveModel(form);
      setForm(null);
      setErr("");
      toast("success", "Model saved");
      refresh();
    } catch (x) { setErr(errText(x)); }
  }

  async function test(id: number) {
    setResults((r) => ({ ...r, [id]: "Testing…" }));
    try { const t = await api.testModel(id); setResults((r) => ({ ...r, [id]: "✓ " + t })); }
    catch (x) { setResults((r) => ({ ...r, [id]: "✗ " + errText(x) })); }
  }

  const group = (kind: ModelKind) => models.filter((m) => m.kind === kind);

  return (
    <div className="page">
      <h2>AI models</h2>
      <label className="toggle">
        <input type="checkbox" checked={localOnly} onChange={async (e) => { await api.setLocalOnly(e.target.checked); refresh(); }} />
        <span><b>Local-only mode</b> — block every model endpoint that isn't on this machine or your LAN. Turn off only if you want to use a cloud model.</span>
      </label>

      {(["chat", "embedding"] as ModelKind[]).map((kind) => (
        <section key={kind}>
          <div className="section-head">
            <h3>{kind === "chat" ? "Chat / action models" : "Embedding models"}</h3>
            <button className="btn btn-primary" onClick={() => setForm({ ...DEFAULTS[kind] })}>+ Add</button>
          </div>
          <ul className="cards">
            {group(kind).map((m) => (
              <li key={m.id}>
                <div>
                  <b>{m.name}</b> {m.is_default && <span className="tag">default</span>} <span className={`tag ${m.is_local ? "ok" : "warn"}`}>{m.is_local ? "local" : "cloud"}</span>
                  <div className="sub">{m.provider} · {m.base_url} · {m.model}</div>
                  {results[m.id] && <div className="status">{results[m.id]}</div>}
                </div>
                <div className="actions">
                  <button className="btn" onClick={() => test(m.id)}>Test</button>
                  <button className="btn" onClick={() => setForm({ id: m.id, name: m.name, kind: m.kind, provider: m.provider, base_url: m.base_url, model: m.model, is_default: m.is_default })}>Edit</button>
                  <button className="btn btn-danger-outline" onClick={async () => { if (await confirm({ title: `Delete ${m.name}?`, confirmLabel: "Delete", danger: true })) { await api.deleteModel(m.id); toast("success", "Model deleted"); refresh(); } }}>Delete</button>
                </div>
              </li>
            ))}
            {group(kind).length === 0 && <li className="none">None configured.</li>}
          </ul>
        </section>
      ))}

      {form && (
        <div className="backdrop" onMouseDown={() => setForm(null)}>
        <form className="form dialog wide" onSubmit={save} onMouseDown={(e) => e.stopPropagation()}>
          <h3>{form.id ? "Edit" : "Add"} {form.kind} model</h3>
          <label>Name<input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
          <label>Provider
            <select value={form.provider} onChange={(e) => { const p = e.target.value as Provider; setForm({ ...form, provider: p, base_url: PROVIDER_URL[p] }); }}>
              <option value="openai_compat">OpenAI-compatible (llama.cpp, LM Studio, vLLM, OpenAI…)</option>
              <option value="ollama">Ollama</option>
              <option value="anthropic">Anthropic (cloud)</option>
            </select>
          </label>
          <label>Base URL<input required value={form.base_url} onChange={(e) => setForm({ ...form, base_url: e.target.value })} /></label>
          <label>Model name<input required value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} /></label>
          <label>API key <small>(optional; stored in OS keychain{form.id ? "; leave blank to keep existing" : ""})</small>
            <input type="password" onChange={(e) => setForm({ ...form, api_key: e.target.value || undefined })} />
          </label>
          <label className="toggle"><input type="checkbox" checked={form.is_default} onChange={(e) => setForm({ ...form, is_default: e.target.checked })} /> Use as default {form.kind} model</label>
          {form.kind === "embedding" && form.provider === "openai_compat" && (
            <p className="hint">llama.cpp: start with <code>llama-server -m bge-m3.gguf --embeddings --pooling cls --port 8081 -c 8192 -b 8192 -ub 8192 -np 1</code></p>
          )}
          <div className="dialog-actions"><button type="button" className="btn" onClick={() => setForm(null)}>Cancel</button><button className="btn btn-primary">Save</button></div>
        </form>
        </div>
      )}
      {err && <div className="status error">{err}</div>}
    </div>
  );
}
