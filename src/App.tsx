import { useCallback, useEffect, useRef, useState } from "react";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { Activity as ActivityIcon, Cpu, Mail, Moon, Settings, Sun, Users } from "lucide-react";
import { Account, api } from "./api";
import { Tab } from "./nav";
import { usePrefs } from "./theme";
import { FeedbackProvider, useFeedback } from "./ui/feedback";
import AccountsView from "./views/AccountsView";
import ActivityView from "./views/ActivityView";
import MailView from "./views/MailView";
import ModelsView from "./views/ModelsView";
import SettingsView from "./views/SettingsView";
import logo from "./logo.svg";
import "./styles.css";

const NAV: { tab: Tab; label: string; Icon: typeof Mail }[] = [
  { tab: "mail", label: "Mail", Icon: Mail },
  { tab: "activity", label: "Activity", Icon: ActivityIcon },
  { tab: "accounts", label: "Accounts", Icon: Users },
  { tab: "models", label: "AI models", Icon: Cpu },
  { tab: "settings", label: "Settings", Icon: Settings },
];

async function notifyNative(n: number) {
  try {
    let ok = await isPermissionGranted();
    if (!ok) ok = (await requestPermission()) === "granted";
    if (ok) sendNotification({ title: "MailMind", body: `${n} new message${n === 1 ? "" : "s"}` });
  } catch { /* notifications unavailable */ }
}

export default function App() {
  return (
    <FeedbackProvider>
      <Shell />
    </FeedbackProvider>
  );
}

function Shell() {
  const [tab, setTab] = useState<Tab>("mail");
  const [accounts, setAccounts] = useState<Account[]>([]);
  const prefs = usePrefs();
  const { toast } = useFeedback();
  const [tick, setTick] = useState(0);
  const syncing = useRef(false);

  // Background sync of every account's INBOX. Polling (not IMAP IDLE), so new mail shows up within the chosen interval.
  useEffect(() => {
    if (!prefs.autoSync || accounts.length === 0) return;
    const run = async () => {
      if (syncing.current) return;
      syncing.current = true;
      try {
        let fresh = 0, changed = 0;
        for (const a of accounts) {
          const r = await api.syncAccount(a.id, ["inbox", "drafts"]);
          fresh += r.new; changed += r.changed;
        }
        if (fresh + changed > 0) setTick((t) => t + 1);
        if (fresh > 0) { if (document.hasFocus()) toast("info", `${fresh} new message${fresh === 1 ? "" : "s"}`); else notifyNative(fresh); }
      } catch (e) { console.warn("background sync failed", e); } finally { syncing.current = false; }
    };
    const id = setInterval(run, prefs.autoSync * 60_000);
    return () => clearInterval(id);
  }, [accounts, prefs.autoSync, toast]);

  const refresh = useCallback(() => { api.listAccounts().then(setAccounts).catch(console.error); }, []);
  useEffect(refresh, [refresh]);

  const dark = prefs.mode === "dark" || (prefs.mode === "system" && matchMedia("(prefers-color-scheme: dark)").matches);

  return (
      <div className="app">
        <nav>
          <div className="brand"><img src={logo} alt="" />MailMind</div>
          {NAV.map(({ tab: t, label, Icon }) => (
            <button key={t} className={`nav-item ${tab === t ? "active" : ""}`} onClick={() => setTab(t)}>
              <Icon size={17} />{label}
            </button>
          ))}
          <div className="spacer" />
          <button className="nav-item" onClick={() => prefs.setMode(dark ? "light" : "dark")} title="Toggle light/dark">
            {dark ? <Sun size={17} /> : <Moon size={17} />}{dark ? "Light mode" : "Dark mode"}
          </button>
        </nav>
        <main key={tab} className="view">
          {tab === "mail" && <MailView accounts={accounts} prefs={prefs} goto={setTab} reloadTick={tick} />}
          {tab === "activity" && <ActivityView />}
          {tab === "accounts" && <AccountsView accounts={accounts} refresh={refresh} />}
          {tab === "models" && <ModelsView />}
          {tab === "settings" && <SettingsView prefs={prefs} />}
        </main>
      </div>
  );
}
