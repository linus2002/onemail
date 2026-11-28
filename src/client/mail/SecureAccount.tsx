"use client";
import { useState } from "react";
import { CheckCircle2, KeyRound, LogOut, Mail, ShieldCheck, Smartphone } from "lucide-react";
import { api, ApiError } from "../api";

type Action = "password_change" | "mfa_setup";
const I = { size: 16, strokeWidth: 1.6 } as const;
const errText = (e: unknown) => (e instanceof ApiError ? e.message : String(e));

/**
 * Shown instead of the app when the organization's security policy requires
 * the user to change their password and/or set up two-factor authentication.
 */
export default function SecureAccount({ actions, passwordRules }: { actions: Action[]; passwordRules: string[] }) {
  const [left, setLeft] = useState<Action[]>(actions);
  const done = (a: Action) => setLeft((l) => l.filter((x) => x !== a));
  const signOut = async () => { await api("auth/logout", { method: "POST" }).catch(() => undefined); window.location.href = "/login"; };

  return (
    <main className="auth-wrap">
      <div className="auth-card" style={{ maxWidth: 480 }}>
        <div className="brand"><Mail size={25} strokeWidth={1.5} />Mail</div>
        <h1>Secure your account</h1>
        {left.length > 0 ? (
          <div className="muted">Your organization&apos;s security policy asks you to finish {left.length === 1 ? "this step" : "these steps"} before you continue.</div>
        ) : (
          <>
            <div className="row"><CheckCircle2 size={20} strokeWidth={1.6} color="#16a34a" />Your account meets your organization&apos;s security policy.</div>
            <button className="btn btn-primary" onClick={() => { window.location.href = "/mail"; }}>Continue to Mail</button>
          </>
        )}
        {actions.includes("password_change") && (left.includes("password_change") ? <PasswordStep rules={passwordRules} onDone={() => done("password_change")} /> : <div className="row muted"><CheckCircle2 {...I} />Password changed</div>)}
        {actions.includes("mfa_setup") && (left.includes("mfa_setup") ? <MfaStep onDone={() => done("mfa_setup")} /> : <div className="row muted"><CheckCircle2 {...I} />Two-factor authentication is on</div>)}
        <button className="btn btn-ghost" style={{ justifySelf: "start" }} onClick={() => void signOut()}><LogOut {...I} />Sign out</button>
      </div>
    </main>
  );
}

function PasswordStep({ rules, onDone }: { rules: string[]; onDone: () => void }) {
  const [f, setF] = useState({ current: "", next: "", confirm: "" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <form className="admin-card" onSubmit={async (e) => {
      e.preventDefault(); setError(null);
      if (f.next !== f.confirm) { setError("The new passwords do not match"); return; }
      setBusy(true);
      try { await api("me/password", { body: { current: f.current, next: f.next } }); onDone(); } catch (err) { setError(errText(err)); } finally { setBusy(false); }
    }}>
      <div className="row"><KeyRound {...I} />Choose a new password</div>
      <ul className="muted" style={{ margin: 0, paddingLeft: 18, fontSize: 11.5 }}>{rules.map((r) => <li key={r}>{r}</li>)}</ul>
      <label>Current password<input className="input" type="password" autoComplete="current-password" required value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} /></label>
      <label>New password<input className="input" type="password" autoComplete="new-password" required value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} /></label>
      <label>Confirm new password<input className="input" type="password" autoComplete="new-password" required value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} /></label>
      {error && <div className="error">{error}</div>}
      <button className="btn btn-primary" disabled={busy}>Change password</button>
    </form>
  );
}

function MfaStep({ onDone }: { onDone: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="admin-card">
      <div className="row"><Smartphone {...I} />Turn on two-factor authentication</div>
      {!setup ? (
        <>
          <div className="muted" style={{ fontSize: 11.5 }}>You will need an authenticator app such as Google Authenticator, Microsoft Authenticator or 1Password. Each time you sign in, you enter a 6-digit code from the app.</div>
          <button className="btn btn-primary" onClick={() => void api<{ secret: string; uri: string }>("me/mfa/setup", { method: "POST" }).then(setSetup, (e) => setError(errText(e)))}><ShieldCheck {...I} />Start set-up</button>
        </>
      ) : (
        <form style={{ display: "grid", gap: 8 }} onSubmit={async (e) => {
          e.preventDefault(); setError(null);
          try { await api("me/mfa/confirm", { body: { code } }); onDone(); } catch (err) { setError(errText(err)); }
        }}>
          <div className="muted" style={{ fontSize: 11.5 }}>Add this key to your authenticator app (or open the link on your phone), then enter the 6-digit code it shows.</div>
          <code style={{ wordBreak: "break-all" }}>{setup.secret}</code>
          <a href={setup.uri}>Open in authenticator app</a>
          <input className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required placeholder="123456" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
          <button className="btn btn-primary">Verify and turn on</button>
        </form>
      )}
      {error && <div className="error">{error}</div>}
    </div>
  );
}
