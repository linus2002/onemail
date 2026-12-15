"use client";
import { useState } from "react";
import { api, ApiError } from "@/client/api";
import { Logo } from "@/client/Logo";
import { useT } from "@/client/i18n";

export default function ForgotPasswordPage() {
  const t = useT();
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    try { await api("auth/password/forgot", { body: { email } }); setSent(true); }
    catch (err) { setError(err instanceof ApiError ? t(err.message) : t("Something went wrong. Try again.")); }
    finally { setBusy(false); }
  }

  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        {sent ? (
          <>
            <h1>{t("Check your recovery email")}</h1>
            <div className="muted">{t("If {email} has a confirmed recovery email, we've sent it a link to choose a new password. The link works once and expires in 1 hour.", { email })}</div>
            <div className="muted">{t("Nothing after a few minutes? Check your spam folder, or ask your administrator for a reset link. Accounts without a confirmed recovery email can only be reset by an administrator.")}</div>
            <a className="btn" href="/login">{t("Back to sign in")}</a>
          </>
        ) : (
          <>
            <h1>{t("Reset your password")}</h1>
            <div className="muted">{t("Enter your Relaymail address. We'll send a reset link to the recovery email you confirmed in Settings.")}</div>
            <label>{t("Email address")}<input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus /></label>
            {error && <div className="error" role="alert">{error}</div>}
            <button className="btn btn-primary" disabled={busy}>{busy ? t("Sending…") : t("Send reset link")}</button>
            <div className="muted"><a href="/login">{t("Back to sign in")}</a></div>
          </>
        )}
      </form>
    </main>
  );
}
