"use client";
import { use, useEffect, useState } from "react";
import { api, ApiError } from "@/client/api";
import { PasswordStrength } from "@/client/PasswordStrength";
import { Logo } from "@/client/Logo";
import { useLanguage, useT } from "@/client/i18n";
import { formatDate } from "@/lib/time";

type Info = { orgName: string; address: string; displayName: string; state: "valid" | "used" | "expired"; expiresAt: string; passwordRules?: string[] };

export default function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const t = useT();
  const lang = useLanguage();
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  // Couldn't load (offline, server error): a link that may well be fine, so offer to try again.
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<Info>(`invite/${encodeURIComponent(token)}`).then((r) => { setInfo(r); setName(r.displayName); setLoadFailed(false); },
      (e) => { if (e instanceof ApiError && e.status === 404) setNotFound(true); else setLoadFailed(true); });
  }, [token, attempt]);

  async function accept(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (pw !== pw2) return setError(t("The passwords don't match."));
    setBusy(true); setError(null);
    try {
      await api(`invite/${encodeURIComponent(token)}/accept`, { body: { password: pw, displayName: name } });
      // Leaving for the mailbox: the button stays disabled, so a second click can't use the invitation twice.
      window.location.href = "/mail";
    } catch (err) { setError(err instanceof ApiError ? t(err.message) : t("Could not accept the invitation")); setBusy(false); }
  }

  // The organization's rules (older servers don't send them: fall back to the general minimum).
  const rules = info?.passwordRules ?? [];
  const minLength = Number(rules.map((r) => /^At least (\d+) characters$/.exec(r)?.[1]).find(Boolean) ?? 8);
  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={accept}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!info && !notFound && !loadFailed && <div className="muted">{t("Loading invitation…")}</div>}
        {!info && !notFound && loadFailed && <><h1>{t("Couldn't load the invitation")}</h1><div className="muted" role="alert">{t("Check your connection and try again.")}</div>
          <button type="button" className="btn btn-primary" onClick={() => { setLoadFailed(false); setAttempt((n) => n + 1); }}>{t("Try again")}</button></>}
        {!info && notFound && <><h1>{t("Invitation not found")}</h1><div className="muted">{t("This invitation link is not valid. Ask your administrator to send a new one.")}</div><div className="muted">{t("Already have an account?")} <a href="/login">{t("Sign in")}</a></div></>}
        {info && info.state !== "valid" && <><h1>{info.state === "used" ? t("Invitation already used") : t("Invitation expired")}</h1>
          <div className="muted">{info.state === "used" ? t("This account has already been set up.") : t("Ask your administrator for a new invitation.")} <a href="/login">{t("Go to sign in")}</a></div></>}
        {info && info.state === "valid" && (
          <>
            <h1>{t("Join {org}", { org: info.orgName })}</h1>
            <div className="muted">{withBold(t("Your email address will be {address}", { address: "\u0000" }), info.address)}</div>
            <label>{t("Your name")}<input className="input" required value={name} onChange={(e) => setName(e.target.value)} /></label>
            {/* For password managers: the account the new password belongs to. */}
            <input type="email" name="username" autoComplete="username" value={info.address} readOnly hidden />
            <label>{t("Choose a password")}<input className="input" type="password" autoComplete="new-password" minLength={minLength} required value={pw} onChange={(e) => setPw(e.target.value)} autoFocus /></label>
            <PasswordStrength password={pw} />
            <label>{t("Confirm password")}<input className="input" type="password" autoComplete="new-password" minLength={minLength} required value={pw2} onChange={(e) => setPw2(e.target.value)} /></label>
            {rules.length > 0 && <ul className="muted" style={{ margin: 0, paddingLeft: 18, fontSize: 11.5 }} aria-label={t("Password requirements")}>{rules.map((r) => { const n = /^At least (\d+) characters$/.exec(r)?.[1]; return <li key={r}>{n ? t("At least {n} characters", { n }) : t(r)}</li>; })}</ul>}
            {error && <div className="error" role="alert">{error}</div>}
            <button className="btn btn-primary" disabled={busy}>{busy ? t("Setting up…") : t("Accept invitation")}</button>
            <div className="muted" style={{ fontSize: 11.5 }}>{t("This link expires {date}.", { date: formatDate(info.expiresAt, "dateLong", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: lang, hour12: false, dateOrder: "auto" }) })}</div>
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
