"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pause, Play, Plug, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useToast, LoadingMail } from "./ui";
import { fmt as fmtDate, num } from "../time";
import { askConfirm, askPassword } from "../apps/dialogs";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
const ago = (d: string | null) => {
  if (!d) return "never";
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : fmtDate(d, "dateLong");
};

interface Account {
  id: string; protocol: "imap" | "pop3"; email: string; host: string; port: number; username: string; status: "active" | "paused" | "error"; folderScope: "inbox" | "all";
  intervalMinutes: number; targetFolderName: string; messagesImported: number; lastSyncAt: string | null; lastSuccessAt: string | null; lastError: string | null;
}
type List = { allowed: boolean; maxAccounts: number; accounts: Account[] };

const PROVIDERS: { match: RegExp; label: string; host: string; pop: string | null; help: string }[] = [
  { match: /@(gmail|googlemail)\.com$/i, label: "Gmail", host: "imap.gmail.com", pop: "pop.gmail.com", help: "Use an app password (Google Account → Security → App passwords)." },
  { match: /@(outlook|hotmail|live|msn)\.[a-z.]+$/i, label: "Outlook.com", host: "outlook.office365.com", pop: "outlook.office365.com", help: "If two-step verification is on, create an app password in your Microsoft account." },
  { match: /@(yahoo|ymail)\.[a-z.]+$/i, label: "Yahoo Mail", host: "imap.mail.yahoo.com", pop: "pop.mail.yahoo.com", help: "Yahoo requires an app password (Account security → Generate app password)." },
  { match: /@(icloud|me|mac)\.com$/i, label: "iCloud Mail", host: "imap.mail.me.com", pop: null, help: "Create an app-specific password at appleid.apple.com." },
  { match: /@zoho(mail)?\.[a-z.]+$/i, label: "Zoho Mail", host: "imap.zoho.com", pop: "pop.zoho.com", help: "Turn on IMAP (or POP) access in Zoho Mail settings first." },
];
const STATUS = { active: ["Fetching", "accepted"], paused: ["Paused", ""], error: ["Needs attention", "declined"] } as const;

/** `visible`: whether the Settings tab showing this is the one in front (it stays mounted behind other tabs). */
export function ExternalAccounts({ mailboxId, visible = true }: { mailboxId: string; visible?: boolean }) {
  const toast = useToast();
  const [d, setD] = useState<List | null>(null);
  const [adding, setAdding] = useState(false);
  const base = `mailboxes/${mailboxId}/external-accounts`;
  const load = useCallback(() => { void api<List>(base).then(setD, (e) => toast({ text: errText(e), kind: "error" })); }, [base, toast]);
  useEffect(load, [load]);
  // Sync status refreshes every 15 s, only while it can be seen (not behind another tab or in a hidden browser tab);
  // coming back into view refreshes at once.
  useEffect(() => {
    if (!visible) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => { if (!timer && document.visibilityState === "visible") timer = setInterval(load, 15_000); };
    const stop = () => { clearInterval(timer); timer = undefined; };
    const onVis = () => { if (document.visibilityState === "visible") { load(); start(); } else stop(); };
    start();
    document.addEventListener("visibilitychange", onVis);
    return () => { stop(); document.removeEventListener("visibilitychange", onVis); };
  }, [load, visible]);
  const wasVisible = useRef(visible);
  useEffect(() => { if (visible && !wasVisible.current) load(); wasVisible.current = visible; }, [visible, load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  if (!d) return <LoadingMail compact />;

  return (
    <>
      <h2>{t("External accounts")}</h2>
      <div className="muted">Bring mail from your other accounts (Gmail, Outlook.com, Yahoo and any IMAP or POP3 account) into Relaymail. New mail is fetched automatically; nothing is changed or deleted in the other account.</div>
      {!d.allowed && <div className="banner">Your organization doesn&apos;t allow connecting outside accounts.{d.accounts.length ? " Existing accounts are paused." : ""}</div>}
      {d.accounts.length === 0 ? (d.allowed && <div className="muted">No accounts connected.</div>) : (
        <div style={{ display: "grid", gap: 10 }}>
          {d.accounts.map((a) => (
            <div key={a.id} className="admin-card">
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <div><strong>{a.email}</strong> <span className={`att-status ${STATUS[a.status][1]}`}>{STATUS[a.status][0]}</span>
                  <div className="muted" style={{ fontSize: 11.5 }}>{a.protocol === "pop3" ? "POP3 · " : ""}{a.host} · {a.folderScope === "all" ? "All folders" : "Inbox"} → {a.targetFolderName} · every {a.intervalMinutes} min</div></div>
                <div className="row">
                  {a.status === "active" && <button className="btn" onClick={() => void run(() => api(`${base}/${a.id}/sync`, { method: "POST" }), "Fetching now")}><RefreshCw {...I} />Fetch now</button>}
                  {a.status === "error" && <button className="btn btn-primary" onClick={async () => { const password = await askPassword(`Current password or app password for ${a.username}`, { title: "Update password", ok: "Save", autoComplete: "off" }); if (password) void run(() => api(`${base}/${a.id}`, { method: "PATCH", body: { password } }), "Password updated, fetching mail"); }}>Update password</button>}
                  {a.status !== "error" && <button className="btn" onClick={() => void run(() => api(`${base}/${a.id}`, { method: "PATCH", body: { paused: a.status === "active" } }), a.status === "active" ? "Paused" : "Resumed")}>{a.status === "active" ? <><Pause {...I} />Pause</> : <><Play {...I} />Resume</>}</button>}
                  <select className="input" style={{ width: "auto" }} value={a.intervalMinutes} title="How often to check" onChange={(e) => void run(() => api(`${base}/${a.id}`, { method: "PATCH", body: { intervalMinutes: Number(e.target.value) } }), "Saved")}>
                    {[5, 10, 15, 30, 60].map((n) => <option key={n} value={n}>Every {n} min</option>)}
                  </select>
                  <button className="icon-btn sm" title="Remove" onClick={async () => { if (await askConfirm(`Stop fetching from ${a.email}? Mail already copied stays in Relaymail.`)) void run(() => api(`${base}/${a.id}`, { method: "DELETE" }), "Account removed"); }}><Trash2 size={15} /></button>
                </div>
              </div>
              <div className="muted" style={{ fontSize: 11.5 }}>{num(a.messagesImported)} messages fetched · last checked {ago(a.lastSyncAt)}{a.lastSuccessAt && a.lastSuccessAt !== a.lastSyncAt ? ` · last successful ${ago(a.lastSuccessAt)}` : ""}</div>
              {a.lastError && <div className={a.status === "error" ? "error" : "muted"} style={{ fontSize: 11.5 }}>{a.lastError}</div>}
            </div>
          ))}
        </div>
      )}
      {d.allowed && d.accounts.length < d.maxAccounts && <button className="btn btn-primary" style={{ justifySelf: "start" }} onClick={() => setAdding(true)}><Plus {...I} />Add account</button>}
      {adding && <AddAccount base={base} onClose={() => setAdding(false)} onAdded={() => { setAdding(false); toast({ text: "Connected. Fetching your mail…" }); load(); }} />}
    </>
  );
}

function AddAccount({ base, onClose, onAdded }: { base: string; onClose: () => void; onAdded: () => void }) {
  const [f, setF] = useState({ protocol: "imap" as "imap" | "pop3", email: "", host: "", port: 993, secure: true, username: "", password: "", folderScope: "inbox", deliverTo: "folder", intervalMinutes: 10, initialSync: "recent" });
  const [advanced, setAdvanced] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const provider = PROVIDERS.find((p) => p.match.test(f.email));
  const presetHost = (p: (typeof PROVIDERS)[number] | undefined, protocol: "imap" | "pop3") => (p ? (protocol === "pop3" ? p.pop : p.host) : null);
  const isPreset = (host: string) => !host || PROVIDERS.some((q) => q.host === host || q.pop === host);
  const setEmail = (email: string) => {
    const p = PROVIDERS.find((x) => x.match.test(email));
    setF((x) => ({ ...x, email, username: !x.username || x.username === x.email ? email : x.username, host: presetHost(p, x.protocol) && isPreset(x.host) ? presetHost(p, x.protocol)! : x.host }));
  };
  const setProtocol = (protocol: "imap" | "pop3") => setF((x) => ({
    ...x, protocol, port: protocol === "pop3" ? (x.secure ? 995 : 110) : (x.secure ? 993 : 143), folderScope: protocol === "pop3" ? "inbox" : x.folderScope,
    host: isPreset(x.host) ? presetHost(provider, protocol) ?? "" : x.host,
  }));
  const noPop = f.protocol === "pop3" && provider && !provider.pop;
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setError(null); setBusy(true);
    try { await api(base, { body: { ...f, host: f.host.trim() } }); onAdded(); } catch (err) { setError(errText(err)); } finally { setBusy(false); }
  };
  return (
    <Modal title="Add an external account" onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={submit}>
        <label className="muted">Email address<input className="input" type="email" required autoFocus value={f.email} onChange={(e) => setEmail(e.target.value.trim())} placeholder="you@gmail.com" /></label>
        <label className="muted">Password or app password<input className="input" type="password" required autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
        {provider && <div className="muted" style={{ fontSize: 11.5 }}>{provider.label}: {provider.help}</div>}
        <label className="muted">Account type<select className="input" value={f.protocol} onChange={(e) => setProtocol(e.target.value as "imap" | "pop3")}><option value="imap">IMAP (recommended: all folders, keeps read and flagged state)</option><option value="pop3">POP3 (Inbox only)</option></select></label>
        {noPop && <div className="error" style={{ fontSize: 11.5 }}>{provider.label} doesn&apos;t offer POP3. Use IMAP.</div>}
        {(!provider || advanced || noPop) && (
          <>
            <div className="row" style={{ alignItems: "end" }}>
              <label className="muted" style={{ flex: 1 }}>{f.protocol === "pop3" ? "POP3" : "IMAP"} server<input className="input" required value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder={f.protocol === "pop3" ? "pop.example.com" : "imap.example.com"} /></label>
              <label className="muted" style={{ width: 90 }}>Port<input className="input" type="number" min={1} max={65535} required value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} /></label>
            </div>
            <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.secure} onChange={(e) => setF({ ...f, secure: e.target.checked, port: f.protocol === "pop3" ? (e.target.checked ? 995 : 110) : (e.target.checked ? 993 : 143) })} />Use SSL/TLS{!f.secure && " (otherwise the connection must offer STARTTLS)"}</label>
            <label className="muted">Username<input className="input" required value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></label>
          </>
        )}
        {provider && !advanced && <button type="button" className="link-btn" style={{ justifySelf: "start" }} onClick={() => setAdvanced(true)}>Server settings</button>}
        {f.protocol === "imap" && <label className="muted">Fetch<select className="input" value={f.folderScope} onChange={(e) => setF({ ...f, folderScope: e.target.value })}><option value="inbox">Inbox only</option><option value="all">All folders (Spam and Trash are skipped)</option></select></label>}
        <label className="muted">Put the mail in<select className="input" value={f.deliverTo} onChange={(e) => setF({ ...f, deliverTo: e.target.value })}><option value="folder">A folder named after this account</option><option value="inbox">My Inbox</option></select></label>
        <label className="muted">The first time, get<select className="input" value={f.initialSync} onChange={(e) => setF({ ...f, initialSync: e.target.value })}><option value="recent">Mail from the last 30 days</option><option value="all">All existing mail</option><option value="new">Only new mail from now on</option></select></label>
        <label className="muted">Check for new mail<select className="input" value={f.intervalMinutes} onChange={(e) => setF({ ...f, intervalMinutes: Number(e.target.value) })}>{[5, 10, 15, 30, 60].map((n) => <option key={n} value={n}>Every {n} minutes</option>)}</select></label>
        <div className="muted" style={{ fontSize: 11.5 }}>The password is stored encrypted and only used to fetch mail. Received mail gets spam checks and your filters, like mail sent here directly.{f.protocol === "pop3" && " With POP3, mail stays on the other server; read and flagged state isn't copied."}</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy || Boolean(noPop)}>{busy ? <><Plug {...I} />Connecting…</> : "Connect"}</button>
        </div>
      </form>
    </Modal>
  );
}
