"use client";
import { useState } from "react";
import { Mail } from "lucide-react";
import { api, ApiError } from "@/client/api";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await api("auth/password/forgot", { body: { email } }); setSent(true); }
    catch (err) { setError(err instanceof ApiError ? err.message : "Something went wrong. Try again."); }
    finally { setBusy(false); }
  }

  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand"><Mail size={25} strokeWidth={1.5} />Mail</div>
        {sent ? (
          <>
            <h1>Check your recovery email</h1>
            <div className="muted">If <strong style={{ color: "var(--fg)" }}>{email}</strong> has a confirmed recovery email, we&apos;ve sent it a link to choose a new password. The link works once and expires in 1 hour.</div>
            <div className="muted">Nothing after a few minutes? Check your spam folder, or ask your administrator for a reset link. Accounts without a confirmed recovery email can only be reset by an administrator.</div>
            <a className="btn" href="/login">Back to sign in</a>
          </>
        ) : (
          <>
            <h1>Reset your password</h1>
            <div className="muted">Enter your Relaymail address. We&apos;ll send a reset link to the recovery email you confirmed in Settings.</div>
            <label>Email address<input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus /></label>
            {error && <div className="error" role="alert">{error}</div>}
            <button className="btn btn-primary" disabled={busy}>{busy ? "Sending…" : "Send reset link"}</button>
            <div className="muted"><a href="/login">Back to sign in</a></div>
          </>
        )}
      </form>
    </main>
  );
}
