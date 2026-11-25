import { useEffect, useState } from "react";

export type ThemeMode = "system" | "light" | "dark";
export const ACCENTS = { indigo: "#5b5bf0", teal: "#0d9488", rose: "#e11d48", amber: "#d97706", emerald: "#059669", sky: "#0284c7" } as const;
export type Accent = keyof typeof ACCENTS;

function read<T extends string>(key: string, fallback: T, allowed: readonly string[]): T {
  try { const v = localStorage.getItem(key); if (v && allowed.includes(v)) return v as T; } catch { /* storage unavailable */ }
  return fallback;
}
function write(key: string, value: string) { try { localStorage.setItem(key, value); } catch { /* ignore */ } }

export function applyTheme(mode: ThemeMode, accent: Accent) {
  const root = document.documentElement;
  root.dataset.theme = mode;
  root.dataset.accent = accent;
}

/** Persisted UI preferences (browser storage only: nothing here is sensitive). */
export function usePrefs() {
  const [mode, setModeState] = useState<ThemeMode>(() => read("theme", "system", ["system", "light", "dark"]));
  const [accent, setAccentState] = useState<Accent>(() => read("accent", "indigo", Object.keys(ACCENTS)));
  const [pageSize, setPageSizeState] = useState<number>(() => Number(read("pageSize", "50", ["25", "50", "100", "200", "500"])));
  const [autoSync, setAutoSyncState] = useState<number>(() => Number(read<string>("autoSync", "5", ["0", "1", "5", "15", "30"])));
  const [loadImages, setLoadImagesState] = useState<boolean>(() => read<string>("loadImages", "no", ["yes", "no"]) === "yes");

  useEffect(() => applyTheme(mode, accent), [mode, accent]);

  return {
    mode, accent, pageSize, loadImages, autoSync,
    setAutoSync: (n: number) => { write("autoSync", String(n)); setAutoSyncState(n); },
    setMode: (m: ThemeMode) => { write("theme", m); setModeState(m); },
    setAccent: (a: Accent) => { write("accent", a); setAccentState(a); },
    setPageSize: (n: number) => { write("pageSize", String(n)); setPageSizeState(n); },
    setLoadImages: (b: boolean) => { write("loadImages", b ? "yes" : "no"); setLoadImagesState(b); },
  };
}
export type Prefs = ReturnType<typeof usePrefs>;
