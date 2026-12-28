"use client";
import { t } from "../i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { LogIn, Pause, Play, Plug, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../api";
import { Modal, useToast, LoadingMail } from "./ui";
import { fmt as fmtDate, num } from "../time";
import { askConfirm, askPassword, errText } from "../apps/dialogs";
import type { Folder } from "./types";

const I = { size: 16, strokeWidth: 1.6 } as const;
const ago = (d: string | null) => {
  if (!d) return t("never");
  const m = Math.round((Date.now() - new Date(d).getTime()) / 60_000);
  return m < 1 ? t("just now") : m < 60 ? t("{n} min ago", { n: m }) : m < 1440 ? t("{n} h ago", { n: Math.round(m / 60) }) : fmtDate(d, "dateLong");
};

type Provider = "google" | "microsoft";
interface Account {
  id: string; protocol: "imap" | "pop3"; email: string; host: string; port: number; username: string; status: "active" | "paused" | "error" | "done"; folderScope: "inbox" | "all";
  intervalMinutes: number; targetFolderName: string; messagesImported: number; lastSyncAt: string | null; lastSuccessAt: string | null; lastError: string | null;
  authKind: "password" | "oauth"; oauthProvider: Provider | null; mode: "periodic" | "once"; leaveOnServer: boolean;
}
type List = { allowed: boolean; maxAccounts: number; providers: Provider[]; accounts: Account[] };

/** help: translated where shown. */
const PROVIDERS: { match: RegExp; label: string; host: string; pop: string | null; help: string }[] = [
  { match: /@(gmail|googlemail)\.com$/i, label: "Gmail", host: "imap.gmail.com", pop: "pop.gmail.com", help: "Use an app password (Google Account → Security → App passwords)." },
  { match: /@(outlook|hotmail|live|msn)\.[a-z.]+$/i, label: "Outlook.com", host: "outlook.office365.com", pop: "outlook.office365.com", help: "If two-step verification is on, create an app password in your Microsoft account." },
  { match: /@(yahoo|ymail)\.[a-z.]+$/i, label: "Yahoo Mail", host: "imap.mail.yahoo.com", pop: "pop.mail.yahoo.com", help: "Yahoo requires an app password (Account security → Generate app password)." },
  { match: /@(icloud|me|mac)\.com$/i, label: "iCloud Mail", host: "imap.mail.me.com", pop: null, help: "Create an app-specific password at appleid.apple.com." },
  { match: /@zoho(mail)?\.[a-z.]+$/i, label: "Zoho Mail", host: "imap.zoho.com", pop: "pop.zoho.com", help: "Turn on IMAP (or POP) access in Zoho Mail settings first." },
];
/** Plain provider names for the sign-in buttons. */
const SIGN_IN_LABEL: Record<Provider, string> = { google: "Import from Gmail", microsoft: "Import from Outlook.com" };
/** Labels translated where shown. */
const STATUS = { active: ["Fetching", "accepted"], paused: ["Paused", ""], error: ["Needs attention", "declined"], done: ["Import finished", "accepted"] } as const;

/** Why a provider sign-in didn't connect (the ?oauth_error= code the server sends back). Translated where shown. */
const OAUTH_ERRORS: Record<string, string> = {
  expired: "The sign-in took too long or was already used. Try again.",
  denied: "Access wasn't allowed, so nothing was connected.",
  provider: "The provider couldn't complete the sign-in. Try again.",
  session: "Sign in here as the same person who started, then try again.",
  not_configured: "Your organization hasn't set up signing in with this provider.",
  wrong_account: "You signed in with a different account than the one listed. Sign in with that account.",
  no_email: "The provider didn't say which account signed in. Try again.",
  grant: "The provider refused access. Try again, and accept all the requested permissions.",
  limit: "You've connected as many accounts as allowed.",
  duplicate: "This account is already connected.",
  forbidden: "Your organization doesn't allow this import.",
  refused: "The import couldn't be set up. Try again.",
  generic: "Something went wrong. Try again.",
};

/** The result of a provider sign-in, once, from the address; removed from it so a refresh doesn't repeat it. */
export function takeOAuthResult(): { ok: true } | { error: string } | null {
  if (typeof window === "undefined") return null;
  const q = new URLSearchParams(window.location.search);
  const ok = q.get("oauth"), err = q.get("oauth_error");
  if (!ok && !err) return null;
  q.delete("oauth"); q.delete("oauth_error");
  window.history.replaceState(window.history.state, "", `${window.location.pathname}${q.size ? `?${q}` : ""}${window.location.hash}`);
  return ok === "ok" ? { ok: true } : { error: err ?? "generic" };
}
export const oauthErrorText = (code: string) => t(OAUTH_ERRORS[code] ?? OAUTH_ERRORS.generic!);

/** Folders mail can be delivered into: Inbox, Archive and the person's own folders. */
function useTargetFolders(mailboxId: string) {
  const [folders, setFolders] = useState<Folder[]>([]);
  useEffect(() => { void api<{ folders: Folder[] }>(`mailboxes/${mailboxId}/folders`).then((r) => setFolders(r.folders.filter((f) => ["archive", "custom"].includes(f.kind))), () => undefined); }, [mailboxId]);
  return folders;
}

/** `visible`: whether the Settings tab showing this is the one in front (it stays mounted behind other tabs). */
export function ExternalAccounts({ mailboxId, visible = true }: { mailboxId: string; visible?: boolean }) {
  const toast = useToast();
  const [d, setD] = useState<List | null>(null);
  const [adding, setAdding] = useState(false);
  const [signingIn, setSigningIn] = useState<Provider | null>(null);
  const base = `mailboxes/${mailboxId}/external-accounts`;
  const load = useCallback(() => { void api<List>(base).then(setD, (e) => toast({ text: errText(e), kind: "error" })); }, [base, toast]);
  useEffect(load, [load]);
  // Back from a provider sign-in: say how it went.
  useEffect(() => {
    const r = takeOAuthResult();
    if (r) toast("ok" in r ? { text: t("Connected. Fetching your mail…") } : { text: oauthErrorText(r.error), kind: "error" });
  }, [toast]);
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
  const signInAgain = async (a: Account) => {
    try { window.location.assign((await api<{ url: string }>(`${base}/${a.id}/reauthorize`, { method: "POST" })).url); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  if (!d) return <LoadingMail compact />;
  const canAdd = d.allowed && d.accounts.length < d.maxAccounts;

  return (
    <>
      <h2>{t("External accounts")}</h2>
      <div className="muted">{t("Bring mail from your other accounts (Gmail, Outlook.com, Yahoo and any IMAP or POP3 account) into Bishnoi. New mail is fetched automatically; nothing is changed or deleted in the other account.")}</div>
      {!d.allowed && <div className="banner">{t("Your organization doesn't allow connecting outside accounts.")}{d.accounts.length ? ` ${t("Existing accounts are paused.")}` : ""}</div>}
      {d.accounts.length === 0 ? (d.allowed && <div className="muted">{t("No accounts connected.")}</div>) : (
        <div style={{ display: "grid", gap: 10 }}>
          {d.accounts.map((a) => (
            <div key={a.id} className="admin-card">
              <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
                <div><strong>{a.email}</strong> <span className={`att-status ${STATUS[a.status][1]}`}>{t(STATUS[a.status][0])}</span>
                  <div className="muted" style={{ fontSize: 11.5 }}>{a.protocol === "pop3" ? "POP3 · " : ""}{a.authKind === "oauth" ? t("signed in with {provider}", { provider: a.oauthProvider === "google" ? "Google" : "Microsoft" }) : a.host} · {a.folderScope === "all" ? t("All folders") : t("Inbox")} → {a.targetFolderName} · {a.mode === "once" ? t("one-time import") : t("every {n} min", { n: a.intervalMinutes })}{a.protocol === "pop3" && !a.leaveOnServer ? ` · ${t("deleted from the server after copying")}` : ""}</div></div>
                <div className="row">
                  {a.status === "active" && <button className="btn" onClick={() => void run(() => api(`${base}/${a.id}/sync`, { method: "POST" }), t("Fetching now"))}><RefreshCw {...I} />{t("Fetch now")}</button>}
                  {a.status === "done" && <button className="btn" onClick={() => void run(() => api(`${base}/${a.id}/sync`, { method: "POST" }), t("Fetching now"))}><RefreshCw {...I} />{t("Import new mail")}</button>}
                  {a.status === "error" && a.authKind === "oauth" && <button className="btn btn-primary" onClick={() => void signInAgain(a)}><LogIn {...I} />{t("Sign in again")}</button>}
                  {a.status === "error" && a.authKind !== "oauth" && <button className="btn btn-primary" onClick={async () => { const password = await askPassword(t("Current password or app password for {user}", { user: a.username }), { title: "Update password", ok: "Save", autoComplete: "off" }); if (password) void run(() => api(`${base}/${a.id}`, { method: "PATCH", body: { password } }), t("Password updated, fetching mail")); }}>{t("Update password")}</button>}
                  {(a.status === "active" || a.status === "paused") && <button className="btn" onClick={() => void run(() => api(`${base}/${a.id}`, { method: "PATCH", body: { paused: a.status === "active" } }), a.status === "active" ? t("Paused") : t("Resumed"))}>{a.status === "active" ? <><Pause {...I} />{t("Pause")}</> : <><Play {...I} />{t("Resume")}</>}</button>}
                  {a.mode !== "once" && <select className="input" style={{ width: "auto" }} value={a.intervalMinutes} title={t("How often to check")} aria-label={t("How often to check")} onChange={(e) => void run(() => api(`${base}/${a.id}`, { method: "PATCH", body: { intervalMinutes: Number(e.target.value) } }), t("Saved"))}>
                    {[5, 10, 15, 30, 60].map((n) => <option key={n} value={n}>{t("Every {n} min", { n })}</option>)}
                  </select>}
                  {a.protocol === "pop3" && <label className="row" style={{ display: "flex", fontSize: 12 }}><input type="checkbox" className="check" checked={a.leaveOnServer} onChange={(e) => void run(() => api(`${base}/${a.id}`, { method: "PATCH", body: { leaveOnServer: e.target.checked } }), t("Saved"))} />{t("Leave a copy on the server")}</label>}
                  <button className="icon-btn sm" title={t("Remove")} aria-label={t("Remove {name}", { name: a.email })} onClick={async () => { if (await askConfirm(t("Stop fetching from {email}? Mail already copied stays in Bishnoi.", { email: a.email }), { ok: "Remove", danger: true })) void run(() => api(`${base}/${a.id}`, { method: "DELETE" }), t("Account removed")); }}><Trash2 size={15} /></button>
                </div>
              </div>
              <div className="muted" style={{ fontSize: 11.5 }}>{t("{n} messages fetched", { n: num(a.messagesImported) })} · {t("last checked {when}", { when: ago(a.lastSyncAt) })}{a.lastSuccessAt && a.lastSuccessAt !== a.lastSyncAt ? ` · ${t("last successful {when}", { when: ago(a.lastSuccessAt) })}` : ""}</div>
              {a.lastError && <div className={a.status === "error" ? "error" : "muted"} role={a.status === "error" ? "alert" : undefined} style={{ fontSize: 11.5 }}>{errText(new Error(a.lastError))}</div>}
            </div>
          ))}
        </div>
      )}
      {canAdd && (
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className="btn btn-primary" onClick={() => setAdding(true)}><Plus {...I} />{t("Add account")}</button>
          {d.providers.map((p) => <button key={p} className="btn" onClick={() => setSigningIn(p)}><LogIn {...I} />{t(SIGN_IN_LABEL[p])}</button>)}
        </div>
      )}
      {adding && <AddAccount base={base} mailboxId={mailboxId} onClose={() => setAdding(false)} onAdded={() => { setAdding(false); toast({ text: t("Connected. Fetching your mail…") }); load(); }} />}
      {signingIn && <ProviderSignIn base={base} mailboxId={mailboxId} provider={signingIn} onClose={() => setSigningIn(null)} />}
    </>
  );
}

/**
 * Settings → Import mail: one-time imports from another account (a provider sign-in, or any IMAP or POP3 server).
 * They run in the background and are listed under External accounts.
 */
export function ImportFromAccount({ mailboxId }: { mailboxId: string }) {
  const [d, setD] = useState<List | null>(null);
  const [adding, setAdding] = useState(false);
  const [signingIn, setSigningIn] = useState<Provider | null>(null);
  const [done, setDone] = useState(false);
  const base = `mailboxes/${mailboxId}/external-accounts`;
  useEffect(() => { void api<List>(base).then(setD, () => undefined); }, [base]);
  if (!d?.allowed) return null;
  const full = d.accounts.length >= d.maxAccounts;
  return (
    <div className="admin-card" style={{ display: "grid", gap: 8 }}>
      <strong>{t("Import from another account")}</strong>
      <div className="muted" style={{ fontSize: 12 }}>{t("Copy all the mail from another account into this mailbox once, in the background. Progress shows under External accounts.")}</div>
      {full ? <div className="muted" style={{ fontSize: 12 }}>{t("You've connected as many accounts as allowed.")}</div> : (
        <div className="row" style={{ flexWrap: "wrap" }}>
          {d.providers.map((p) => <button key={p} className="btn" onClick={() => setSigningIn(p)}><LogIn {...I} />{t(SIGN_IN_LABEL[p])}</button>)}
          <button className="btn" onClick={() => setAdding(true)}><Plug {...I} />{t("Import from another IMAP or POP3 account")}</button>
        </div>
      )}
      {done && <div className="muted" role="status" style={{ fontSize: 12 }}>{t("Connected. Fetching your mail…")}</div>}
      {adding && <AddAccount base={base} mailboxId={mailboxId} once onClose={() => setAdding(false)} onAdded={() => { setAdding(false); setDone(true); }} />}
      {signingIn && <ProviderSignIn base={base} mailboxId={mailboxId} provider={signingIn} once onClose={() => setSigningIn(null)} />}
    </div>
  );
}

/** Shared choices: once or periodic, what to copy first, and where it goes. */
function DeliveryFields({ f, set, folders, imap }: { f: { mode: string; initialSync: string; deliverTo: string; intervalMinutes: number; folderScope: string }; set: (p: Partial<typeof f>) => void; folders: Folder[]; imap: boolean }) {
  return (
    <>
      <label className="muted">{t("Keep fetching")}<select className="input" value={f.mode} onChange={(e) => set({ mode: e.target.value, initialSync: e.target.value === "once" && f.initialSync === "new" ? "all" : f.initialSync })}>
        <option value="periodic">{t("Keep fetching new mail")}</option><option value="once">{t("Import once (one-time import)")}</option>
      </select></label>
      {imap && <label className="muted">{t("Fetch")}<select className="input" value={f.folderScope} onChange={(e) => set({ folderScope: e.target.value })}><option value="inbox">{t("Inbox only")}</option><option value="all">{t("All folders (Spam and Trash are skipped)")}</option></select></label>}
      <label className="muted">{t("Where the mail goes")}<select className="input" value={f.deliverTo} onChange={(e) => set({ deliverTo: e.target.value })}>
        <option value="folder">{t("A folder named after this account")}</option><option value="inbox">{t("My Inbox")}</option>
        {folders.map((x) => <option key={x.id} value={x.id}>{x.kind === "archive" ? t("Archive") : x.name}</option>)}
      </select></label>
      <label className="muted">{t("What to get the first time")}<select className="input" value={f.initialSync} onChange={(e) => set({ initialSync: e.target.value })}><option value="recent">{t("Mail from the last 30 days")}</option><option value="all">{t("All existing mail")}</option>{f.mode !== "once" && <option value="new">{t("Only new mail from now on")}</option>}</select></label>
      {f.mode !== "once" && <label className="muted">{t("Check for new mail")}<select className="input" value={f.intervalMinutes} onChange={(e) => set({ intervalMinutes: Number(e.target.value) })}>{[5, 10, 15, 30, 60].map((n) => <option key={n} value={n}>{t("Every {n} minutes", { n })}</option>)}</select></label>}
    </>
  );
}

/** "Import from Gmail / Outlook.com": choose the settings, then go to the provider to sign in. */
function ProviderSignIn({ base, mailboxId, provider, once, onClose }: { base: string; mailboxId: string; provider: Provider; once?: boolean; onClose: () => void }) {
  const folders = useTargetFolders(mailboxId);
  const [f, setF] = useState({ mode: once ? "once" : "periodic", initialSync: once ? "all" : "recent", deliverTo: "folder", intervalMinutes: 10, folderScope: once ? "all" : "inbox" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setError(null); setBusy(true);
    try { window.location.assign((await api<{ url: string }>(`${base}/oauth`, { body: { ...f, provider } })).url); } catch (err) { setError(errText(err)); setBusy(false); }
  };
  return (
    <Modal title={t(SIGN_IN_LABEL[provider])} onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={submit}>
        <div className="muted" style={{ fontSize: 12 }}>{t("You'll sign in with {provider} and allow Bishnoi to read your mail. No password is stored here, and nothing is changed or deleted in that account.", { provider: provider === "google" ? "Google" : "Microsoft" })}</div>
        <DeliveryFields f={f} set={(p) => setF({ ...f, ...p })} folders={folders} imap />
        {error && <div className="error" role="alert">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button>
          <button className="btn btn-primary" disabled={busy}><LogIn {...I} />{t("Continue to sign in")}</button>
        </div>
      </form>
    </Modal>
  );
}

function AddAccount({ base, mailboxId, once, onClose, onAdded }: { base: string; mailboxId: string; once?: boolean; onClose: () => void; onAdded: () => void }) {
  const folders = useTargetFolders(mailboxId);
  const [f, setF] = useState({ protocol: "imap" as "imap" | "pop3", email: "", host: "", port: 993, secure: true, username: "", password: "", folderScope: once ? "all" : "inbox", deliverTo: "folder", intervalMinutes: 10, initialSync: once ? "all" : "recent", mode: once ? "once" : "periodic", leaveOnServer: true });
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
    <Modal title={t("Add an external account")} onClose={onClose} dirty={Boolean(f.email || f.password)}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={submit}>
        <label className="muted">{t("Email address")}<input className="input" type="email" required autoFocus value={f.email} onChange={(e) => setEmail(e.target.value.trim())} placeholder="you@gmail.com" /></label>
        <label className="muted">{t("Password or app password")}<input className="input" type="password" required autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
        {provider && <div className="muted" style={{ fontSize: 11.5 }}>{provider.label}: {t(provider.help)}</div>}
        <label className="muted">{t("Account type")}<select className="input" value={f.protocol} onChange={(e) => setProtocol(e.target.value as "imap" | "pop3")}><option value="imap">{t("IMAP (recommended: all folders, keeps read and flagged state)")}</option><option value="pop3">{t("POP3 (Inbox only)")}</option></select></label>
        {noPop && <div className="error" style={{ fontSize: 11.5 }}>{t("{provider} doesn't offer POP3. Use IMAP.", { provider: provider.label })}</div>}
        {(!provider || advanced || noPop) && (
          <>
            <div className="row" style={{ alignItems: "end" }}>
              <label className="muted" style={{ flex: 1 }}>{t(f.protocol === "pop3" ? "POP3 server" : "IMAP server")}<input className="input" required value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder={f.protocol === "pop3" ? "pop.example.com" : "imap.example.com"} /></label>
              <label className="muted" style={{ width: 90 }}>{t("Port")}<input className="input" type="number" min={1} max={65535} required value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} /></label>
            </div>
            <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.secure} onChange={(e) => setF({ ...f, secure: e.target.checked, port: f.protocol === "pop3" ? (e.target.checked ? 995 : 110) : (e.target.checked ? 993 : 143) })} />{t("Use SSL/TLS")}{!f.secure && ` ${t("(otherwise the connection must offer STARTTLS)")}`}</label>
            <label className="muted">{t("Username")}<input className="input" required value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></label>
          </>
        )}
        {provider && !advanced && <button type="button" className="link-btn" style={{ justifySelf: "start" }} onClick={() => setAdvanced(true)}>{t("Server settings")}</button>}
        <DeliveryFields f={f} set={(p) => setF({ ...f, ...p })} folders={folders} imap={f.protocol === "imap"} />
        {f.protocol === "pop3" && <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.leaveOnServer} onChange={(e) => setF({ ...f, leaveOnServer: e.target.checked })} />{t("Leave a copy on the server")}</label>}
        <div className="muted" style={{ fontSize: 11.5 }}>{t("The password is stored encrypted and only used to fetch mail. Received mail gets spam checks and your filters, like mail sent here directly.")}{f.protocol === "pop3" && ` ${f.leaveOnServer ? t("With POP3, mail stays on the other server; read and flagged state isn't copied.") : t("Each message is deleted from the other server once it is safely copied here.")}`}</div>
        {error && <div className="error" role="alert">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose}>{t("Cancel")}</button>
          <button className="btn btn-primary" disabled={busy || Boolean(noPop)}>{busy ? <><Plug {...I} />{t("Connecting…")}</> : t("Connect")}</button>
        </div>
      </form>
    </Modal>
  );
}
