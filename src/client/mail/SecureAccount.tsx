"use client";
import { clearOfflineMail } from "../pwa";
import { useEffect, useState } from "react";
import { clearAllHistory } from "./search-history";
import { CheckCircle2, Fingerprint, KeyRound, LogOut, ShieldCheck, Smartphone } from "lucide-react";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { addPasskey, deviceName, errText as mfaErrText, RecoveryCodes, TotpKey } from "./TwoFactor";
import { t as tr } from "../i18n";
import { api } from "../api";
import { PasswordStrength } from "../PasswordStrength";
import { askPassword, errText } from "../apps/dialogs";
import { Logo } from "@/client/Logo";

type Action = "password_change" | "mfa_setup";
const I = { size: 16, strokeWidth: 1.6 } as const;

/**
 * Shown instead of the app when the organization's security policy requires
 * the user to change their password and/or set up two-factor authentication.
 */
export default function SecureAccount({ actions, passwordRules }: { actions: Action[]; passwordRules: string[] }) {
  const [left, setLeft] = useState<Action[]>(actions);
  const done = (a: Action) => setLeft((l) => l.filter((x) => x !== a));
  const signOut = async () => { clearAllHistory(); await clearOfflineMail(); await api("auth/logout", { method: "POST" }).catch(() => undefined); window.location.href = "/login"; };

  return (
    <main className="auth-wrap">
      <div className="auth-card" style={{ maxWidth: 480 }}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        <h1>{tr("Secure your account")}</h1>
        {left.length > 0 ? (
          <div className="muted">{left.length === 1 ? tr("Your organization's security policy asks you to finish this step before you continue.") : tr("Your organization's security policy asks you to finish these steps before you continue.")}</div>
        ) : (
          <>
            <div className="row"><CheckCircle2 size={20} strokeWidth={1.6} color="#16a34a" />{tr("Your account meets your organization's security policy.")}</div>
            <button className="btn btn-primary" onClick={() => { window.location.href = "/mail"; }}>{tr("Continue to Relaymail")}</button>
          </>
        )}
        {actions.includes("password_change") && (left.includes("password_change") ? <PasswordStep rules={passwordRules} onDone={() => done("password_change")} /> : <div className="row muted"><CheckCircle2 {...I} />{tr("Password changed")}</div>)}
        {actions.includes("mfa_setup") && (left.includes("mfa_setup") ? <MfaStep onDone={() => done("mfa_setup")} /> : <div className="row muted"><CheckCircle2 {...I} />{tr("Two-factor authentication is on")}</div>)}
        <button className="btn btn-ghost" style={{ justifySelf: "start" }} onClick={() => void signOut()}><LogOut {...I} />{tr("Sign out")}</button>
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
      if (f.next !== f.confirm) { setError(tr("The new passwords do not match")); return; }
      setBusy(true);
      try { await api("me/password", { body: { current: f.current, next: f.next } }); onDone(); } catch (err) { setError(errText(err)); } finally { setBusy(false); }
    }}>
      <div className="row"><KeyRound {...I} />{tr("Choose a new password")}</div>
      <ul className="muted" style={{ margin: 0, paddingLeft: 18, fontSize: 11.5 }}>{rules.map((r) => <li key={r}>{r}</li>)}</ul>
      <label>{tr("Current password")}<input className="input" type="password" autoComplete="current-password" required value={f.current} onChange={(e) => setF({ ...f, current: e.target.value })} /></label>
      <label>{tr("New password")}<input className="input" type="password" autoComplete="new-password" required value={f.next} onChange={(e) => setF({ ...f, next: e.target.value })} /></label>
      <PasswordStrength password={f.next} />
      <label>{tr("Confirm new password")}<input className="input" type="password" autoComplete="new-password" required value={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.value })} /></label>
      {error && <div className="error">{error}</div>}
      <button className="btn btn-primary" disabled={busy}>{tr("Change password")}</button>
    </form>
  );
}

function MfaStep({ onDone }: { onDone: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  // Accounts made by single sign-on have no password: they aren't asked for one (the server doesn't want it then).
  // Until the answer comes (or if it fails) it is asked for, as the server may need it.
  const [passwordRequired, setPasswordRequired] = useState(true);
  useEffect(() => { void api<{ passwordRequired: boolean }>("me/security").then((r) => setPasswordRequired(r.passwordRequired), () => undefined); }, []);
  const confirmPassword = async (): Promise<string | undefined | null> => (passwordRequired ? askPassword(tr("Your password"), { title: "Confirm it's you", ok: "Continue" }) : undefined);
  const finish = (r: { recoveryCodes?: string[] }) => { if (r.recoveryCodes?.length) setCodes(r.recoveryCodes); else onDone(); };
  if (codes) return <div className="admin-card"><div className="row"><KeyRound {...I} />{tr("Save your recovery codes")}</div><RecoveryCodes codes={codes} onDone={onDone} /></div>;
  return (
    <div className="admin-card">
      <div className="row"><ShieldCheck {...I} />{tr("Turn on two-factor authentication")}</div>
      {!setup ? (
        <>
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("Choose how you'll confirm it's you after your password. A passkey uses your fingerprint, face, screen lock or a security key. An authenticator app (Google Authenticator, Microsoft Authenticator, 1Password…) shows a 6-digit code.")}</div>
          {typeof window !== "undefined" && browserSupportsWebAuthn() && (
            <button className="btn btn-primary" disabled={busy} onClick={async () => {
              setError(null);
              const password = await confirmPassword();
              if (password === null) return;
              setBusy(true);
              try { finish(await addPasskey(deviceName(navigator.userAgent), password)); } catch (err) { setError(mfaErrText(err)); } finally { setBusy(false); }
            }}><Fingerprint {...I} />{busy ? tr("Waiting for your device…") : tr("Use a passkey or security key")}</button>
          )}
          <button className="btn" disabled={busy} onClick={async () => {
            if (busy) return;
            setError(null);
            // The server asks for the password too (as for a passkey) unless the sign-in was moments ago.
            const password = await confirmPassword();
            if (password === null) return;
            setBusy(true);
            try { setSetup(await api<{ secret: string; uri: string }>("me/mfa/setup", { body: password === undefined ? {} : { password } })); }
            catch (e) { setError(errText(e)); }
            finally { setBusy(false); }
          }}><Smartphone {...I} />{tr("Use an authenticator app")}</button>
        </>
      ) : (
        <form style={{ display: "grid", gap: 8 }} onSubmit={async (e) => {
          e.preventDefault(); setError(null);
          try { finish(await api<{ recoveryCodes?: string[] }>("me/mfa/confirm", { body: { code } })); } catch (err) { setError(errText(err)); }
        }}>
          <div className="muted" style={{ fontSize: 11.5 }}>{tr("Scan this QR code with your authenticator app (or enter the key), then enter the 6-digit code it shows:")}</div>
          <TotpKey secret={setup.secret} uri={setup.uri} />
          <input className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required placeholder="123456" aria-label={tr("6-digit code")} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} />
          <button className="btn btn-primary">{tr("Verify and turn on")}</button>
        </form>
      )}
      {error && <div className="error">{error}</div>}
    </div>
  );
}
