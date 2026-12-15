"use client";
import { useEffect, useState } from "react";
import { browserSupportsWebAuthn, startAuthentication, WebAuthnError } from "@simplewebauthn/browser";
import { Fingerprint, KeyRound } from "lucide-react";
import { api, ApiError } from "@/client/api";
import { Logo } from "@/client/Logo";
import { useT } from "@/client/i18n";
import { safeReturnTo } from "../../lib/safe-return";


type Methods = { totp: boolean; passkey: boolean; recoveryCode: boolean };
type Step = "password" | "mfa" | "sso";

/** The sign-in form; page.tsx sends people who are already signed in straight to Mail. */
/**
 * The server's single sign-on error codes (SSO_ERROR_CODES in src/server/sso/routes.ts; copied, since server code
 * isn't imported here) and what each says. An unknown or missing code gets the generic message.
 */
const SSO_ERRORS: Record<string, string> = {
  email_required: "Enter your email address",
  not_configured: "Single sign-on isn't set up for this email address. Sign in with your password.",
  sso_off: "Single sign-on isn't turned on for this organization",
  expired: "Your sign-in took too long or was started in another browser. Try again.",
  response_invalid: "Single sign-on failed: the identity provider's response couldn't be verified. Try again, or contact your administrator.",
  no_email: "The identity provider didn't send an email address",
  foreign_domain: "This email address isn't on one of your organization's domains.",
  other_org: "This account can't sign in with your organization's single sign-on.",
  no_account: "You don't have an account yet. Ask your administrator to add you.",
  address_taken: "This address is used by a shared mailbox, alias or group, so it can't be a person's account.",
  suspended: "This account is suspended. Contact your administrator.",
  ip_blocked: "You can't sign in from this network.",
  logout_failed: "Single sign-out failed",
  generic: "Single sign-on failed. Try again, or contact your administrator.",
};

export default function LoginForm() {
  const t = useT();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<Step>("password");
  const [methods, setMethods] = useState<Methods | null>(null);
  const [useRecovery, setUseRecovery] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [returnTo, setReturnTo] = useState("/mail");
  // Adding another account: the accounts already signed in here, to go back to.
  const [signedIn, setSignedIn] = useState<{ userId: string; email: string; displayName: string; active: boolean }[]>([]);
  useEffect(() => { void api<typeof signedIn>("auth/accounts").then(setSignedIn, () => undefined); }, []);
  const back = signedIn.find((a) => !a.active);
  // Known only in the browser (checked after the page loads, so server and browser render the same first).
  const [canPasskey, setCanPasskey] = useState(false);
  useEffect(() => setCanPasskey(browserSupportsWebAuthn()), []);
  const passkeys = methods?.passkey && typeof window !== "undefined" && browserSupportsWebAuthn();

  const toMfa = (m: Methods) => { setMethods(m); setUseRecovery(false); setCode(""); setStep("mfa"); };
  const restart = (message: string) => { setStep("password"); setMethods(null); setPassword(""); setCode(""); setError(message); };
  /** A cancelled or expired sign-in can't continue: start again from the password. */
  const handle = (err: unknown) => {
    if (err instanceof ApiError && err.status === 401 && /sign in again/i.test(err.message)) { restart(err.message); return; }
    if (err instanceof WebAuthnError || (err instanceof Error && err.name === "NotAllowedError")) { setError(t("Cancelled, or that passkey isn't available here. Try again or use another way.")); return; }
    setError(err instanceof ApiError ? err.message : t("Sign-in failed"));
  };

  // Coming back from the identity provider: a two-factor step, or an error to show.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setReturnTo(safeReturnTo(q.get("returnTo")));
    if (q.get("mfa") === "1") void api<Methods>("auth/mfa/methods").then(toMfa, handle);
    const ssoError = q.get("sso_error");
    // Only a known code picks the message, never text from the address: anyone can send a link to
    // /login?sso_error=<anything>, and that text must not appear as if this site said it.
    // Kept in English and translated when shown (below): this runs while hydrating, when the language is still English.
    if (ssoError) { setStep("sso"); setError(Object.hasOwn(SSO_ERRORS, ssoError) ? SSO_ERRORS[ssoError]! : SSO_ERRORS.generic!); }
    if (q.has("mfa") || q.has("sso_error")) window.history.replaceState(null, "", "/login");
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    let leaving = false; // signed in: the button stays busy while the next page loads
    try {
      if (step === "password") {
        const r = await api<{ status: string; methods?: Methods }>("auth/login", { body: { email, password } });
        if (r.status === "mfa_required") { toMfa(r.methods ?? { totp: true, passkey: false, recoveryCode: false }); return; }
      } else {
        await api("auth/mfa", { body: useRecovery ? { recoveryCode: code } : { code } });
      }
      leaving = true;
      window.location.href = returnTo;
    } catch (err) {
      // The organization requires single sign-on: offer it straight away.
      if (err instanceof ApiError && (err.details as { sso?: boolean } | undefined)?.sso) { setStep("sso"); setPassword(""); }
      handle(err);
    } finally {
      if (!leaving) setBusy(false);
    }
  }

  /** Passwordless: any passkey saved for this site; no email or password. */
  async function signInWithPasskey() {
    setBusy(true);
    setError(null);
    try {
      const optionsJSON = await api<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("auth/passkey/options", { method: "POST" });
      const response = await startAuthentication({ optionsJSON });
      await api("auth/passkey", { body: { response } });
      window.location.href = returnTo;
    } catch (err) {
      if (err instanceof ApiError && (err.details as { sso?: boolean } | undefined)?.sso) setStep("sso");
      handle(err);
      setBusy(false);
    }
  }

  async function withPasskey() {
    setBusy(true);
    setError(null);
    try {
      const optionsJSON = await api<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("auth/mfa/passkey/options", { method: "POST" });
      const response = await startAuthentication({ optionsJSON });
      await api("auth/mfa/passkey", { body: { response } });
      window.location.href = returnTo;
    } catch (err) {
      handle(err);
      setBusy(false);
    }
  }

  const switchTo = (s: "password" | "sso") => { setStep(s); setError(null); };
  const showCode = step === "mfa" && (useRecovery || methods?.totp);

  return (
    <main className="auth-wrap">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        <h1>{t(step === "sso" ? "Sign in with single sign-on" : step === "mfa" ? "Confirm it's you" : back ? "Add another account" : "Sign in to Relaymail")}</h1>
        {step === "password" && (
          <>
            <label>{t("Email address")}<input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus /></label>
            <label>{t("Password")}<input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <a href="/forgot-password" style={{ justifySelf: "end", fontSize: 12, marginTop: -8 }}>{t("Forgot password?")}</a>
          </>
        )}
        {step === "sso" && (
          <label>{t("Work email address")}
            <input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
            <span className="muted" style={{ fontSize: 12 }}>{t("You'll continue to your organization's sign-in page.")}</span>
          </label>
        )}
        {step === "mfa" && passkeys && !useRecovery && (
          <button type="button" className={`btn${methods?.totp ? "" : " btn-primary"}`} disabled={busy} onClick={() => void withPasskey()} autoFocus={!methods?.totp}>
            <Fingerprint size={16} strokeWidth={1.6} />{t("Use your passkey or security key")}
          </button>
        )}
        {step === "mfa" && methods?.passkey && !passkeys && !methods.totp && !useRecovery && (
          <div className="muted">{t("This browser can't use passkeys. Sign in on a device that can, or use a recovery code.")}</div>
        )}
        {showCode && (useRecovery ? (
          <label>{t("Recovery code")}
            <input className="input" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="xxxxx-xxxxx" required maxLength={40} value={code} onChange={(e) => setCode(e.target.value)} autoFocus />
            <span className="muted" style={{ fontSize: 12 }}>{t("One of the codes you saved when you turned on two-factor. Each works once.")}</span>
          </label>
        ) : (
          <label>{t(passkeys ? "Or enter the code from your authenticator app" : "Verification code from your authenticator app")}
            <input className="input" inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus />
          </label>
        ))}
        {/* t() again: a message set while hydrating is still English (others are translated already, and stay as they are). */}
        {error && <div className="error" role="alert">{t(error)}</div>}
        {(step !== "mfa" || showCode) && (
          <button className="btn btn-primary" disabled={busy} type="submit">
            {t(busy ? (step === "sso" ? "Continuing…" : "Signing in…") : step === "password" ? "Sign in" : step === "sso" ? "Continue" : "Verify")}
          </button>
        )}
        {step === "mfa" && methods?.recoveryCode && (
          <button type="button" className="btn btn-ghost" onClick={() => { setUseRecovery(!useRecovery); setCode(""); setError(null); }}>
            {t(useRecovery ? "Use your passkey or authenticator app instead" : "Lost your device? Use a recovery code")}
          </button>
        )}
        {step === "mfa" && <button type="button" className="btn btn-ghost" onClick={() => { void api("auth/logout", { method: "POST" }).catch(() => undefined); restart(""); setError(null); }}>{t("Cancel and start over")}</button>}
        {step === "password" && canPasskey && (
          <button type="button" className="btn" disabled={busy} onClick={() => void signInWithPasskey()}><Fingerprint size={15} strokeWidth={1.6} />{t("Sign in with a passkey")}</button>
        )}
        {step === "password" && <button type="button" className="btn" onClick={() => switchTo("sso")}><KeyRound size={15} strokeWidth={1.6} />{t("Sign in with single sign-on")}</button>}
        {step === "sso" && <button type="button" className="btn" onClick={() => switchTo("password")}>{t("Sign in with a password instead")}</button>}
        {back && step !== "mfa" && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void api("auth/accounts/switch", { body: { userId: null } }).then(() => { window.location.href = "/mail"; }, handle)}>
            {t("Cancel and go back to {name} ({email})", { name: back.displayName, email: back.email })}
          </button>
        )}
        {step !== "mfa" && <div className="muted">{t("New organization?")} <a href="/signup">{t("Create an account")}</a></div>}
      </form>
    </main>
  );
}
