"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckCircle2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api } from "../api";
import { useToast, LoadingMail } from "../mail/ui";
import { fmt as fmtDate, regionNow } from "../time";
import { LoadError } from "./LoadError";
import { askConfirm, errText } from "../apps/dialogs";
import { useAdminDirty } from "./dirty";
import { TableScroll, usePaged } from "./listTools";
import { t as tr } from "../i18n";
import { EmptyState } from "./EmptyState";

const I = { size: 16, strokeWidth: 1.6 } as const;
const when = (iso: string) => fmtDate(iso, "dateTimeLong");

interface Settings {
  password: { minLength: number; requireUpper: boolean; requireLower: boolean; requireNumber: boolean; requireSymbol: boolean; expiryDays: number | null; preventReuse: number };
  mfa: { enforce: "off" | "admins" | "everyone" };
  sessions: { idleTimeoutMinutes: number | null; maxLifetimeHours: number | null; maxPerUser: number | null };
  ipRestriction: { enabled: boolean; allowed: string[] };
  integrations: { apiTokens: boolean; webhooks: boolean; dav: boolean; push: boolean; smime: boolean };
}
const INTEGRATIONS: [keyof Settings["integrations"], string, string][] = [
  ["dav", "Calendar and contacts sync", "Phones and computers sync calendars and contacts (CalDAV / CardDAV) with an app password."],
  ["push", "Push notifications", "New mail and reminders on people's phones and computers. Sender and subject go through the browser makers' push services, encrypted."],
  ["smime", "S/MIME", "People import their certificates to sign and encrypt mail."],
  ["apiTokens", "API tokens", "Scripts and integrations use the API as the person who made the token."],
  ["webhooks", "Webhooks", "Mail activity (sender, subject, recipients) is sent to addresses people choose."],
];
interface Person { userId: string; displayName: string; email: string; role: string; mfa: boolean; mfaRequired: boolean; passwordChangedAt: string; passwordExpired: boolean; mustChangePassword: boolean }
interface SignIn { id: string; email: string; displayName: string; success: boolean; reason: string | null; ip: string | null; userAgent: string | null; createdAt: string }

const EXPIRY: [string, number | null][] = [["Never", null], ["Every 30 days", 30], ["Every 60 days", 60], ["Every 90 days", 90], ["Every 180 days", 180], ["Every year", 365]];
const REUSE: [string, number][] = [["Allowed", 0], ["Not the last 3 passwords", 3], ["Not the last 5 passwords", 5], ["Not the last 10 passwords", 10]];
const IDLE: [string, number | null][] = [["Never", null], ["After 15 minutes", 15], ["After 30 minutes", 30], ["After 1 hour", 60], ["After 4 hours", 240], ["After 8 hours", 480], ["After 1 day", 1440]];
const DEVICES: [string, number | null][] = [["No limit", null], ["1 device", 1], ["2 devices", 2], ["3 devices", 3], ["5 devices", 5], ["10 devices", 10]];
const LIFE: [string, number | null][] = [["No limit (30 days)", null], ["8 hours", 8], ["12 hours", 12], ["1 day", 24], ["7 days", 168]];
const MFA: Record<Settings["mfa"]["enforce"], string> = { off: "Not required (people can turn it on themselves)", admins: "Required for administrators", everyone: "Required for everyone" };
const ROLE: Record<string, string> = { super_admin: "Super admin", admin: "Admin", user: "User" };
const REASON: Record<string, string> = {
  bad_credentials: "Wrong password", bad_totp: "Wrong verification code", ip_blocked: "Blocked network",
  bad_passkey: "Passkey not accepted", bad_recovery_code: "Wrong or used recovery code", mfa_totp: "Two-factor: authenticator app", mfa_passkey: "Two-factor: passkey",
  mfa_recovery_code: "Two-factor: recovery code", app_password_required: "Mail app refused: app password needed", password_reset: "Password reset",
  status_suspended: "Account suspended", status_deleted: "Account deleted", password_ok_mfa_pending: "Password accepted, code requested",
  sso: "Single sign-on", sso_mfa_pending: "Single sign-on, code requested", sso_required: "Password refused: single sign-on required",
  sso_invalid_response: "Single sign-on: response rejected", sso_no_binding: "Single sign-on: expired or other browser", sso_foreign_domain: "Single sign-on: address not on our domains",
  sso_other_org: "Single sign-on: account in another organization", sso_no_account: "Single sign-on: no account", sso_suspended: "Single sign-on: account suspended",
  sso_ip_blocked: "Single sign-on: blocked network", sso_no_email: "Single sign-on: no email address sent", sso_address_taken: "Single sign-on: address used by a mailbox or group",
};
/** A sign-in reason code in words (codes the interface doesn't know yet are shown as they are). */
const reasonText = (code: string) => label(REASON, code);
/** A table entry in the current language, or the raw key when the table doesn't know it. */
function label(table: Record<string, string>, key: string): string {
  const en = table[key];
  return en ? tr(en) : key;
}

function Select<T extends string | number | null>({ value, options, onChange }: { value: T; options: [string, T][]; onChange: (v: T) => void }) {
  const idx = Math.max(0, options.findIndex(([, v]) => v === value));
  const known = options.some(([, v]) => v === value);
  return (
    <select className="input" value={known ? idx : "custom"} onChange={(e) => onChange(options[Number(e.target.value)]![1])}>
      {!known && <option value="custom">{String(value)}</option>}
      {options.map(([l], i) => <option key={l} value={i}>{tr(l)}</option>)}
    </select>
  );
}

/** S/MIME: authorities the organization trusts besides the built-in ones (its own CA, a partner's). */
function TrustedCas() {
  const toast = useToast();
  const [list, setList] = useState<{ id: string; name: string; fingerprint: string; notAfter: string }[]>([]);
  const [pem, setPem] = useState("");
  const load = useCallback(() => { void api<typeof list>("admin/security/smime-cas").then(setList, () => undefined); }, []);
  useEffect(load, [load]);
  return (
    <div className="admin-card">
      <h3 style={{ margin: 0 }}>{tr("S/MIME certificate authorities")}</h3>
      <div className="muted" style={{ fontSize: 12 }}>{tr("Signed mail is shown as trusted when its certificate comes from a well-known authority. Add your organization's own authority (or a partner's) here to trust certificates it issues too.")}</div>
      {list.map((c) => (
        <div key={c.id} className="row" style={{ fontSize: 12.5 }}><strong>{c.name}</strong><span className="muted">{tr("valid until {date}", { date: new Date(c.notAfter).toLocaleDateString(regionNow().locale, { timeZone: regionNow().timeZone }) })} · {c.fingerprint.slice(0, 16)}…</span>
          <button type="button" className="icon-btn sm" title={tr("Stop trusting")} onClick={async () => { if (await askConfirm(tr("Stop trusting {name}?", { name: c.name }), { ok: "Stop trusting", danger: true })) void api(`admin/security/smime-cas/${c.id}`, { method: "DELETE" }).then(load, (e) => toast({ text: errText(e), kind: "error" })); }}><Trash2 size={14} /></button></div>
      ))}
      <textarea className="input" rows={3} placeholder="-----BEGIN CERTIFICATE-----" value={pem} onChange={(e) => setPem(e.target.value)} style={{ fontFamily: "monospace", fontSize: 11 }} />
      <div><button type="button" className="btn" disabled={!pem.trim()} onClick={() => void api("admin/security/smime-cas", { body: { pem } }).then(() => { setPem(""); toast({ text: tr("Authority added") }); load(); }, (e) => toast({ text: errText(e), kind: "error" }))}>{tr("Trust this authority")}</button></div>
    </div>
  );
}

/** AI help (server: mail/ai.ts): the server's provider, and whether people here may use it. */
function AiCard() {
  const toast = useToast();
  const [s, setS] = useState<{ configured: boolean; provider: string | null; model: string | null; enabled: boolean } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => { void api<NonNullable<typeof s>>("admin/security/ai").then(setS, (e) => setLoadErr(errText(e))); }, []);
  useEffect(load, [load]);
  if (loadErr && !s) return <LoadError what="the AI help settings" error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!s) return null;
  const toggle = (enabled: boolean) => void api<NonNullable<typeof s>>("admin/security/ai", { method: "PUT", body: { enabled } })
    .then((r) => { setS(r); toast({ text: enabled ? tr("AI help is on") : tr("AI help is off") }); }, (e) => toast({ text: errText(e), kind: "error" }));
  return (
    <div className="admin-card">
      <h3 style={{ margin: 0 }}>{tr("AI help")}</h3>
      <div className="muted" style={{ fontSize: 12 }}>{tr("Summaries, suggested replies, writing help and search in plain language. A message is sent to the AI service only when someone asks for one of these; nothing is sent in the background.")}</div>
      {s.configured ? <>
        <div style={{ fontSize: 12.5 }}>{tr("AI service: {provider} (model {model})", { provider: s.provider ?? "", model: s.model ?? "" })}</div>
        <label className="row"><input type="checkbox" checked={s.enabled} onChange={(e) => toggle(e.target.checked)} /> {tr("Let people in this organization use AI help")}</label>
      </> : <div style={{ fontSize: 12.5 }}>{tr("Not set up on this server. The server administrator sets AI_BASE_URL and AI_MODEL (and AI_API_KEY if the service needs one) to any OpenAI-compatible service.")}</div>}
    </div>
  );
}

export function SecuritySection() {
  const toast = useToast();
  const [data, setData] = useState<{ settings: Settings; currentIp: string | null; canChangeIp?: boolean; people: Person[] } | null>(null);
  const [s, setS] = useState<Settings | null>(null);
  const [ipText, setIpText] = useState("");
  const [busy, setBusy] = useState(false);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const load = useCallback(() => {
    void api<NonNullable<typeof data>>("admin/security").then((r) => { setData(r); setS(r.settings); setIpText(r.settings.ipRestriction.allowed.join("\n")); }, (e) => setLoadErr(errText(e)));
  }, []);
  useEffect(load, [load]);
  const ipList = ipText.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  const next: Settings | null = s && { ...s, ipRestriction: { ...s.ipRestriction, allowed: ipList } };
  const dirty = Boolean(data && next) && JSON.stringify(next) !== JSON.stringify(data?.settings);
  // Leaving the section (or the page) with unsaved policy changes asks first.
  useAdminDirty(dirty);
  if (loadErr && (!data || !s || !next)) return <LoadError error={loadErr} onRetry={() => { setLoadErr(null); load(); }} />;
  if (!data || !s || !next) return <LoadingMail />;
  const pw = s.password;
  const setPw = (p: Partial<Settings["password"]>) => setS({ ...s, password: { ...pw, ...p } });
  const needMfa = data.people.filter((p) => p.mfaRequired && !p.mfa).length;

  async function save(e: React.FormEvent) {
    e.preventDefault(); setBusy(true);
    try { await api("admin/security", { method: "PUT", body: next }); toast({ text: tr("Security policies saved") }); load(); }
    catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); }
  }

  return (
    <div className="admin-page">
      <h2>{tr("Security policies")}</h2>
      <div className="muted">{tr("These rules apply to everyone in the organization. People who need to change their password or set up two-factor authentication are asked to do it the next time they open Mail, before they can continue.")}</div>

      <form style={{ display: "grid", gap: 14 }} onSubmit={save}>
        <div className="admin-card">
          <h3 style={{ margin: 0 }}>{tr("Password policy")}</h3>
          <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
            <label className="muted">{tr("Minimum length")}<input className="input" type="number" min={8} max={64} required value={pw.minLength} onChange={(e) => setPw({ minLength: Number(e.target.value) })} style={{ width: 110 }} /></label>
            <label className="muted">{tr("Password expires")}<Select value={pw.expiryDays} options={EXPIRY} onChange={(v) => setPw({ expiryDays: v })} /></label>
            <label className="muted">{tr("Reusing old passwords")}<Select value={pw.preventReuse} options={REUSE} onChange={(v) => setPw({ preventReuse: v })} /></label>
          </div>
          <div className="muted">{tr("Passwords must include")}</div>
          <div className="row" style={{ flexWrap: "wrap", gap: 16 }}>
            {([["requireUpper", "An uppercase letter"], ["requireLower", "A lowercase letter"], ["requireNumber", "A number"], ["requireSymbol", "A symbol"]] as const).map(([k, l]) => (
              <label key={k} className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={pw[k]} onChange={(e) => setPw({ [k]: e.target.checked })} />{tr(l)}</label>
            ))}
          </div>
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("New rules apply when people next choose a password. Expiry counts from each person's last password change.")}</div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>{tr("Two-factor authentication")}</h3>
          <label className="muted">{tr("Two-factor authentication is")}<select className="input" value={s.mfa.enforce} onChange={(e) => setS({ ...s, mfa: { enforce: e.target.value as Settings["mfa"]["enforce"] } })}>
            {(Object.keys(MFA) as Settings["mfa"]["enforce"][]).map((k) => <option key={k} value={k}>{tr(MFA[k])}</option>)}</select></label>
          <div className="muted" style={{ fontSize: 11.5 }}>
            {tr("When it is required, people without it are walked through adding a passkey or an authenticator app, and cannot remove their last method. Someone who loses every method can be reset under Users → Manage → Reset two-factor.")}
            {needMfa > 0 && ` ${tr(needMfa === 1 ? "{n} person still needs to set it up under the saved policy." : "{n} people still need to set it up under the saved policy.", { n: needMfa })}`}
          </div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>{tr("Sessions")}</h3>
          <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
            <label className="muted">{tr("Sign out when inactive")}<Select value={s.sessions.idleTimeoutMinutes} options={IDLE} onChange={(v) => setS({ ...s, sessions: { ...s.sessions, idleTimeoutMinutes: v } })} /></label>
            <label className="muted">{tr("Longest time signed in")}<Select value={s.sessions.maxLifetimeHours} options={LIFE} onChange={(v) => setS({ ...s, sessions: { ...s.sessions, maxLifetimeHours: v } })} /></label>
            <label className="muted">{tr("Devices per person at once")}<Select value={s.sessions.maxPerUser} options={DEVICES} onChange={(v) => setS({ ...s, sessions: { ...s.sessions, maxPerUser: v } })} /></label>
          </div>
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("Inactivity is measured to within about 5 minutes. Shortening these limits also ends existing sessions that are already past them. With a device limit, signing in on one more device signs out the one used least recently (mail apps using app passwords don't count).")}</div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>{tr("Allowed IP addresses")}</h3>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={s.ipRestriction.enabled} disabled={!data.canChangeIp} onChange={(e) => setS({ ...s, ipRestriction: { ...s.ipRestriction, enabled: e.target.checked } })} />{tr("Only allow sign-in and access from these addresses")}</label>
          <label className="muted">{tr("One address or range per line, such as 203.0.113.5 or 203.0.113.0/24")}
            <textarea className="input" rows={4} value={ipText} disabled={!data.canChangeIp} onChange={(e) => setIpText(e.target.value)} placeholder={"203.0.113.0/24\n2001:db8::/32"} style={{ fontFamily: "inherit", resize: "vertical" }} />
          </label>
          <div className="row" style={{ flexWrap: "wrap" }}>
            <span className="muted" style={{ fontSize: 11.5 }}>{tr("Your current IP address: {ip}", { ip: data.currentIp ?? tr("unknown") })}</span>
            {data.canChangeIp && data.currentIp && !ipList.includes(data.currentIp) && <button type="button" className="btn" onClick={() => setIpText((t) => `${t.trim() ? `${t.trim()}\n` : ""}${data.currentIp}`)}><Plus {...I} />{tr("Add my address")}</button>}
          </div>
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("To keep you from locking yourself out, the restriction can only be turned on when your current address is in the list. Mail delivery is not affected.")}</div>
          {!data.canChangeIp && <div className="muted" style={{ fontSize: 11.5 }}>{tr("Only the super admin can change the allowed IP addresses")}</div>}
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>{tr("Apps and integrations")}</h3>
          {INTEGRATIONS.map(([k, l, help]) => (
            <label key={k} className="row" style={{ display: "flex", alignItems: "flex-start" }}><input type="checkbox" className="check" checked={s.integrations[k]} onChange={(e) => setS({ ...s, integrations: { ...s.integrations, [k]: e.target.checked } })} />
              <span><strong>{tr(l)}</strong><span className="muted" style={{ display: "block", fontSize: 11.5 }}>{tr(help)}</span></span></label>
          ))}
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("Turning one off stops it at once for everyone (existing tokens, webhooks, devices and certificates stop working); turning it back on restores them.")}</div>
        </div>

        <div className="row" style={{ justifyContent: "flex-end" }}>
          {dirty && <span className="muted unsaved-note" role="status">{tr("Unsaved changes")}</span>}
          <button type="button" className="btn" disabled={!dirty} onClick={() => { setS(data.settings); setIpText(data.settings.ipRestriction.allowed.join("\n")); }}>{tr("Discard changes")}</button>
          <button className="btn btn-primary" disabled={!dirty || busy}><CheckCircle2 {...I} />{tr("Save policies")}</button>
        </div>
      </form>

      <TrustedCas />
      <AiCard />
      <PeopleSecurity people={data.people} />
      <SignInActivity />
      <VirusDetections />
    </div>
  );
}

/** Security → People: two-factor and password state per person, with search, a filter and 50 a page. */
function PeopleSecurity({ people }: { people: Person[] }) {
  const [q, setQ] = useState("");
  const [only, setOnly] = useState<"all" | "mfa_missing" | "mfa_off" | "password">("all");
  const needle = q.trim().toLowerCase();
  const filtered = people.filter((p) => (only === "all" || (only === "mfa_missing" ? p.mfaRequired && !p.mfa : only === "mfa_off" ? !p.mfa : p.passwordExpired || p.mustChangePassword))
    && (!needle || `${p.displayName} ${p.email}`.toLowerCase().includes(needle)));
  const { rows, pager } = usePaged(filtered, `${needle}|${only}`);
  return (
    <>
      <h3>{tr("People")}</h3>
      <div className="row admin-filters">
        <input className="input" type="search" placeholder={tr("Search by name or address")} aria-label={tr("Search people")} value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" aria-label={tr("Show")} value={only} onChange={(e) => setOnly(e.target.value as typeof only)}>
          <option value="all">{tr("Everyone")}</option>
          <option value="mfa_missing">{tr("Two-factor required but not set up")}</option>
          <option value="mfa_off">{tr("Two-factor off")}</option>
          <option value="password">{tr("Password expired or change required")}</option>
        </select>
      </div>
      <TableScroll><table className="table">
        <thead><tr><th>{tr("Name")}</th><th>{tr("Role")}</th><th>{tr("Two-factor")}</th><th>{tr("Password last changed")}</th></tr></thead>
        <tbody>
          {filtered.length === 0 && <tr><td colSpan={4}>{needle || only !== "all" ? <EmptyState compact kind="search" text={tr("No one matches the search or filters.")} /> : <EmptyState compact text={tr("No one has a mailbox yet.")} />}</td></tr>}
          {rows.map((p) => {
            const changed = fmtDate(p.passwordChangedAt, "dateLong");
            return (
              <tr key={p.userId}>
                <td><div>{p.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{p.email}</div></td>
                <td>{label(ROLE, p.role)}</td>
                <td className={!p.mfa && p.mfaRequired ? "error" : p.mfa ? "" : "muted"}>{p.mfa ? tr("On") : p.mfaRequired ? tr("Off, set-up required") : tr("Off")}</td>
                <td className={p.passwordExpired || p.mustChangePassword ? "error" : "muted"}>{p.passwordExpired ? tr("{date} (expired)", { date: changed }) : p.mustChangePassword ? tr("{date} (change required)", { date: changed }) : changed}</td>
              </tr>
            );
          })}
        </tbody>
      </table></TableScroll>
      {pager}
    </>
  );
}

const SOURCE: Record<string, string> = { inbound: "Incoming mail (refused)", import: "Imported mail (blocked)", upload: "Upload in the web app (blocked)", mail_app: "Sent from a mail app (blocked)" };
function VirusDetections() {
  const [rows, setRows] = useState<{ id: string; source: string; signature: string; filename: string | null; sender: string | null; subject: string | null; createdAt: string; mailbox: string | null }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => { setError(null); void api<NonNullable<typeof rows>>("admin/security/virus-detections").then(setRows, (e) => setError(errText(e))); }, []);
  useEffect(load, [load]);
  return (
    <>
      <h3 style={{ marginTop: 24 }}>{tr("Virus detections")}</h3>
      {error ? <LoadError error={error} onRetry={load} what="the virus detections" /> : !rows ? <LoadingMail /> : rows.length === 0 ? <EmptyState text={tr("No viruses found. (Scanning runs when the ClamAV scanner is configured.)")} /> : (
        <TableScroll><table className="table" style={{ fontSize: 12 }}>
          <thead><tr><th>{tr("When")}</th><th>{tr("Where")}</th><th>{tr("Virus")}</th><th>{tr("File")}</th><th>{tr("Mailbox")}</th><th>{tr("Sender / subject")}</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td style={{ whiteSpace: "nowrap" }}>{fmtDate(r.createdAt)}</td><td>{label(SOURCE, r.source)}</td><td><code>{r.signature}</code></td>
                <td>{r.filename ?? ""}</td><td>{r.mailbox ?? ""}</td><td className="muted">{[r.sender, r.subject].filter(Boolean).join(" · ")}</td>
              </tr>
            ))}
          </tbody>
        </table></TableScroll>
      )}
    </>
  );
}

function SignInActivity() {
  const [failed, setFailed] = useState(false);
  const [rows, setRows] = useState<SignIn[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const version = useRef(0); // a slow answer for the other filter is dropped
  const load = useCallback(() => {
    const v = ++version.current;
    setError(null);
    void api<SignIn[]>(`admin/security/sign-ins${failed ? "?failed=1" : ""}`).then((r) => { if (v === version.current) setRows(r); }, (e) => { if (v === version.current) setError(errText(e)); });
  }, [failed]);
  useEffect(load, [load]);
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h3>{tr("Sign-in activity")}</h3>
        <div className="row">
          <div className="seg"><button className={failed ? "" : "on"} onClick={() => setFailed(false)}>{tr("All")}</button><button className={failed ? "on" : ""} onClick={() => setFailed(true)}>{tr("Failed only")}</button></div>
          <button className="btn" onClick={load}><RefreshCw {...I} />{tr("Refresh")}</button>
        </div>
      </div>
      {error ? <LoadError error={error} onRetry={load} what="the sign-in activity" /> : !rows ? <LoadingMail /> : rows.length === 0 ? <EmptyState compact text={tr("No sign-ins to show.")} /> : (
        <TableScroll><table className="table">
          <thead><tr><th>{tr("When")}</th><th>{tr("Person")}</th><th>{tr("IP address")}</th><th>{tr("Result")}</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>{when(r.createdAt)}</td>
                <td><div>{r.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{r.email}</div></td>
                <td className="muted">{r.ip ?? tr("Unknown")}</td>
                <td className={r.success ? "" : "error"}>{r.success ? (r.reason && REASON[r.reason] ? reasonText(r.reason) : tr("Signed in")) : tr("Failed: {reason}", { reason: r.reason ? reasonText(r.reason) : tr("unknown reason") })}</td>
              </tr>
            ))}
          </tbody>
        </table></TableScroll>
      )}
    </>
  );
}
