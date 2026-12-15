"use client";
import { use, useEffect, useState } from "react";
import { api, ApiError } from "@/client/api";
import { PasswordStrength } from "@/client/PasswordStrength";
import { Logo } from "@/client/Logo";
import { useT } from "@/client/i18n";

type Info = { state: "valid"; email: string; expiresAt: string; passwordRules: string[]; twoFactor: boolean } | { state: "invalid" | "used" | "expired" };

export default function ResetPasswordPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const t = useT();
  const [info, setInfo] = useState<Info | null>(null);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  // Couldn't check the link (offline, server error): it may well be fine, so offer to try again instead of a new link
  // (asking for one would make this one stop working). Only "not found" means the link itself is bad.
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    api<Info>(`auth/password/reset/${encodeURIComponent(token)}`).then((r) => { setInfo(r); setLoadFailed(false); },
      (e) => { if (e instanceof ApiError && e.status === 404) setInfo({ state: "invalid" }); else setLoadFailed(true); });
  }, [token, attempt]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pw !== pw2) return setError(t("The passwords don't match."));
    setBusy(true); setError(null);
    try { await api("auth/password/reset", { body: { token, password: pw } }); setDone(true); }
    catch (err) { setError(err instanceof ApiError ? t(err.message) : t("Could not reset the password")); }
    finally { setBusy(false); }
  }

  const twoFactor = info?.state === "valid" && info.twoFactor;
  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!info && !loadFailed && <div className="muted">{t("Checking your link…")}</div>}
        {!info && loadFailed && <><h1>{t("Couldn't check your link")}</h1><div className="muted" role="alert">{t("Check your connection and try again.")}</div>
          <button type="button" className="btn btn-primary" onClick={() => { setLoadFailed(false); setAttempt((n) => n + 1); }}>{t("Try again")}</button>
          <div className="muted" style={{ fontSize: 11.5 }}>{t("Still not working? You can ask for a new link instead. Asking for one stops this link from working.")}</div>
          <a className="btn" href="/forgot-password">{t("Get a new link")}</a></>}
        {done && (
          <>
            <h1>{t("Password changed")}</h1>
            <div className="muted">{twoFactor ? t("You've been signed out on all devices. Sign in with your new password and your authenticator code.") : t("You've been signed out on all devices. Sign in with your new password.")}</div>
            <a className="btn btn-primary" href="/login">{t("Sign in")}</a>
          </>
        )}
        {!done && info && info.state !== "valid" && (
          <>
            <h1>{info.state === "expired" ? t("This link has expired") : info.state === "used" ? t("This link was already used") : t("This link isn't valid")}</h1>
            <div className="muted">{t("Reset links work once and expire after a while (an hour for a link you asked for, a day for one from your administrator). If you asked more than once, only the newest link works.")}</div>
            <a className="btn btn-primary" href="/forgot-password">{t("Get a new link")}</a>
          </>
        )}
        {!done && info?.state === "valid" && (
          <>
            <h1>{t("Choose a new password")}</h1>
            <div className="muted">{withBold(t("For {email}", { email: "\u0000" }), info.email)}</div>
            {/* For password managers: the account the new password belongs to. */}
            <input type="email" name="username" autoComplete="username" value={info.email} readOnly hidden />
            <label>{t("New password")}<input className="input" type="password" autoComplete="new-password" required value={pw} onChange={(e) => setPw(e.target.value)} autoFocus /></label>
            <PasswordStrength password={pw} />
            <label>{t("Confirm new password")}<input className="input" type="password" autoComplete="new-password" required value={pw2} onChange={(e) => setPw2(e.target.value)} /></label>
            {info.passwordRules.length > 0 && <ul className="muted" style={{ margin: 0, paddingLeft: 18, fontSize: 11.5 }}>{info.passwordRules.map((r) => { const n = /^At least (\d+) characters$/.exec(r)?.[1]; return <li key={r}>{n ? t("At least {n} characters", { n }) : t(r)}</li>; })}</ul>}
            {error && <div className="error" role="alert">{error}</div>}
            <button className="btn btn-primary" disabled={busy}>{busy ? t("Saving…") : t("Change password")}</button>
            <div className="muted" style={{ fontSize: 11.5 }}>{info.twoFactor ? t("This signs you out on every device. Two-factor authentication stays on.") : t("This signs you out on every device.")}</div>
          </>
        )}
      </form>
    </main>
  );
}

/** A translated sentence whose placeholder (filled with "\u0000") shows `value` in bold, wherever the language puts it. */
function withBold(text: string, value: string) {
  const [before, after = ""] = text.split("\u0000");
  return <>{before}<strong style={{ color: "var(--fg)" }}>{value}</strong>{after}</>;
}
