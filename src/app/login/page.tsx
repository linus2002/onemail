"use client";
import { useEffect, useState } from "react";
import { KeyRound, Mail } from "lucide-react";
import { api, ApiError } from "@/client/api";

/** Same-site paths only. */
const safeReturnTo = (p: string | null) => (p && /^\/(?![/\\])/.test(p) && !p.startsWith("/api/") ? p : "/mail");

export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"password" | "mfa" | "sso">("password");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [returnTo, setReturnTo] = useState("/mail");

  // Coming back from the identity provider: a two-factor step, or an error to show.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setReturnTo(safeReturnTo(q.get("returnTo")));
    if (q.get("mfa") === "1") setStep("mfa");
    const ssoError = q.get("sso_error");
    if (ssoError) { setStep("sso"); setError(ssoError.slice(0, 300)); }
    if (q.has("mfa") || q.has("sso_error")) window.history.replaceState(null, "", "/login");
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    if (step === "sso") {
      // A full-page navigation: the server sets a cookie and redirects to the identity provider.
      window.location.href = `/api/auth/sso/start?email=${encodeURIComponent(email)}&returnTo=${encodeURIComponent(returnTo)}`;
      return; // stays busy while the page changes
    }
    try {
      if (step === "password") {
        const r = await api<{ status: string }>("auth/login", { body: { email, password } });
        if (r.status === "mfa_required") { setStep("mfa"); return; }
      } else {
        await api("auth/mfa", { body: { code } });
      }
      window.location.href = returnTo;
    } catch (err) {
      // The organization requires single sign-on: offer it straight away.
      if (err instanceof ApiError && (err.details as { sso?: boolean } | undefined)?.sso) { setStep("sso"); setPassword(""); }
      setError(err instanceof ApiError ? err.message : "Sign-in failed");
    } finally {
      setBusy(false);
    }
  }

  const switchTo = (s: "password" | "sso") => { setStep(s); setError(null); };

  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand"><Mail size={25} strokeWidth={1.5} />Mail</div>
        <h1>{step === "sso" ? "Sign in with single sign-on" : "Sign in to Relaymail"}</h1>
        {step === "password" && (
          <>
            <label>Email address<input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus /></label>
            <label>Password<input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <a href="/forgot-password" style={{ justifySelf: "end", fontSize: 12, marginTop: -8 }}>Forgot password?</a>
          </>
        )}
        {step === "sso" && (
          <label>Work email address
            <input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
            <span className="muted" style={{ fontSize: 12 }}>You'll continue to your organization's sign-in page.</span>
          </label>
        )}
        {step === "mfa" && (
          <label>Verification code from your authenticator app
            <input className="input" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
          </label>
        )}
        {error && <div className="error" role="alert">{error}</div>}
        <button className="btn btn-primary" disabled={busy} type="submit">
          {busy ? (step === "sso" ? "Continuing…" : "Signing in…") : step === "password" ? "Sign in" : step === "sso" ? "Continue" : "Verify"}
        </button>
        {step === "password" && <button type="button" className="btn" onClick={() => switchTo("sso")}><KeyRound size={15} strokeWidth={1.6} />Sign in with single sign-on</button>}
        {step === "sso" && <button type="button" className="btn" onClick={() => switchTo("password")}>Sign in with a password instead</button>}
        <div className="muted">New organization? <a href="/signup">Create an account</a></div>
      </form>
    </main>
  );
}
