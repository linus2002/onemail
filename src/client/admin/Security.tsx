"use client";
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Plus, RefreshCw } from "lucide-react";
import { api, ApiError } from "../api";
import { useToast } from "../mail/ui";
import { fmt as fmtDate } from "../time";

const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));
const when = (iso: string) => fmtDate(iso, "dateTimeLong");

interface Settings {
  password: { minLength: number; requireUpper: boolean; requireLower: boolean; requireNumber: boolean; requireSymbol: boolean; expiryDays: number | null; preventReuse: number };
  mfa: { enforce: "off" | "admins" | "everyone" };
  sessions: { idleTimeoutMinutes: number | null; maxLifetimeHours: number | null };
  ipRestriction: { enabled: boolean; allowed: string[] };
}
interface Person { userId: string; displayName: string; email: string; role: string; mfa: boolean; mfaRequired: boolean; passwordChangedAt: string; passwordExpired: boolean; mustChangePassword: boolean }
interface SignIn { id: string; email: string; displayName: string; success: boolean; reason: string | null; ip: string | null; userAgent: string | null; createdAt: string }

const EXPIRY: [string, number | null][] = [["Never", null], ["Every 30 days", 30], ["Every 60 days", 60], ["Every 90 days", 90], ["Every 180 days", 180], ["Every year", 365]];
const REUSE: [string, number][] = [["Allowed", 0], ["Not the last 3 passwords", 3], ["Not the last 5 passwords", 5], ["Not the last 10 passwords", 10]];
const IDLE: [string, number | null][] = [["Never", null], ["After 15 minutes", 15], ["After 30 minutes", 30], ["After 1 hour", 60], ["After 4 hours", 240], ["After 8 hours", 480], ["After 1 day", 1440]];
const LIFE: [string, number | null][] = [["No limit (30 days)", null], ["8 hours", 8], ["12 hours", 12], ["1 day", 24], ["7 days", 168]];
const MFA: Record<Settings["mfa"]["enforce"], string> = { off: "Not required (people can turn it on themselves)", admins: "Required for administrators", everyone: "Required for everyone" };
const ROLE: Record<string, string> = { super_admin: "Super admin", admin: "Admin", user: "User" };
const REASON: Record<string, string> = {
  bad_credentials: "Wrong password", bad_totp: "Wrong verification code", ip_blocked: "Blocked network",
  status_suspended: "Account suspended", status_deleted: "Account deleted", password_ok_mfa_pending: "Password accepted, code requested",
  sso: "Single sign-on", sso_mfa_pending: "Single sign-on, code requested", sso_required: "Password refused: single sign-on required",
  sso_invalid_response: "Single sign-on: response rejected", sso_no_binding: "Single sign-on: expired or other browser", sso_foreign_domain: "Single sign-on: address not on our domains",
  sso_other_org: "Single sign-on: account in another organization", sso_no_account: "Single sign-on: no account", sso_suspended: "Single sign-on: account suspended",
  sso_ip_blocked: "Single sign-on: blocked network", sso_no_email: "Single sign-on: no email address sent", sso_address_taken: "Single sign-on: address used by a mailbox or group",
};

function Select<T extends string | number | null>({ value, options, onChange }: { value: T; options: [string, T][]; onChange: (v: T) => void }) {
  const idx = Math.max(0, options.findIndex(([, v]) => v === value));
  const known = options.some(([, v]) => v === value);
  return (
    <select className="input" value={known ? idx : "custom"} onChange={(e) => onChange(options[Number(e.target.value)]![1])}>
      {!known && <option value="custom">{String(value)}</option>}
      {options.map(([l], i) => <option key={l} value={i}>{l}</option>)}
    </select>
  );
}

export function SecuritySection() {
  const toast = useToast();
  const [data, setData] = useState<{ settings: Settings; currentIp: string | null; people: Person[] } | null>(null);
  const [s, setS] = useState<Settings | null>(null);
  const [ipText, setIpText] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    void api<NonNullable<typeof data>>("admin/security").then((r) => { setData(r); setS(r.settings); setIpText(r.settings.ipRestriction.allowed.join("\n")); }, (e) => toast({ text: errText(e) }));
  }, [toast]);
  useEffect(load, [load]);
  if (!data || !s) return <div className="empty">Loading…</div>;

  const ipList = ipText.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  const next: Settings = { ...s, ipRestriction: { ...s.ipRestriction, allowed: ipList } };
  const dirty = JSON.stringify(next) !== JSON.stringify(data.settings);
  const pw = s.password;
  const setPw = (p: Partial<Settings["password"]>) => setS({ ...s, password: { ...pw, ...p } });
  const needMfa = data.people.filter((p) => p.mfaRequired && !p.mfa).length;

  async function save(e: React.FormEvent) {
    e.preventDefault(); setBusy(true);
    try { await api("admin/security", { method: "PUT", body: next }); toast({ text: "Security policies saved" }); load(); }
    catch (err) { toast({ text: errText(err) }); } finally { setBusy(false); }
  }

  return (
    <div className="admin-page">
      <h2>Security policies</h2>
      <div className="muted">These rules apply to everyone in the organization. People who need to change their password or set up two-factor authentication are asked to do it the next time they open Mail, before they can continue.</div>

      <form style={{ display: "grid", gap: 14 }} onSubmit={save}>
        <div className="admin-card">
          <h3 style={{ margin: 0 }}>Password policy</h3>
          <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
            <label className="muted">Minimum length<input className="input" type="number" min={8} max={64} required value={pw.minLength} onChange={(e) => setPw({ minLength: Number(e.target.value) })} style={{ width: 110 }} /></label>
            <label className="muted">Password expires<Select value={pw.expiryDays} options={EXPIRY} onChange={(v) => setPw({ expiryDays: v })} /></label>
            <label className="muted">Reusing old passwords<Select value={pw.preventReuse} options={REUSE} onChange={(v) => setPw({ preventReuse: v })} /></label>
          </div>
          <div className="muted">Passwords must include</div>
          <div className="row" style={{ flexWrap: "wrap", gap: 16 }}>
            {([["requireUpper", "An uppercase letter"], ["requireLower", "A lowercase letter"], ["requireNumber", "A number"], ["requireSymbol", "A symbol"]] as const).map(([k, l]) => (
              <label key={k} className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={pw[k]} onChange={(e) => setPw({ [k]: e.target.checked })} />{l}</label>
            ))}
          </div>
          <div className="muted" style={{ fontSize: 11.5 }}>New rules apply when people next choose a password. Expiry counts from each person&apos;s last password change.</div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>Two-factor authentication</h3>
          <label className="muted">Two-factor authentication is<select className="input" value={s.mfa.enforce} onChange={(e) => setS({ ...s, mfa: { enforce: e.target.value as Settings["mfa"]["enforce"] } })}>
            {(Object.keys(MFA) as Settings["mfa"]["enforce"][]).map((k) => <option key={k} value={k}>{MFA[k]}</option>)}</select></label>
          <div className="muted" style={{ fontSize: 11.5 }}>
            When it is required, people without it are walked through setting up an authenticator app and cannot turn it off.
            {needMfa > 0 && ` ${needMfa} ${needMfa === 1 ? "person still needs" : "people still need"} to set it up under the saved policy.`}
          </div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>Sessions</h3>
          <div className="row" style={{ flexWrap: "wrap", alignItems: "flex-end" }}>
            <label className="muted">Sign out when inactive<Select value={s.sessions.idleTimeoutMinutes} options={IDLE} onChange={(v) => setS({ ...s, sessions: { ...s.sessions, idleTimeoutMinutes: v } })} /></label>
            <label className="muted">Longest time signed in<Select value={s.sessions.maxLifetimeHours} options={LIFE} onChange={(v) => setS({ ...s, sessions: { ...s.sessions, maxLifetimeHours: v } })} /></label>
          </div>
          <div className="muted" style={{ fontSize: 11.5 }}>Inactivity is measured to within about 5 minutes. Shortening these limits also ends existing sessions that are already past them.</div>
        </div>

        <div className="admin-card">
          <h3 style={{ margin: 0 }}>Allowed IP addresses</h3>
          <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={s.ipRestriction.enabled} onChange={(e) => setS({ ...s, ipRestriction: { ...s.ipRestriction, enabled: e.target.checked } })} />Only allow sign-in and access from these addresses</label>
          <label className="muted">One address or range per line, such as 203.0.113.5 or 203.0.113.0/24
            <textarea className="input" rows={4} value={ipText} onChange={(e) => setIpText(e.target.value)} placeholder={"203.0.113.0/24\n2001:db8::/32"} style={{ fontFamily: "inherit", resize: "vertical" }} />
          </label>
          <div className="row" style={{ flexWrap: "wrap" }}>
            <span className="muted" style={{ fontSize: 11.5 }}>Your current IP address: {data.currentIp ?? "unknown"}</span>
            {data.currentIp && !ipList.includes(data.currentIp) && <button type="button" className="btn" onClick={() => setIpText((t) => `${t.trim() ? `${t.trim()}\n` : ""}${data.currentIp}`)}><Plus {...I} />Add my address</button>}
          </div>
          <div className="muted" style={{ fontSize: 11.5 }}>To keep you from locking yourself out, the restriction can only be turned on when your current address is in the list. Mail delivery is not affected.</div>
        </div>

        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" disabled={!dirty} onClick={() => { setS(data.settings); setIpText(data.settings.ipRestriction.allowed.join("\n")); }}>Discard changes</button>
          <button className="btn btn-primary" disabled={!dirty || busy}><CheckCircle2 {...I} />Save policies</button>
        </div>
      </form>

      <h3>People</h3>
      <table className="table">
        <thead><tr><th>Name</th><th>Role</th><th>Two-factor</th><th>Password last changed</th></tr></thead>
        <tbody>
          {data.people.map((p) => (
            <tr key={p.userId}>
              <td><div>{p.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{p.email}</div></td>
              <td>{ROLE[p.role] ?? p.role}</td>
              <td className={!p.mfa && p.mfaRequired ? "error" : p.mfa ? "" : "muted"}>{p.mfa ? "On" : p.mfaRequired ? "Off, set-up required" : "Off"}</td>
              <td className={p.passwordExpired || p.mustChangePassword ? "error" : "muted"}>{fmtDate(p.passwordChangedAt, "dateLong")}{p.passwordExpired ? " (expired)" : p.mustChangePassword ? " (change required)" : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <SignInActivity />
    </div>
  );
}

function SignInActivity() {
  const toast = useToast();
  const [failed, setFailed] = useState(false);
  const [rows, setRows] = useState<SignIn[] | null>(null);
  const load = useCallback(() => { void api<SignIn[]>(`admin/security/sign-ins${failed ? "?failed=1" : ""}`).then(setRows, (e) => toast({ text: errText(e) })); }, [failed, toast]);
  useEffect(load, [load]);
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
        <h3>Sign-in activity</h3>
        <div className="row">
          <div className="seg"><button className={failed ? "" : "on"} onClick={() => setFailed(false)}>All</button><button className={failed ? "on" : ""} onClick={() => setFailed(true)}>Failed only</button></div>
          <button className="btn" onClick={load}><RefreshCw {...I} />Refresh</button>
        </div>
      </div>
      {!rows ? <div className="empty">Loading…</div> : rows.length === 0 ? <div className="muted">No sign-ins to show.</div> : (
        <table className="table">
          <thead><tr><th>When</th><th>Person</th><th>IP address</th><th>Result</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="muted" style={{ whiteSpace: "nowrap" }}>{when(r.createdAt)}</td>
                <td><div>{r.displayName}</div><div className="muted" style={{ fontSize: 11.5 }}>{r.email}</div></td>
                <td className="muted">{r.ip ?? "Unknown"}</td>
                <td className={r.success ? "" : "error"}>{r.success ? (r.reason ? REASON[r.reason] ?? "Signed in" : "Signed in") : `Failed: ${r.reason ? REASON[r.reason] ?? r.reason : "unknown reason"}`}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
