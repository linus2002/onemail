"use client";
import { use, useEffect, useState } from "react";
import { api, ApiError } from "@/client/api";
import { PasswordStrength } from "@/client/PasswordStrength";
import { Logo } from "@/client/Logo";

type Info = { state: "valid"; email: string; expiresAt: string; passwordRules: string[]; twoFactor: boolean } | { state: "invalid" | "used" | "expired" };

export default function ResetPasswordPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const [info, setInfo] = useState<Info | null>(null);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<Info>(`auth/password/reset/${encodeURIComponent(token)}`).then(setInfo, () => setInfo({ state: "invalid" })); }, [token]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pw !== pw2) return setError("The passwords do not match");
    setBusy(true); setError(null);
    try { await api("auth/password/reset", { body: { token, password: pw } }); setDone(true); }
    catch (err) { setError(err instanceof ApiError ? err.message : "Could not reset the password"); }
    finally { setBusy(false); }
  }

  const twoFactor = info?.state === "valid" && info.twoFactor;
  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!info && <div className="muted">Checking your link…</div>}
        {done && (
          <>
            <h1>Password changed</h1>
            <div className="muted">You&apos;ve been signed out on all devices. Sign in with your new password{twoFactor ? " and your authenticator code" : ""}.</div>
            <a className="btn btn-primary" href="/login">Sign in</a>
          </>
        )}
        {!done && info && info.state !== "valid" && (
          <>
            <h1>{info.state === "expired" ? "This link has expired" : info.state === "used" ? "This link was already used" : "This link isn't valid"}</h1>
            <div className="muted">Reset links work once and expire after an hour. If you asked more than once, only the newest link works.</div>
            <a className="btn btn-primary" href="/forgot-password">Get a new link</a>
          </>
        )}
        {!done && info?.state === "valid" && (
          <>
            <h1>Choose a new password</h1>
            <div className="muted">For <strong style={{ color: "var(--fg)" }}>{info.email}</strong></div>
            <label>New password<input className="input" type="password" autoComplete="new-password" required value={pw} onChange={(e) => setPw(e.target.value)} autoFocus /></label>
            <PasswordStrength password={pw} />
            <label>Confirm new password<input className="input" type="password" autoComplete="new-password" required value={pw2} onChange={(e) => setPw2(e.target.value)} /></label>
            {info.passwordRules.length > 0 && <ul className="muted" style={{ margin: 0, paddingLeft: 18, fontSize: 11.5 }}>{info.passwordRules.map((r) => <li key={r}>{r}</li>)}</ul>}
            {error && <div className="error" role="alert">{error}</div>}
            <button className="btn btn-primary" disabled={busy}>{busy ? "Saving…" : "Change password"}</button>
            <div className="muted" style={{ fontSize: 11.5 }}>This signs you out on every device.{info.twoFactor ? " Two-factor authentication stays on." : ""}</div>
          </>
        )}
      </form>
    </main>
  );
}
