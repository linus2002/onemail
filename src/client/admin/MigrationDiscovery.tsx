"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Download, FileSearch, Gavel, KeyRound, LogIn, Paperclip, Play, Plug, Plus, RefreshCw, Search, Square, Trash2, Upload } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useMenu, useToast, LoadingMail, pressable } from "../mail/ui";
import { formatSize } from "../mail/types";
import { PeoplePicker, toggleIn, usePeople } from "./GroupsAliases";
import { fmt as fmtDate, num } from "../time";
import { readSpreadsheet } from "../spreadsheet";
import { askConfirm, askPassword, showAlert, errText } from "../apps/dialogs";
import { LoadError } from "./LoadError";
import { snapshot, useAdminDirty } from "./dirty";
import { useUrlParam } from "./urlParam";
import { t as tr } from "../i18n";
import { translateServerMessage } from "../apps/server-messages";
import { EmptyState } from "./EmptyState";
import { oauthErrorText, takeOAuthResult } from "../mail/ExternalAccounts";

const I = { size: 16, strokeWidth: 1.6 } as const;
const fmt = (n: number) => num(n);
const when = (d: string | null) => (d ? fmtDate(d) : "—");

// ================================================================ migration
type AccountStatus = "pending" | "queued" | "running" | "done" | "failed" | "stopped";
type Provider = "imap" | "microsoft" | "google";
type AuthMode = "password" | "consent" | "service";
interface MigrationRow { id: string; name: string; host: string; port: number; secure: boolean; provider: Provider; authMode: AuthMode; createdAt: string; accounts: number; active: number; done: number; failed: number; messagesTotal: number; messagesImported: number }
interface Account { id: string; mailboxId: string; address: string; displayName: string; username: string; status: AccountStatus; signedIn: boolean; messagesTotal: number; messagesImported: number; messagesSkipped: number; bytesImported: number; lastError: string | null; startedAt: string | null; finishedAt: string | null; folders: { path: string; total: number; imported: number; skipped: number }[] }
interface Options { skipSpamTrash: boolean; since: string | null; excludeFolders: string[]; includeDrafts?: boolean }
interface MigrationDetail { id: string; name: string; host: string; port: number; secure: boolean; provider: Provider; authMode: AuthMode; options: Options; accounts: Account[] }
/** Provider names are not translated. */
const PROVIDER_LABEL: Record<Provider, string> = { imap: "IMAP", microsoft: "Microsoft 365", google: "Google Workspace" };
interface TestResult { ok: boolean; error: string | null; folders: { path: string; copy: boolean; note: string }[] }

// Labels are English here and translated where shown.
const STATUS: Record<AccountStatus, [string, string]> = {
  pending: ["Not started", ""], queued: ["Waiting", "tentative"], running: ["Copying", "tentative"], done: ["Finished", "accepted"], failed: ["Failed", "declined"], stopped: ["Stopped", ""],
};

function Progress({ done, total }: { done: number; total: number }) {
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return (
    <div style={{ display: "grid", gap: 3, minWidth: 120 }}>
      <div className="meter" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${pct}%` }} /></div>
      <span className="muted" style={{ fontSize: 11 }}>{total ? tr("{done} of {total} ({pct}%)", { done: fmt(done), total: fmt(total), pct }) : done ? fmt(done) : tr("No mail counted yet")}</span>
    </div>
  );
}

export function MigrationSection() {
  const [rows, setRows] = useState<MigrationRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The open migration is in the URL (&id=…), so a refresh or Back keeps the place.
  const [open, setOpen] = useUrlParam("id");
  const [creating, setCreating] = useState(false);
  const [apps, setApps] = useState(false);
  const toast = useToast();
  // Back from signing in for an account (?oauth=ok or ?oauth_error=…).
  useEffect(() => {
    const r = takeOAuthResult();
    if (r) toast("ok" in r ? { text: tr("Signed in. You can start this account now.") } : { text: oauthErrorText(r.error), kind: "error" });
  }, [toast]);
  const load = useCallback(() => { void api<MigrationRow[]>("admin/migrations").then((r) => { setRows(r); setError(null); }, (e) => setError(errText(e))); }, []);
  useEffect(() => { if (!open) load(); }, [open, load]);
  // Refreshes while accounts are copying; a failed refresh shows once and pauses until Try again succeeds.
  useEffect(() => {
    if (open || error || !rows?.some((r) => r.active)) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [open, rows, load, error]);

  if (open) return <MigrationDetailView key={open} id={open} onBack={() => setOpen(null)} />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}><h2>{tr("Migration")}</h2><div className="row"><button className="btn" onClick={() => setApps(true)}><KeyRound {...I} />{tr("Sign-in apps")}</button><button className="btn btn-primary" onClick={() => setCreating(true)}><Plus {...I} />{tr("New migration")}</button></div></div>
      <div className="muted">{tr("Copy existing mail into people's mailboxes from another provider over IMAP (Gmail, Microsoft 365, Yahoo, another Bishnoi or any IMAP server). Folders, read and flagged state, and original dates are kept. You can run it again before switching over; it only copies mail that arrived since.")}</div>
      {error && <LoadError error={error} onRetry={load} what="the migrations" />}
      {!rows ? (error ? null : <LoadingMail />) : rows.length === 0 ? (
        <div className="admin-card"><EmptyState text={tr("No migrations yet")} hint={tr("Create a migration for the server you're moving from, add each person's sign-in for that server, then start it. Mail is copied in the background; people can keep working.")} /></div>
      ) : (
        <table className="table">
          <thead><tr><th>{tr("Migration")}</th><th>{tr("Server")}</th><th className="num">{tr("Accounts")}</th><th>{tr("Progress")}</th><th>{tr("Status")}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} style={{ cursor: "pointer" }} onClick={() => setOpen(r.id)}>
              <td><button className="link-btn" onClick={() => setOpen(r.id)}>{r.name}</button><div className="muted" style={{ fontSize: 11.5 }}>{tr("Created {date}", { date: fmtDate(r.createdAt, "dateLong") })}</div></td>
              <td className="muted">{r.provider === "imap" ? `${r.host}:${r.port}` : PROVIDER_LABEL[r.provider]}</td>
              <td className="num">{r.accounts}</td>
              <td><Progress done={r.messagesImported} total={r.messagesTotal} /></td>
              <td className="muted">{r.accounts === 0 ? tr("No accounts") : r.active ? tr("{n} copying", { n: r.active }) : r.failed ? <span className="error">{tr("{n} failed", { n: r.failed })}</span> : r.done === r.accounts ? tr("Finished") : tr("{done} of {total} finished", { done: r.done, total: r.accounts })}</td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {creating && <MigrationModal onClose={() => setCreating(false)} onSaved={(id) => { setCreating(false); if (id) setOpen(id); }} />}
      {apps && <OAuthAppsModal onClose={() => setApps(false)} />}
    </div>
  );
}

// ================================================================ provider sign-in apps
interface OAuthApp { provider: "microsoft" | "google"; configured: boolean; clientId: string; hasSecret: boolean; tenantId: string; serviceAccountEmail: string | null; allowUserImport: boolean; consentReady: boolean; serviceReady: boolean; consentScopes: string; serviceScopes: string }

/** The organization's Microsoft and Google apps, used to sign in to mailboxes there (secrets are never shown again). */
function OAuthAppsModal({ onClose }: { onClose: () => void }) {
  const [d, setD] = useState<{ redirectUri: string; canEdit: boolean; apps: OAuthApp[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof d>>("admin/migrations/oauth-apps").then(setD, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);
  return (
    <Modal title={tr("Sign-in apps")} onClose={onClose}>
      <div className="muted" style={{ fontSize: 12 }}>{tr("Register an app with Microsoft or Google so mail can be read with a sign-in instead of passwords. Use this redirect address:")}</div>
      {d && <code style={{ fontSize: 12, wordBreak: "break-all", userSelect: "all" }}>{d.redirectUri}</code>}
      {error && <div className="error" role="alert">{error}</div>}
      {!d ? (!error && <LoadingMail compact />) : d.apps.map((a) => <OAuthAppCard key={a.provider} app={a} canEdit={d.canEdit} onSaved={load} />)}
      {d && !d.canEdit && <div className="muted" style={{ fontSize: 11.5 }}>{tr("Only administrators can change sign-in apps.")}</div>}
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>{tr("Close")}</button></div>
    </Modal>
  );
}

function OAuthAppCard({ app, canEdit, onSaved }: { app: OAuthApp; canEdit: boolean; onSaved: () => void }) {
  const toast = useToast();
  const [f, setF] = useState({ clientId: app.clientId, clientSecret: "", tenantId: app.tenantId, allowUserImport: app.allowUserImport, serviceAccountJson: undefined as string | null | undefined });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const ms = app.provider === "microsoft";
  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null);
    const body: Record<string, unknown> = { clientId: f.clientId.trim(), allowUserImport: f.allowUserImport, ...(ms ? { tenantId: f.tenantId.trim() } : {}) };
    if (f.clientSecret) body.clientSecret = f.clientSecret;
    if (f.serviceAccountJson !== undefined) body.serviceAccountJson = f.serviceAccountJson;
    try { await api(`admin/migrations/oauth-apps/${app.provider}`, { method: "PUT", body }); toast({ text: tr("Saved") }); setF((x) => ({ ...x, clientSecret: "", serviceAccountJson: undefined })); onSaved(); }
    catch (err) { setError(errText(err)); } finally { setBusy(false); }
  };
  const id = `oauth-${app.provider}`;
  return (
    <form className="admin-card" style={{ display: "grid", gap: 8 }} onSubmit={save} aria-labelledby={`${id}-h`}>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <strong id={`${id}-h`}>{ms ? "Microsoft 365 / Outlook.com" : "Google Workspace / Gmail"}</strong>
        <span className={`att-status ${app.consentReady || app.serviceReady ? "accepted" : ""}`}>{app.consentReady || app.serviceReady ? tr("Set up") : tr("Not set up")}</span>
      </div>
      <label className="muted">{tr("Client ID")}<input className="input" value={f.clientId} disabled={!canEdit} onChange={(e) => setF({ ...f, clientId: e.target.value })} autoComplete="off" /></label>
      <label className="muted">{tr("Client secret")}<input className="input" type="password" value={f.clientSecret} disabled={!canEdit} onChange={(e) => setF({ ...f, clientSecret: e.target.value })} autoComplete="new-password" placeholder={app.hasSecret ? tr("Saved. Enter a new one to replace it.") : ""} /></label>
      {ms && <label className="muted">{tr("Tenant ID")}<input className="input" value={f.tenantId} disabled={!canEdit} onChange={(e) => setF({ ...f, tenantId: e.target.value })} placeholder="common" autoComplete="off" />
        <span style={{ fontSize: 11 }}>{tr("Leave empty (common) for sign-ins from any organization or Outlook.com. Application access needs your Microsoft 365 tenant ID.")}</span></label>}
      {!ms && (
        <div style={{ display: "grid", gap: 4 }}>
          <span className="muted">{tr("Service account (domain-wide delegation)")}</span>
          <div className="row" style={{ flexWrap: "wrap" }}>
            <span className="muted" style={{ fontSize: 12 }}>{f.serviceAccountJson === null ? tr("Will be removed") : f.serviceAccountJson ? tr("New key ready to save") : app.serviceAccountEmail ?? tr("None")}</span>
            <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={(e) => { const file = e.target.files?.[0]; if (file) void file.text().then((text) => setF((x) => ({ ...x, serviceAccountJson: text }))); e.target.value = ""; }} />
            {canEdit && <button type="button" className="btn" onClick={() => fileRef.current?.click()}><Upload {...I} />{tr("Upload key file")}</button>}
            {canEdit && app.serviceAccountEmail && f.serviceAccountJson !== null && <button type="button" className="btn" onClick={() => setF({ ...f, serviceAccountJson: null })}>{tr("Remove key")}</button>}
          </div>
        </div>
      )}
      <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.allowUserImport} disabled={!canEdit} onChange={(e) => setF({ ...f, allowUserImport: e.target.checked })} />{tr("Let people import their own mailbox with this sign-in (Settings → External accounts)")}</label>
      <div className="muted" style={{ fontSize: 11 }}>{tr("Permissions to grant:")} <code>{app.consentScopes}</code>{" · "}{tr("application access:")} <code>{app.serviceScopes}</code></div>
      {error && <div className="error" role="alert">{error}</div>}
      {canEdit && (
        <div className="row" style={{ justifyContent: "flex-end" }}>
          {app.configured && <button type="button" className="btn btn-danger" disabled={busy} onClick={async () => { if (await askConfirm(tr("Remove this sign-in app? Migrations and imports that use it stop until it is set up again."), { ok: "Remove", danger: true })) { try { await api(`admin/migrations/oauth-apps/${app.provider}`, { method: "DELETE" }); onSaved(); } catch (err) { setError(errText(err)); } } }}><Trash2 {...I} />{tr("Remove")}</button>}
          <button className="btn btn-primary" disabled={busy}>{tr("Save")}</button>
        </div>
      )}
    </form>
  );
}

const PRESETS: [string, string, number, boolean][] = [["Gmail / Google Workspace", "imap.gmail.com", 993, true], ["Microsoft 365 / Outlook.com", "outlook.office365.com", 993, true], ["Yahoo Mail", "imap.mail.yahoo.com", 993, true], ["Zoho Mail", "imap.zoho.com", 993, true]];

function MigrationModal({ existing, onClose, onSaved }: { existing?: MigrationDetail; onClose: () => void; onSaved: (id?: string) => void }) {
  const [f, setF] = useState({ name: existing?.name ?? "", provider: existing?.provider ?? "imap" as Provider, authMode: (existing?.authMode === "service" ? "service" : "consent") as "consent" | "service",
    host: existing?.host ?? "", port: existing?.port ?? 993, secure: existing?.secure ?? true, includeDrafts: existing?.options.includeDrafts ?? false,
    skipSpamTrash: existing?.options.skipSpamTrash ?? true, since: existing?.options.since ?? "", exclude: existing?.options.excludeFolders.join(", ") ?? "" });
  const imap = f.provider === "imap";
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [start] = useState(() => snapshot(f));
  useAdminDirty(snapshot(f) !== start && !busy);
  return (
    <Modal title={existing ? tr("Migration settings") : tr("New migration")} onClose={onClose} dirty={snapshot(f) !== start && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setError(null); setBusy(true);
        const options = { skipSpamTrash: f.skipSpamTrash, since: f.since || null, excludeFolders: f.exclude.split(",").map((s) => s.trim()).filter(Boolean), includeDrafts: f.includeDrafts };
        const body = imap ? { name: f.name, ...(existing ? {} : { provider: "imap" }), host: f.host.trim(), port: Number(f.port), secure: f.secure, options }
          : { name: f.name, ...(existing ? {} : { provider: f.provider }), authMode: f.authMode, options };
        try {
          if (existing) { await api(`admin/migrations/${existing.id}`, { method: "PATCH", body }); onSaved(); }
          else onSaved((await api<{ id: string }>("admin/migrations", { body })).id);
        } catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">{tr("Name")}<input className="input" required autoFocus value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={tr("Move from Gmail")} /></label>
        {!existing && (
          <div role="radiogroup" aria-label={tr("Move from")} className="seg" style={{ justifySelf: "start" }}>
            {(["imap", "microsoft", "google"] as Provider[]).map((p) => <button type="button" key={p} role="radio" aria-checked={f.provider === p} className={f.provider === p ? "on" : ""} onClick={() => setF({ ...f, provider: p, includeDrafts: p !== "imap", name: f.name })}>{p === "imap" ? tr("Any IMAP server") : PROVIDER_LABEL[p]}</button>)}
          </div>
        )}
        {!imap && (
          <>
            <label className="muted">{tr("How accounts sign in")}<select className="input" value={f.authMode} onChange={(e) => setF({ ...f, authMode: e.target.value as "consent" | "service" })}>
              <option value="consent">{tr("Each account signs in once (no passwords)")}</option>
              <option value="service">{f.provider === "google" ? tr("Service account with domain-wide delegation (all mailboxes)") : tr("Application access for the whole tenant (all mailboxes)")}</option>
            </select></label>
            <div className="muted" style={{ fontSize: 11.5 }}>{tr("Uses the organization's sign-in app for {provider} (Sign-in apps). Mail is read over IMAP; tokens are renewed during long migrations.", { provider: PROVIDER_LABEL[f.provider] })}</div>
          </>
        )}
        {imap && !existing && <div className="row" style={{ flexWrap: "wrap", gap: 6 }}><span className="muted">{tr("Common servers:")}</span>{PRESETS.map(([l, host, port, secure]) => <button type="button" key={l} className="btn" onClick={() => setF({ ...f, host, port, secure, name: f.name || tr("Move from {name}", { name: l.split(" /")[0]! }) })}>{l}</button>)}</div>}
        {imap && <div className="row" style={{ alignItems: "end" }}>
          <label className="muted" style={{ flex: 1 }}>{tr("IMAP server")}<input className="input" required value={f.host} onChange={(e) => setF({ ...f, host: e.target.value })} placeholder="imap.example.com" /></label>
          <label className="muted" style={{ width: 90 }}>{tr("Port")}<input className="input" type="number" min={1} max={65535} required value={f.port} onChange={(e) => setF({ ...f, port: Number(e.target.value) })} /></label>
        </div>}
        {imap && <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.secure} onChange={(e) => setF({ ...f, secure: e.target.checked, port: e.target.checked && f.port === 143 ? 993 : !e.target.checked && f.port === 993 ? 143 : f.port })} />{tr("Use SSL/TLS (port 993). Turn off for STARTTLS on port 143.")}</label>}
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.includeDrafts} onChange={(e) => setF({ ...f, includeDrafts: e.target.checked })} />{tr("Copy drafts")}</label>
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.skipSpamTrash} onChange={(e) => setF({ ...f, skipSpamTrash: e.target.checked })} />{tr("Skip Spam and Trash")}</label>
        <label className="muted">{tr("Only copy mail since (optional)")}<input className="input" type="date" value={f.since} onChange={(e) => setF({ ...f, since: e.target.value })} style={{ maxWidth: 200 }} /></label>
        <label className="muted">{tr("Folders to leave out (optional, comma-separated)")}<input className="input" value={f.exclude} onChange={(e) => setF({ ...f, exclude: e.target.value })} placeholder={tr("Notes, Old/Receipts")} /></label>
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("Drafts and views that repeat other folders (such as Gmail's All Mail, Starred and Important) are never copied. Gmail and Microsoft accounts with two-step verification need an app password.")}</div>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={busy}>{existing ? tr("Save") : tr("Create migration")}</button></div>
      </form>
    </Modal>
  );
}

function MigrationDetailView({ id, onBack }: { id: string; onBack: () => void }) {
  const toast = useToast();
  const menu = useMenu();
  const people = usePeople();
  const [d, setD] = useState<MigrationDetail | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [test, setTest] = useState<{ title: string; r: TestResult | null } | null>(null);
  const [detail, setDetail] = useState<Account | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<MigrationDetail>(`admin/migrations/${id}`).then(setD, (e) => setLoadErr(errText(e))); }, [id]);
  useEffect(load, [load]);
  const active = d?.accounts.some((a) => a.status === "queued" || a.status === "running");
  useEffect(() => { if (!active) return; const t = setInterval(load, 3000); return () => clearInterval(t); }, [active, load]);
  const run = async (fn: () => Promise<unknown>, ok: string | ((r: unknown) => string)) => { try { const r = await fn(); toast({ text: typeof ok === "string" ? ok : ok(r) }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  const runTest = async (title: string, body: unknown) => {
    setTest({ title, r: null });
    try { setTest({ title, r: await api<TestResult>(`admin/migrations/${id}/test`, { body }) }); } catch (e) { setTest(null); toast({ text: errText(e), kind: "error" }); }
  };
  if (loadErr && (!d)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!d) return <LoadingMail />;
  const totals = d.accounts.reduce((t, a) => ({ done: t.done + a.messagesImported, total: t.total + a.messagesTotal }), { done: 0, total: 0 });
  const startable = d.accounts.filter((a) => !["queued", "running"].includes(a.status));
  const consent = d.provider !== "imap" && d.authMode === "consent";
  const signIn = async (a: Account) => {
    try { window.location.assign((await api<{ url: string }>(`admin/migrations/${id}/accounts/${a.id}/authorize`, { method: "POST" })).url); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const summary = [
    d.provider === "imap" ? `${d.host}:${d.port}` : PROVIDER_LABEL[d.provider], d.provider === "imap" ? (d.secure ? "SSL/TLS" : "STARTTLS") : d.authMode === "service" ? tr("application access") : tr("each account signs in"),
    d.options.skipSpamTrash ? tr("Spam and Trash skipped") : "",
    d.options.since ? tr("mail since {date}", { date: d.options.since }) : "",
    d.options.excludeFolders.length ? tr("leaving out {folders}", { folders: d.options.excludeFolders.join(", ") }) : "",
  ].filter(Boolean).join(" · ");

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <div className="row"><button className="btn" onClick={onBack}><ArrowLeft {...I} />{tr("All migrations")}</button><h2 style={{ margin: 0 }}>{d.name}</h2></div>
        <div className="row">
          <button className="btn" onClick={() => setEditing(true)}>{tr("Settings")}</button>
          <button className="btn btn-danger" onClick={async () => { if (await askConfirm(tr("Delete \"{name}\"? Copying stops and saved passwords are deleted. Mail already copied stays in people's mailboxes.", { name: d.name }), { ok: "Delete", danger: true })) void api(`admin/migrations/${id}`, { method: "DELETE" }).then(onBack, (e) => toast({ text: errText(e), kind: "error" })); }}><Trash2 {...I} />{tr("Delete")}</button>
        </div>
      </div>
      <div className="muted">{summary}</div>

      <div className="tiles">
        <div className="stat-tile"><span className="muted">{tr("Accounts")}</span><span className="v">{d.accounts.length}</span></div>
        <div className="stat-tile"><span className="muted">{tr("Messages copied")}</span><span className="v">{fmt(totals.done)}</span><span className="muted" style={{ fontSize: 11 }}>{totals.total ? tr("of {n} found", { n: fmt(totals.total) }) : tr("Start to count")}</span></div>
        <div className="stat-tile"><span className="muted">{tr("Data copied")}</span><span className="v">{formatSize(d.accounts.reduce((t, a) => t + a.bytesImported, 0))}</span></div>
      </div>

      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h3>{tr("Accounts")}</h3>
        <div className="row">
          {active && <button className="btn" onClick={() => void run(() => api(`admin/migrations/${id}/stop`, { body: {} }), (r) => tr("Stopped {n}", { n: (r as { stopped: number }).stopped }))}><Square {...I} />{tr("Stop all")}</button>}
          {startable.length > 0 && <button className="btn" onClick={() => void run(() => api(`admin/migrations/${id}/start`, { body: {} }), (r) => { const { started: n, needSignIn } = r as { started: number; needSignIn?: number }; return tr(n === 1 ? "Started {n} account" : "Started {n} accounts", { n }) + (needSignIn ? ` · ${tr("{n} still need to sign in", { n: needSignIn })}` : ""); })}><Play {...I} />{startable.every((a) => a.status === "pending") ? tr("Start all") : tr("Start or sync all")}</button>}
          <button className="btn btn-primary" onClick={() => setAdding(true)}><Plus {...I} />{tr("Add accounts")}</button>
        </div>
      </div>
      {d.accounts.length === 0 ? <div className="muted">{tr("Add the people to migrate and their sign-in for {host}.", { host: d.host })}</div> : (
        <table className="table">
          <thead><tr><th>{tr("Person")}</th><th>{tr("Source account")}</th><th>{tr("Status")}</th><th>{tr("Progress")}</th><th /></tr></thead>
          <tbody>{d.accounts.map((a) => (
            <tr key={a.id}>
              <td><div>{a.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{a.address}</div></td>
              <td className="muted" style={{ wordBreak: "break-all" }}>{a.username}</td>
              <td><span className={`att-status ${STATUS[a.status][1]}`}>{tr(STATUS[a.status][0])}</span>
                {consent && !a.signedIn && <div><button className="link-btn" style={{ fontSize: 11.5 }} onClick={() => void signIn(a)}><LogIn size={12} /> {tr("Needs sign-in")}</button></div>}
                {a.lastError && <div className={a.status === "failed" ? "error" : "muted"} style={{ fontSize: 11.5, maxWidth: 260 }}>{a.lastError}</div>}
                {a.status === "done" && a.finishedAt && <div className="muted" style={{ fontSize: 11 }}>{when(a.finishedAt)}</div>}</td>
              <td><Progress done={a.messagesImported} total={a.messagesTotal} />{a.messagesSkipped > 0 && <div className="muted" style={{ fontSize: 11 }}>{tr("{n} skipped", { n: fmt(a.messagesSkipped) })}</div>}</td>
              <td style={{ width: 1 }}><button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                ...(["queued", "running"].includes(a.status)
                  ? [{ label: tr("Stop"), onClick: () => void run(() => api(`admin/migrations/${id}/stop`, { body: { accountIds: [a.id] } }), tr("Stopping")) }]
                  : [{ label: a.status === "pending" ? tr("Start") : a.status === "done" ? tr("Sync again (new mail only)") : tr("Resume"), onClick: () => void run(() => api(`admin/migrations/${id}/start`, { body: { accountIds: [a.id] } }), tr("Started")) }]),
                ...(consent && !["queued", "running"].includes(a.status) ? [{ label: a.signedIn ? tr("Sign in again…") : tr("Sign in…"), onClick: () => void signIn(a) }] : []),
                ...(!consent || a.signedIn ? [{ label: tr("Test connection"), onClick: () => void runTest(a.username, { accountId: a.id }) }] : []),
                ...(a.folders.length ? [{ label: tr("Folder details…"), onClick: () => setDetail(a) }] : []),
                ...(["queued", "running"].includes(a.status) || d.provider !== "imap" ? [] : [{ label: tr("Change password…"), onClick: async () => { const pw = await askPassword(tr("Password for {user} on the old mail server (or an app password)", { user: a.username }), { title: tr("Change password"), ok: tr("Save"), autoComplete: "off" }); if (pw) void run(() => api(`admin/migrations/${id}/accounts/${a.id}`, { method: "PATCH", body: { password: pw } }), tr("Password updated")); } }]),
                { divider: true, label: "" },
                { label: tr("Remove from migration"), danger: true, onClick: async () => { if (await askConfirm(tr("Remove {user}? Mail already copied is kept.", { user: a.username }), { ok: "Remove", danger: true })) void run(() => api(`admin/migrations/${id}/accounts/${a.id}`, { method: "DELETE" }), tr("Account removed")); } },
              ])}>{tr("Manage")}</button></td>
            </tr>
          ))}</tbody>
        </table>
      )}

      {adding && <AddAccountsModal migrationId={id} people={people} passwordless={d.provider !== "imap"} onTest={(u, p) => void runTest(u, { username: u, password: p })} onClose={() => setAdding(false)} onAdded={(n, dup) => {
        setAdding(false);
        toast({ text: dup ? tr(n === 1 ? "Added {n} account ({dup} already listed)" : "Added {n} accounts ({dup} already listed)", { n, dup }) : tr(n === 1 ? "Added {n} account" : "Added {n} accounts", { n }) });
        load();
      }} />}
      {editing && <MigrationModal existing={d} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); load(); }} />}
      {test && (
        <Modal title={`${tr("Test connection")} · ${test.title}`} onClose={() => setTest(null)}>
          {!test.r ? <div className="muted">{tr("Signing in to {host}…", { host: d.host })}</div> : !test.r.ok ? <div className="error">{translateServerMessage(test.r.error ?? "")}</div> : (
            <>
              <div>{tr("Signed in. These folders would be copied:")}</div>
              <div className="picker-list">{test.r.folders.map((f) => <div key={f.path} className="picker-row" style={f.copy ? undefined : { opacity: 0.55 }}><span>{f.path}<span className="muted" style={{ fontSize: 11.5 }}> · {f.copy ? tr("into {folder}", { folder: f.note }) : f.note}</span></span></div>)}</div>
            </>
          )}
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={() => setTest(null)}>{tr("Close")}</button></div>
        </Modal>
      )}
      {detail && (
        <Modal title={`${tr("Folders")} · ${detail.username}`} onClose={() => setDetail(null)}>
          <table className="table" style={{ fontSize: 12 }}><thead><tr><th>{tr("Source folder")}</th><th className="num">{tr("Copied")}</th><th className="num">{tr("Skipped")}</th><th className="num">{tr("Found")}</th></tr></thead>
            <tbody>{detail.folders.map((f) => <tr key={f.path}><td style={{ wordBreak: "break-all" }}>{f.path}</td><td className="num">{fmt(f.imported)}</td><td className="num">{fmt(f.skipped)}</td><td className="num">{fmt(f.total)}</td></tr>)}</tbody></table>
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("Skipped messages were already in the mailbox, larger than 50 MB, or could not be read.")}</div>
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={() => setDetail(null)}>{tr("Close")}</button></div>
        </Modal>
      )}
      {menu.node}
    </div>
  );
}

/** passwordless: a provider migration (accounts sign in with the provider; no password is entered here). */
function AddAccountsModal({ migrationId, people, passwordless, onTest, onClose, onAdded }: { migrationId: string; people: ReturnType<typeof usePeople>; passwordless?: boolean; onTest: (u: string, p: string) => void; onClose: () => void; onAdded: (n: number, dup: number) => void }) {
  const [mode, setMode] = useState<"one" | "csv">("one");
  const [one, setOne] = useState({ mailboxId: "", username: "", password: "" });
  const [csv, setCsv] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const byEmail = useMemo(() => new Map(people.flatMap((p) => [[p.email.toLowerCase(), p.mailboxId!], ...p.aliases.map((a) => [a.toLowerCase(), p.mailboxId!] as [string, string])])), [people]);
  const parsed = useMemo(() => {
    const rows: { mailboxId: string; username: string; password: string }[] = [];
    const problems: string[] = [];
    csv.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim() || /^\s*(destination|email|relaymail|bishnoi)/i.test(line)) return;
      const [dest, username, ...pw] = line.split(",");
      const mailboxId = byEmail.get((dest ?? "").trim().toLowerCase());
      if (!mailboxId) problems.push(tr("Line {line}: no one here uses {email}", { line: i + 1, email: (dest ?? "").trim() || tr("(blank)") }));
      else if (passwordless && !username?.trim()) problems.push(tr("Line {line}: needs the address at the provider", { line: i + 1 }));
      else if (passwordless) rows.push({ mailboxId, username: username!.trim(), password: "" });
      else if (!username?.trim() || !pw.join(",")) problems.push(tr("Line {line}: needs a source username and password", { line: i + 1 }));
      else rows.push({ mailboxId, username: username.trim(), password: pw.join(",").trim() });
    });
    return { rows, problems };
  }, [csv, byEmail, passwordless]);

  const submit = async (accounts: typeof parsed.rows) => {
    setError(null); setBusy(true);
    try { const r = await api<{ added: number; duplicates: number }>(`admin/migrations/${migrationId}/accounts`, { body: { accounts: passwordless ? accounts.map(({ password: _p, ...a }) => a) : accounts } }); onAdded(r.added, r.duplicates); }
    catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const count = parsed.rows.length;
  const dirty = Boolean(one.mailboxId || one.username || one.password || csv.trim()) && !busy;
  useAdminDirty(dirty);
  return (
    <Modal title={tr("Add accounts")} onClose={onClose} dirty={dirty}>
      <div className="seg" style={{ justifySelf: "start" }}><button className={mode === "one" ? "on" : ""} onClick={() => setMode("one")}>{tr("One person")}</button><button className={mode === "csv" ? "on" : ""} onClick={() => setMode("csv")}>{tr("Many (CSV)")}</button></div>
      {mode === "one" ? (
        <form style={{ display: "grid", gap: 10 }} onSubmit={(e) => { e.preventDefault(); void submit([one]); }}>
          <label className="muted">{tr("Copy into the mailbox of")}<select className="input" required value={one.mailboxId} onChange={(e) => {
            const p = people.find((x) => x.mailboxId === e.target.value);
            setOne({ ...one, mailboxId: e.target.value, username: one.username || (p?.email ?? "") });
          }}><option value="">{tr("Choose a person")}</option>{people.map((p) => <option key={p.mailboxId} value={p.mailboxId!}>{p.displayName} · {p.email}</option>)}</select></label>
          <label className="muted">{tr("Username on the old server (usually their old email address)")}<input className="input" required value={one.username} onChange={(e) => setOne({ ...one, username: e.target.value })} autoComplete="off" /></label>
          {!passwordless && <label className="muted">{tr("Password or app password")}<input className="input" type="password" required value={one.password} onChange={(e) => setOne({ ...one, password: e.target.value })} autoComplete="new-password" /></label>}
          <div className="muted" style={{ fontSize: 11.5 }}>{passwordless ? tr("No password is needed: the account signs in with the provider, or the organization's app reads it.") : tr("Passwords are stored encrypted, are never shown again, and are deleted with the migration.")}</div>
          {error && <div className="error">{error}</div>}
          <div className="row" style={{ justifyContent: "flex-end" }}>
            {!passwordless && <button type="button" className="btn" disabled={!one.username || !one.password} onClick={() => onTest(one.username, one.password)}><Plug {...I} />{tr("Test")}</button>}
            <button className="btn btn-primary" disabled={busy}><Plus {...I} />{tr("Add")}</button>
          </div>
        </form>
      ) : (
        <div style={{ display: "grid", gap: 10 }}>
          <div className="muted">{tr("One account per line:")} <code>{passwordless ? tr("email here, address at the provider") : tr("email here, username on old server, password")}</code></div>
          <textarea className="input" rows={8} value={csv} onChange={(e) => setCsv(e.target.value)} placeholder={"ann@yourcompany.com, ann@oldmail.com, app-password\nben@yourcompany.com, ben@oldmail.com, app-password"} style={{ fontFamily: "monospace", fontSize: 12 }} />
          <div className="row"><input ref={fileRef} type="file" accept=".csv,.xlsx,.txt,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void readSpreadsheet(f).then(setCsv, (err: Error) => void showAlert(err.message, { title: tr("Couldn't read the file") })); e.target.value = ""; }} />
            <button className="btn" onClick={() => fileRef.current?.click()}><Upload {...I} />{tr("Load a CSV or Excel file")}</button>
            <span className="muted">{tr("{n} ready", { n: count })}</span></div>
          {parsed.problems.length > 0 && <div className="error" style={{ fontSize: 11.5 }}>{parsed.problems.slice(0, 6).map((p) => <div key={p}>{p}</div>)}{parsed.problems.length > 6 && <div>{tr("…and {n} more", { n: parsed.problems.length - 6 })}</div>}</div>}
          {error && <div className="error">{error}</div>}
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={busy || !count || parsed.problems.length > 0} onClick={() => void submit(parsed.rows)}><Plus {...I} />{!count ? tr("Add accounts") : tr(count === 1 ? "Add {n} account" : "Add {n} accounts", { n: count })}</button></div>
        </div>
      )}
    </Modal>
  );
}

// ================================================================ eDiscovery
interface Case { id: string; name: string; description: string; status: "open" | "closed"; createdAt: string; updatedAt: string; closedAt: string | null; createdByName: string | null; searches: number }
interface SavedSearch { id: string; name: string; query: string; allMailboxes: boolean; mailboxIds: string[]; includeSpamTrash: boolean; lastRunAt: string | null; lastCount: number | null }
interface ExportRow { id: string; searchId: string | null; criteria: { name?: string; query?: string }; status: "pending" | "running" | "done" | "failed"; messageCount: number; sizeBytes: number; error: string | null; createdAt: string; finishedAt: string | null; createdByName: string | null }
interface Hit { id: string; mailboxId: string; address: string; owner: string; folder: string; folderKind: string; subject: string; fromAddress: string | null; fromName: string | null; toList: { name?: string; address: string }[]; snippet: string; receivedAt: string; sizeBytes: number; hasAttachments: boolean; reviewTag?: string | null }
interface Viewed extends Hit { textBody: string | null; htmlBody: string | null; ccList: { address: string }[]; bccList: { address: string }[]; sentAt: string | null; hasSource: boolean; attachments: { id: string; filename: string; contentType: string; sizeBytes: number; contentId: string | null; isInline: boolean }[] }

export function EdiscoverySection() {
  const toast = useToast();
  const [cases, setCases] = useState<Case[] | null>(null);
  const [denied, setDenied] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => { void api<Case[]>("admin/ediscovery/cases").then(setCases, (e) => { if (e instanceof ApiError && e.status === 403) setDenied(true); else toast({ text: errText(e), kind: "error" }); }); }, [toast]);
  useEffect(() => { if (!open) load(); }, [open, load]);

  if (denied) return <div className="admin-page"><h2>{tr("eDiscovery")}</h2><div className="admin-card"><strong>{tr("Super admin access needed")}</strong><div className="muted">{tr("eDiscovery lets you search and export anyone's mail, so only super admins can use it.")}</div></div></div>;
  if (open) return <CaseView id={open} onBack={() => setOpen(null)} />;
  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between" }}><h2>{tr("eDiscovery")}</h2><button className="btn btn-primary" onClick={() => setCreating(true)}><Plus {...I} />{tr("New case")}</button></div>
      <div className="muted">{tr("Search everyone's mail for legal, HR or compliance requests, review what you find, and export it. Each case keeps its searches and exports together, and every message you open or download is recorded in the audit log.")}</div>
      {!cases ? <LoadingMail /> : cases.length === 0 ? (
        <div className="admin-card"><EmptyState text={tr("No cases yet")} hint={tr("Create a case for each matter, then add searches to it.")} /></div>
      ) : (
        <table className="table">
          <thead><tr><th>{tr("Case")}</th><th className="num">{tr("Searches")}</th><th>{tr("Created")}</th><th>{tr("Status")}</th></tr></thead>
          <tbody>{cases.map((c) => (
            <tr key={c.id} style={{ cursor: "pointer", ...(c.status === "closed" ? { opacity: 0.65 } : {}) }} onClick={() => setOpen(c.id)}>
              <td><button className="link-btn" onClick={() => setOpen(c.id)}>{c.name}</button>{c.description && <div className="muted" style={{ fontSize: 11.5 }}>{c.description.slice(0, 140)}</div>}</td>
              <td className="num">{c.searches}</td>
              <td className="muted">{fmtDate(c.createdAt, "dateLong")}{c.createdByName ? ` · ${c.createdByName}` : ""}</td>
              <td><span className={`att-status ${c.status === "open" ? "accepted" : ""}`}>{c.status === "open" ? tr("Open") : tr("Closed")}</span></td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <PreservedMail />
      {creating && <CaseModal onClose={() => setCreating(false)} onSaved={(id) => { setCreating(false); if (id) setOpen(id); }} />}
    </div>
  );
}

/** Copies of permanently deleted mail (Retention → Keep copies of deleted mail). */
function PreservedMail() {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<{ id: string; mailbox: string; subject: string; from: string | null; receivedAt: string; deletedAt: string; expiresAt: string; sizeBytes: number }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true; // an answer for an older search is dropped
    const t = setTimeout(() => void api<NonNullable<typeof rows>>(`admin/ediscovery/preserved${q ? `?q=${encodeURIComponent(q)}` : ""}`).then((r) => { if (live) { setRows(r); setError(null); } }, (e) => { if (live) setError(errText(e)); }), 250);
    return () => { live = false; clearTimeout(t); };
  }, [q, attempt]);
  return (
    <div className="admin-card" style={{ marginTop: 16 }}>
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h3 style={{ margin: 0 }}>{tr("Preserved mail")}</h3>
        <input className="input" style={{ maxWidth: 280 }} placeholder={tr("Subject, sender or mailbox")} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="muted" style={{ fontSize: 11.5 }}>{tr("Copies of mail people deleted for good, kept while Retention → \"Keep copies of deleted mail\" is on. Every download is recorded in the audit log.")}</div>
      {error ? <LoadError error={error} onRetry={() => { setError(null); setAttempt((n) => n + 1); }} what="the preserved mail" /> : !rows ? <LoadingMail /> : rows.length === 0 ? <div className="muted">{q ? tr("Nothing preserved matches.") : tr("Nothing preserved yet.")}</div> : (
        <table className="table" style={{ fontSize: 12 }}>
          <thead><tr><th>{tr("Mailbox")}</th><th>{tr("Message")}</th><th>{tr("Received")}</th><th>{tr("Deleted")}</th><th>{tr("Kept until")}</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}>
              <td>{r.mailbox}</td><td><div>{r.subject || tr("(no subject)")}</div><div className="muted">{r.from}</div></td>
              <td className="muted">{fmtDate(r.receivedAt, "dateLong")}</td><td className="muted">{fmtDate(r.deletedAt, "dateLong")}</td><td className="muted">{fmtDate(r.expiresAt, "dateLong")}</td>
              <td><a className="btn btn-ghost" href={`/api/admin/ediscovery/preserved/${r.id}/eml`}>{tr("Download .eml")}</a></td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  );
}

function CaseModal({ existing, onClose, onSaved }: { existing?: Case; onClose: () => void; onSaved: (id?: string) => void }) {
  const [f, setF] = useState({ name: existing?.name ?? "", description: existing?.description ?? "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [start] = useState(() => snapshot(f));
  useAdminDirty(snapshot(f) !== start && !busy);
  return (
    <Modal title={existing ? tr("Edit case") : tr("New case")} onClose={onClose} dirty={snapshot(f) !== start && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); if (busy) return; setError(null); setBusy(true);
        try {
          if (existing) { await api(`admin/ediscovery/cases/${existing.id}`, { method: "PATCH", body: f }); onSaved(); }
          else onSaved((await api<{ id: string }>("admin/ediscovery/cases", { body: f })).id);
        } catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">{tr("Case name")}<input className="input" required autoFocus maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={tr("Vendor contract dispute")} /></label>
        <label className="muted">{tr("Description (optional)")}<textarea className="input" rows={3} maxLength={2000} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder={tr("Matter number, requester, scope")} /></label>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={busy}>{existing ? tr("Save") : tr("Create case")}</button></div>
      </form>
    </Modal>
  );
}

function CaseView({ id, onBack }: { id: string; onBack: () => void }) {
  const toast = useToast();
  const menu = useMenu();
  const people = usePeople();
  const [d, setD] = useState<{ case: Case; searches: SavedSearch[]; exports: ExportRow[] } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [editingSearch, setEditingSearch] = useState<SavedSearch | "new" | null>(null);
  const [editingCase, setEditingCase] = useState(false);
  const [holding, setHolding] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof d>>(`admin/ediscovery/cases/${id}`).then(setD, (e) => setLoadErr(errText(e))); }, [id]);
  useEffect(load, [load]);
  const pending = d?.exports.some((e) => e.status === "pending" || e.status === "running");
  useEffect(() => { if (!pending) return; const t = setInterval(load, 3000); return () => clearInterval(t); }, [pending, load]);
  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast({ text: ok }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } };
  if (loadErr && (!d)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!d) return <LoadingMail />;
  const c = d.case, isOpen = c.status === "open";
  const search = d.searches.find((s) => s.id === selected) ?? null;
  const nameOf = (mid: string) => people.find((p) => p.mailboxId === mid)?.displayName ?? tr("1 person");
  const base = `/api/admin/ediscovery/cases/${id}`;

  return (
    <div className="admin-page">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <div className="row"><button className="btn" onClick={onBack}><ArrowLeft {...I} />{tr("All cases")}</button><h2 style={{ margin: 0 }}>{c.name}</h2><span className={`att-status ${isOpen ? "accepted" : ""}`}>{isOpen ? tr("Open") : tr("Closed")}</span></div>
        <div className="row">
          {isOpen && <button className="btn" onClick={() => setHolding(true)}><Gavel {...I} />{tr("Place people on hold")}</button>}
          <button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
            { label: tr("Edit name and description…"), onClick: () => setEditingCase(true) },
            isOpen ? { label: tr("Close case"), onClick: async () => { if (await askConfirm(tr("Close this case? Searches, viewing and downloads are turned off until it is reopened. Legal holds stay in place; release them under Retention."), { ok: "Close case" })) void run(() => api(`admin/ediscovery/cases/${id}`, { method: "PATCH", body: { status: "closed" } }), tr("Case closed")); } }
              : { label: tr("Reopen case"), onClick: () => void run(() => api(`admin/ediscovery/cases/${id}`, { method: "PATCH", body: { status: "open" } }), tr("Case reopened")) },
            ...(!isOpen ? [{ divider: true, label: "" }, { label: tr("Delete case"), danger: true, onClick: async () => { if (await askConfirm(tr("Delete \"{name}\" with its searches and exports? The audit log keeps its history. Mail itself is not affected.", { name: c.name }), { ok: "Delete case", danger: true })) void api(`admin/ediscovery/cases/${id}`, { method: "DELETE" }).then(onBack, (e) => toast({ text: errText(e), kind: "error" })); } }] : []),
          ])}>{tr("Case")}</button>
        </div>
      </div>
      {c.description && <div className="muted" style={{ whiteSpace: "pre-wrap" }}>{c.description}</div>}
      {!isOpen && <div className="banner">{c.closedAt ? tr("This case is closed since {date}. Reopen it to search, view or export mail.", { date: fmtDate(c.closedAt, "dateLong") }) : tr("This case is closed. Reopen it to search, view or export mail.")}</div>}

      <div className="row" style={{ justifyContent: "space-between" }}><h3>{tr("Searches")}</h3>{isOpen && <button className="btn btn-primary" onClick={() => setEditingSearch("new")}><Plus {...I} />{tr("New search")}</button>}</div>
      {d.searches.length === 0 ? <EmptyState compact text={tr("No searches yet.")} /> : (
        <table className="table">
          <thead><tr><th>{tr("Search")}</th><th>{tr("Mailboxes")}</th><th className="num">{tr("Matches")}</th><th /></tr></thead>
          <tbody>{d.searches.map((s) => (
            <tr key={s.id} style={selected === s.id ? { background: "var(--accent-soft)" } : undefined}>
              <td><div>{s.name}</div><code style={{ fontSize: 11 }}>{s.query || tr("(all mail)")}</code>{!s.includeSpamTrash && <span className="muted" style={{ fontSize: 11 }}> · {tr("excludes Spam and Trash")}</span>}</td>
              <td className="muted">{s.allMailboxes ? tr("Everyone") : s.mailboxIds.length === 1 ? nameOf(s.mailboxIds[0]!) : tr("{n} people", { n: s.mailboxIds.length })}</td>
              <td className="num">{s.lastCount === null ? "—" : fmt(s.lastCount)}{s.lastRunAt && <div className="muted" style={{ fontSize: 10.5 }}>{when(s.lastRunAt)}</div>}</td>
              <td style={{ whiteSpace: "nowrap", width: 1 }}>
                {isOpen && <button className="btn" onClick={() => setSelected(s.id)}><Search {...I} />{tr("Results")}</button>}{" "}
                <button className="btn" onClick={(e) => menu.openAt(e.currentTarget, [
                  ...(isOpen ? [
                    { label: tr("Export results (mbox)"), onClick: () => void api<{ messages: number }>(`admin/ediscovery/cases/${id}/searches/${s.id}/export`, { method: "POST" }).then((r) => { toast({ text: tr("Preparing an export of {n} messages", { n: fmt(r.messages) }) }); load(); }, (e) => toast({ text: errText(e), kind: "error" })) },
                    { label: tr("Edit search…"), onClick: () => setEditingSearch(s) },
                  ] : []),
                  { label: tr("Delete search"), danger: true, onClick: async () => { if (await askConfirm(tr("Delete the search \"{name}\"? Exports made from it are kept.", { name: s.name }), { ok: "Delete search", danger: true })) void run(() => api(`admin/ediscovery/cases/${id}/searches/${s.id}`, { method: "DELETE" }), tr("Search deleted")).then(() => selected === s.id && setSelected(null)); } },
                ])}>{tr("More")}</button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}

      {search && isOpen && <Results key={`${search.id}:${search.query}:${search.mailboxIds.join()}:${search.includeSpamTrash}:${search.allMailboxes}`} caseId={id} search={search} onRan={load} />}

      <h3>{tr("Exports")}</h3>
      {d.exports.length === 0 ? <div className="muted">{tr("Exports appear here. Choose \"Export results\" on a search to make one.")}</div> : (
        <table className="table">
          <thead><tr><th>{tr("From search")}</th><th>{tr("Status")}</th><th className="num">{tr("Messages")}</th><th>{tr("Size")}</th><th /></tr></thead>
          <tbody>{d.exports.map((e) => (
            <tr key={e.id}>
              <td><div>{e.criteria.name ?? tr("Search")}</div><div className="muted" style={{ fontSize: 11 }}>{when(e.createdAt)}{e.createdByName ? ` · ${e.createdByName}` : ""}</div></td>
              <td>{e.status === "done" ? <span className="att-status accepted">{tr("Ready")}</span> : e.status === "failed" ? <><span className="att-status declined">{tr("Failed")}</span><div className="error" style={{ fontSize: 11.5 }}>{e.error}</div></> : <span className="att-status tentative">{tr("Preparing…")}</span>}</td>
              <td className="num">{e.status === "done" ? fmt(e.messageCount) : "—"}</td>
              <td className="muted">{e.status === "done" ? formatSize(e.sizeBytes) : "—"}</td>
              <td style={{ whiteSpace: "nowrap", width: 1 }}>
                {e.status === "done" && isOpen && <><a className="btn" href={`${base}/exports/${e.id}/zip`} title={tr("One .eml file per message, by mailbox and folder, with the list. Drag .eml files into Outlook, or load the ZIP into a review tool.")}><Download {...I} />{tr("Mail (.eml in .zip)")}</a>{" "}<a className="btn" href={`${base}/exports/${e.id}/mbox`}><Download {...I} />{tr("Mail (.mbox)")}</a>{" "}<a className="btn" href={`${base}/exports/${e.id}/manifest`}><Download {...I} />{tr("List (.csv)")}</a>{" "}</>}
                <button className="icon-btn sm" title={tr("Delete export")} onClick={async () => { if (await askConfirm(tr("Delete this export file?"), { ok: "Delete", danger: true })) void run(() => api(`admin/ediscovery/cases/${id}/exports/${e.id}`, { method: "DELETE" }), tr("Export deleted")); }}><Trash2 size={15} /></button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
      <div className="muted" style={{ fontSize: 11.5 }}>{tr("Exports contain the original messages in mbox format, which opens in Thunderbird, Apple Mail and most review tools. The CSV lists each message with a SHA-256 fingerprint so you can show the copy is unchanged. Exports hold up to 10,000 messages or 500 MB; split larger searches.")}</div>

      {editingSearch && <SearchModal caseId={id} search={editingSearch === "new" ? null : editingSearch} people={people} onClose={() => setEditingSearch(null)} onSaved={(sid) => { setEditingSearch(null); setSelected(sid); load(); }} />}
      {editingCase && <CaseModal existing={c} onClose={() => setEditingCase(false)} onSaved={() => { setEditingCase(false); load(); }} />}
      {holding && <HoldPeopleModal people={people} onClose={() => setHolding(false)} onHold={(ids) => void run(() => api(`admin/ediscovery/cases/${id}/holds`, { body: { mailboxIds: ids } }), tr(ids.length === 1 ? "Placed {n} mailbox on legal hold" : "Placed {n} mailboxes on legal hold", { n: ids.length })).then(() => setHolding(false))} />}
      {menu.node}
    </div>
  );
}

// Search-syntax examples stay as they are; the labels are translated where shown.
const HINTS: [string, string][] = [["from:ann@example.com", "Sender"], ["to:legal@", "Recipient"], ['subject:"quarterly report"', "Subject"], ["after:2025-01-01 before:2025-07-01", "Date range"], ["has:attachment", "With attachments"], ["filename:contract", "Attachment name"], ["-word", "Leave out a word"]];

function SearchModal({ caseId, search, people, onClose, onSaved }: { caseId: string; search: SavedSearch | null; people: ReturnType<typeof usePeople>; onClose: () => void; onSaved: (id: string) => void }) {
  const [f, setF] = useState({ name: search?.name ?? "", query: search?.query ?? "", allMailboxes: search?.allMailboxes ?? true, includeSpamTrash: search?.includeSpamTrash ?? true });
  const [members, setMembers] = useState<Set<string>>(new Set(search?.mailboxIds ?? []));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [start] = useState(() => snapshot([f, members]));
  useAdminDirty(snapshot([f, members]) !== start && !busy);
  return (
    <Modal title={search ? tr("Edit search") : tr("New search")} onClose={onClose} dirty={snapshot([f, members]) !== start && !busy}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); if (busy) return; setError(null); setBusy(true);
        const body = { ...f, mailboxIds: f.allMailboxes ? [] : [...members] };
        try {
          if (search) { await api(`admin/ediscovery/cases/${caseId}/searches/${search.id}`, { method: "PATCH", body }); onSaved(search.id); }
          else onSaved((await api<{ id: string }>(`admin/ediscovery/cases/${caseId}/searches`, { body })).id);
        } catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <label className="muted">{tr("Search name")}<input className="input" required autoFocus maxLength={120} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={tr("Messages with the vendor")} /></label>
        <label className="muted">{tr("Look for")}<input className="input" value={f.query} maxLength={1000} onChange={(e) => setF({ ...f, query: e.target.value })} placeholder='invoice from:vendor.com after:2025-01-01' style={{ fontFamily: "monospace" }} /></label>
        <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>{HINTS.map(([q, l]) => <button key={q} type="button" className="chip" title={q} onClick={() => setF({ ...f, query: `${f.query} ${q}`.trim() })}>{tr(l)}</button>)}</div>
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("Words match the subject, sender and message text. Leave it empty to find all mail in the chosen mailboxes.")}</div>
        <label className="muted">{tr("Search in")}<select className="input" value={f.allMailboxes ? "all" : "some"} onChange={(e) => setF({ ...f, allMailboxes: e.target.value === "all" })}><option value="all">{tr("Everyone's mailbox")}</option><option value="some">{tr("Selected people")}</option></select></label>
        {!f.allMailboxes && <PeoplePicker people={people} selected={members} onToggle={(mid) => setMembers((s) => toggleIn(s, mid))} />}
        <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={f.includeSpamTrash} onChange={(e) => setF({ ...f, includeSpamTrash: e.target.checked })} />{tr("Include Spam and Trash")}</label>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={busy}><FileSearch {...I} />{search ? tr("Save and search") : tr("Search")}</button></div>
      </form>
    </Modal>
  );
}

function Results({ caseId, search, onRan }: { caseId: string; search: SavedSearch; onRan: () => void }) {
  const toast = useToast();
  const [items, setItems] = useState<Hit[] | null>(null);
  const [total, setTotal] = useState<{ count: number; bytes: number } | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<string>("");
  const url = `admin/ediscovery/cases/${caseId}/searches/${search.id}/results`;
  const setTag = async (id: string, tag: string) => {
    try { await api(`admin/ediscovery/cases/${caseId}/review/${id}`, { method: "PUT", body: { tag: tag || null } }); setItems((x) => x && x.map((h) => (h.id === id ? { ...h, reviewTag: tag || null } : h))); }
    catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  useEffect(() => {
    void api<{ items: Hit[]; nextCursor: string | null; total: { count: number; bytes: number } }>(url).then((r) => { setItems(r.items); setCursor(r.nextCursor); setTotal(r.total); onRan(); }, (e) => { setItems([]); toast({ text: errText(e), kind: "error" }); });
    // onRan refreshes counts in the parent; running once per search is intended.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);
  const more = async () => {
    setBusy(true);
    try { const r = await api<{ items: Hit[]; nextCursor: string | null }>(`${url}?cursor=${encodeURIComponent(cursor!)}`); setItems((x) => [...(x ?? []), ...r.items]); setCursor(r.nextCursor); }
    catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  return (
    <div className="admin-card">
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}><strong>{tr("Results")} · {search.name}</strong>
        <span className="row">
          <select className="input" style={{ width: "auto" }} value={tagFilter} onChange={(e) => setTagFilter(e.target.value)} title={tr("Show only messages with this review tag (among those loaded)")}>
            <option value="">{tr("All loaded")}</option><option value="untagged">{tr("Not reviewed")}</option>{Object.entries(REVIEW).map(([k, l]) => <option key={k} value={k}>{tr(l)}</option>)}
          </select>
          {total && <span className="muted">{tr(total.count === 1 ? "{n} message" : "{n} messages", { n: fmt(total.count) })} · {formatSize(total.bytes)}</span>}
        </span>
      </div>
      {!items ? <div className="muted">{tr("Searching…")}</div> : items.length === 0 ? <EmptyState compact kind="search" text={tr("No mail matches this search.")} /> : (
        <>
          <table className="table" style={{ fontSize: 12.5 }}>
            <thead><tr><th>{tr("Date")}</th><th>{tr("Mailbox")}</th><th>{tr("From")}</th><th>{tr("Subject")}</th><th>{tr("Folder")}</th><th>{tr("Review")}</th></tr></thead>
            <tbody>{items.filter((h) => !tagFilter || (tagFilter === "untagged" ? !h.reviewTag : h.reviewTag === tagFilter)).map((h) => (
              <tr key={h.id} style={{ cursor: "pointer" }} {...pressable(() => setViewing(h.id))}>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>{fmtDate(h.receivedAt, "dateLong")}</td>
                <td>{h.owner}<div className="muted" style={{ fontSize: 11 }}>{h.address}</div></td>
                <td style={{ wordBreak: "break-all" }}>{h.fromName || h.fromAddress}</td>
                <td><button className="link-btn" style={{ textAlign: "left" }} onClick={() => setViewing(h.id)}>{h.subject || tr("(no subject)")}</button>{h.hasAttachments && <Paperclip size={12} style={{ marginLeft: 4 }} />}<div className="muted" style={{ fontSize: 11 }}>{h.snippet.slice(0, 120)}</div></td>
                <td className="muted">{h.folder}</td>
                <td onClick={(e) => e.stopPropagation()}>
                  <select className="input" style={{ width: "auto", padding: "2px 30px 2px 6px" }} value={h.reviewTag ?? ""} onChange={(e) => void setTag(h.id, e.target.value)}>
                    <option value="">—</option>{Object.entries(REVIEW).map(([k, l]) => <option key={k} value={k}>{tr(l)}</option>)}
                  </select>
                </td>
              </tr>
            ))}</tbody>
          </table>
          {cursor && <button className="btn" disabled={busy} onClick={() => void more()} style={{ justifySelf: "start" }}><RefreshCw {...I} />{tr("Load more")}</button>}
        </>
      )}
      {viewing && <MessageViewer caseId={caseId} messageId={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

function srcDoc(html: string) {
  const csp = "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data:;";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank"><style>body{margin:0;font:13px/1.5 system-ui,Arial,sans-serif;color:#1d2330;overflow-wrap:anywhere}img{max-width:100%;height:auto}pre{white-space:pre-wrap}</style></head><body>${html}</body></html>`;
}

function MessageViewer({ caseId, messageId, onClose }: { caseId: string; messageId: string; onClose: () => void }) {
  const toast = useToast();
  const [m, setM] = useState<Viewed | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(200);
  const base = `/api/admin/ediscovery/cases/${caseId}/messages/${messageId}`;
  useEffect(() => { void api<Viewed>(`admin/ediscovery/cases/${caseId}/messages/${messageId}`).then(setM, (e) => { toast({ text: errText(e), kind: "error" }); onClose(); }); }, [caseId, messageId, toast, onClose]);
  const html = useMemo(() => {
    if (!m) return "";
    const byCid = new Map(m.attachments.filter((a) => a.contentId).map((a) => [a.contentId!.replace(/^<|>$/g, ""), a.id]));
    const body = m.htmlBody ?? `<pre>${(m.textBody ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;
    // Remote images stay blocked (CSP): opening evidence must not notify the sender.
    return body.replace(/src="cid:([^"]+)"/gi, (_s, cid: string) => { const id = byCid.get(cid); return id ? `src="${base}/attachments/${id}?inline=1"` : 'src=""'; });
  }, [m, base]);
  const list = (l: { name?: string; address: string }[]) => l.map((a) => (a.name ? `${a.name} <${a.address}>` : a.address)).join(", ");
  return (
    <Modal title={m?.subject || tr("Message")} onClose={onClose}>
      {!m ? <div className="muted">{tr("Opening…")}</div> : (
        <div style={{ display: "grid", gap: 8, minWidth: "min(720px, 82vw)" }}>
          <div className="muted" style={{ fontSize: 12, display: "grid", gap: 2 }}>
            <div><strong>{tr("From")}</strong> {m.fromName ? `${m.fromName} <${m.fromAddress}>` : m.fromAddress}</div>
            <div><strong>{tr("To")}</strong> {list(m.toList) || "—"}</div>
            {m.ccList.length > 0 && <div><strong>{tr("Cc")}</strong> {list(m.ccList)}</div>}
            {m.bccList.length > 0 && <div><strong>{tr("Bcc")}</strong> {list(m.bccList)}</div>}
            <div><strong>{tr("Date")}</strong> {fmtDate(m.sentAt ?? m.receivedAt)} · <strong>{tr("Mailbox")}</strong> {m.owner} ({m.address}) · <strong>{tr("Folder")}</strong> {m.folder}</div>
          </div>
          <iframe ref={frame} className="bodyframe" title={tr("Message content")} sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={srcDoc(html)} style={{ height, maxHeight: "55vh", border: "1px solid var(--border)", borderRadius: 8 }}
            onLoad={() => { const doc = frame.current?.contentDocument; if (doc?.body) setHeight(Math.max(80, doc.documentElement.scrollHeight + 8)); }} />
          {m.attachments.filter((a) => !a.isInline).length > 0 && (
            <div className="row" style={{ flexWrap: "wrap" }}>{m.attachments.filter((a) => !a.isInline).map((a) => <a key={a.id} className="btn" href={`${base}/attachments/${a.id}`}><Paperclip {...I} />{a.filename} <span className="muted">{formatSize(a.sizeBytes)}</span></a>)}</div>
          )}
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span className="muted" style={{ fontSize: 11 }}>{tr("Opening this message was recorded in the audit log.")}</span>
            <div className="row"><a className="btn" href={`${base}/source`}><Download {...I} />{tr("Original (.eml)")}</a><button className="btn btn-primary" onClick={onClose}>{tr("Close")}</button></div>
          </div>
        </div>
      )}
    </Modal>
  );
}

function HoldPeopleModal({ people, onClose, onHold }: { people: ReturnType<typeof usePeople>; onClose: () => void; onHold: (ids: string[]) => void }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useAdminDirty(selected.size > 0);
  return (
    <Modal title={tr("Place people on legal hold")} onClose={onClose} dirty={selected.size > 0}>
      <div className="muted" style={{ fontSize: 11.5 }}>{tr("Nothing in a held mailbox can be permanently deleted until the hold is released under Retention. The hold reason names this case.")}</div>
      <PeoplePicker people={people} selected={selected} onToggle={(mid) => setSelected((s) => toggleIn(s, mid))} />
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={!selected.size} onClick={() => onHold([...selected])}><Gavel {...I} />{selected.size ? tr("Place {n} on hold", { n: selected.size }) : tr("Place on hold")}</button></div>
    </Modal>
  );
}

// Review tags: keys are stored, labels are translated where shown.
const REVIEW: Record<string, string> = { relevant: "Relevant", not_relevant: "Not relevant", privileged: "Privileged", follow_up: "Needs follow-up" };
