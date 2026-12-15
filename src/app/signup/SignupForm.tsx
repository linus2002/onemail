"use client";
import { useState } from "react";
import { api, ApiError } from "@/client/api";
import { PasswordStrength } from "@/client/PasswordStrength";
import { Logo } from "@/client/Logo";
import { useT } from "@/client/i18n";

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/i;

/** The sign-up form; page.tsx sends people who are already signed in straight to Mail. */
export default function SignupForm() {
  const t = useT();
  const [f, setF] = useState({ orgName: "", domain: "", localPart: "", displayName: "", password: "" });
  const [password2, setPassword2] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [touched, setTouched] = useState({ domain: false, password2: false });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value });
  const domain = f.domain.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
  const domainError = domain && !DOMAIN_RE.test(domain) ? t("Enter a domain name like example.com (letters, digits and hyphens, with at least one dot; no http:// or spaces).") : null;
  const mismatch = password2 !== "" && password2 !== f.password ? t("The passwords don't match.") : null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setTouched({ domain: true, password2: true });
    if (domainError) { setError(domainError); document.getElementById("signup-domain")?.focus(); return; }
    if (f.password !== password2) { setError(t("The passwords don't match.")); document.getElementById("signup-password2")?.focus(); return; }
    setBusy(true);
    setError(null);
    try {
      await api("auth/register", { body: { ...f, domain } });
      // Leaving for the mailbox: the button stays disabled, so a second click can't try to sign up again.
      window.location.href = "/mail";
    } catch (err) {
      setError(err instanceof ApiError ? t(err.message) : t("Sign-up failed. Check your connection and try again."));
      setBusy(false);
    }
  }

  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        <h1>{t("Create your organization")}</h1>
        <label>{t("Organization name")}<input className="input" required value={f.orgName} onChange={set("orgName")} autoFocus /></label>
        <label htmlFor="signup-domain">{t("Your domain")}</label>
        <input id="signup-domain" className="input" required placeholder="example.com" autoCapitalize="none" spellCheck={false} value={f.domain} onChange={set("domain")} onBlur={() => setTouched((t) => ({ ...t, domain: true }))}
          aria-invalid={Boolean(touched.domain && domainError)} aria-describedby={touched.domain && domainError ? "signup-domain-error" : undefined} style={{ marginTop: -6 }} />
        {touched.domain && domainError && <div id="signup-domain-error" className="error" style={{ fontSize: 12 }}>{domainError}</div>}
        <label>{t("Your name")}<input className="input" required value={f.displayName} onChange={set("displayName")} /></label>
        <label>{t("Email address")}
          <div className="row"><input className="input" required placeholder="you" value={f.localPart} onChange={set("localPart")} /><span className="muted">@{domain || "domain"}</span></div>
        </label>
        <label>{t("Password (at least 10 characters)")}<input className="input" type="password" autoComplete="new-password" minLength={10} required value={f.password} onChange={set("password")} /></label>
        <PasswordStrength password={f.password} personal={[f.localPart, f.displayName, f.orgName].filter(Boolean)} />
        <label htmlFor="signup-password2">{t("Confirm password")}</label>
        <input id="signup-password2" className="input" type="password" autoComplete="new-password" minLength={10} required value={password2} onChange={(e) => setPassword2(e.target.value)} onBlur={() => setTouched((t) => ({ ...t, password2: true }))}
          aria-invalid={Boolean(touched.password2 && mismatch)} aria-describedby={touched.password2 && mismatch ? "signup-password2-error" : undefined} style={{ marginTop: -6 }} />
        {touched.password2 && mismatch && <div id="signup-password2-error" className="error" style={{ fontSize: 12 }}>{mismatch}</div>}
        <p className="muted" style={{ margin: 0 }}>{t("Mail between accounts on this server works immediately. External mail arrives once your domain's MX record points to this server.")}</p>
        {error && <div className="error" role="alert">{error}</div>}
        <button className="btn btn-primary" disabled={busy} type="submit">{t(busy ? "Creating…" : "Create account")}</button>
        <div className="muted">{t("Already have an account?")} <a href="/login">{t("Sign in")}</a></div>
      </form>
    </main>
  );
}
