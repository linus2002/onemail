"use client";
/**
 * Two-factor authentication in the app: authenticator app, passkeys and security keys, recovery codes.
 * Used by Settings → Security & sessions and by the "Secure your account" screen.
 */
import { useCallback, useEffect, useState } from "react";
import { browserSupportsWebAuthn, startRegistration, WebAuthnError } from "@simplewebauthn/browser";
import { Copy, Download, Fingerprint, KeyRound, Pencil, ShieldCheck, Smartphone, Trash2 } from "lucide-react";
import { api, ApiError } from "../api";
import { Modal, useToast, LoadingMail } from "./ui";
import { fmt as fmtDate } from "../time";
import { askConfirm, askPassword, askPrompt, errText as serverErrText } from "../apps/dialogs";
import { t as tr } from "../i18n";
import { offerSignInAgain } from "./with-password";

const I = { size: 16, strokeWidth: 1.6 } as const;
export const errText = (e: unknown) =>
  e instanceof WebAuthnError || (e instanceof Error && e.name === "NotAllowedError") ? "Cancelled, or the passkey wasn't available. Try again." : e instanceof ApiError ? serverErrText(e) : String((e as Error)?.message ?? e);

export interface MfaStatus {
  enabled: boolean; totp: boolean; recoveryCodesLeft: number; required: boolean; passwordRequired: boolean;
  passkeys: { id: string; name: string; deviceType: string; backedUp: boolean; createdAt: string; lastUsedAt: string | null }[];
}

/** A short name for the device a passkey is being added on, e.g. "Chrome on Windows". */
export function deviceName(ua: string | null | undefined): string {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari"
    : /bishnoi|relaymail|imap|thunderbird|outlook/i.test(ua) ? ua.split(/[\s/]/)[0]! : "Browser";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

/** Registers a passkey or security key on this device. Returns recovery codes when it was the first two-factor method. */
export async function addPasskey(name: string, password: string | undefined): Promise<{ recoveryCodes?: string[] }> {
  const optionsJSON = await api<Parameters<typeof startRegistration>[0]["optionsJSON"]>("me/passkeys/options", { body: { password } });
  const response = await startRegistration({ optionsJSON });
  return api<{ recoveryCodes?: string[] }>("me/passkeys", { body: { name, response } });
}

/**
 * The authenticator app key: a QR code to scan (made here, from the otpauth: link; nothing is sent anywhere),
 * the key as text to copy or type, and the link itself for a phone that has the app.
 */
export function TotpKey({ secret, uri }: { secret: string; uri: string }) {
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let live = true;
    void import("qrcode").then((m) => ((m as unknown as { default?: typeof m }).default ?? m).toDataURL(uri, { margin: 1, width: 192, errorCorrectionLevel: "M", color: { dark: "#000000", light: "#ffffff" } }))
      .then((url) => { if (live) setQr(url); }, () => undefined); // no QR code: the key below still works
    return () => { live = false; };
  }, [uri]);
  return (
    <div className="totp-key">
      {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL made on this page, nothing to optimize */}
      {qr && <img src={qr} width={192} height={192} alt={tr("QR code for your authenticator app. If you can't scan it, enter the key shown next to it.")} />}
      <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
        <div className="muted" style={{ fontSize: 11.5 }}>{tr("Can't scan it? Enter this key in the app:")}</div>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <code style={{ wordBreak: "break-all" }}>{secret}</code>
          <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(secret).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, () => undefined)}>
            <Copy {...I} />{copied ? tr("Copied") : tr("Copy key")}
          </button>
        </div>
        <a href={uri}>{tr("Open in authenticator app")}</a>
      </div>
    </div>
  );
}

/** Shown once: the codes are not stored readably anywhere. */
export function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const toast = useToast();
  const text = `Bishnoi recovery codes (${new Date().toLocaleDateString()})\nEach code works once. Keep them somewhere safe.\n\n${codes.join("\n")}\n`;
  const [saved, setSaved] = useState(false);
  return (
    <div style={{ display: "grid", gap: 10, maxWidth: 420 }}>
      <div className="muted" style={{ fontSize: 12 }}>{tr("If you lose your phone or security key, sign in with one of these codes instead. Each works once. This is the only time they are shown, so save them now.")}</div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px 18px", fontFamily: "monospace", fontSize: 14, padding: "10px 14px", background: "var(--bg-soft)", borderRadius: 8 }}>
        {codes.map((c) => <span key={c}>{c}</span>)}
      </div>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button type="button" className="btn" onClick={() => void navigator.clipboard.writeText(text).then(() => { setSaved(true); toast({ text: tr("Copied") }); }, () => toast({ text: tr("Couldn't copy; select the codes and copy them yourself") }))}><Copy {...I} />{tr("Copy")}</button>
        <button type="button" className="btn" onClick={() => {
          const a = document.createElement("a");
          a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
          a.download = "bishnoi-recovery-codes.txt";
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
          setSaved(true);
        }}><Download {...I} />{tr("Download")}</button>
      </div>
      <label className="row" style={{ display: "flex" }}><input type="checkbox" className="check" checked={saved} onChange={(e) => setSaved(e.target.checked)} />{tr("I saved these codes")}</label>
      <button type="button" className="btn btn-primary" disabled={!saved} onClick={onDone}>{tr("Done")}</button>
    </div>
  );
}

function PasswordModal({ title, text, confirm, danger, onSubmit, onClose }: { title: string; text: string; confirm: string; danger?: boolean; onSubmit: (password: string) => Promise<void>; onClose: () => void }) {
  const [pw, setPw] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={title} onClose={onClose}>
      <form style={{ display: "grid", gap: 10 }} onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setError(null);
        try { await onSubmit(pw); } catch (err) { setError(errText(err)); } finally { setBusy(false); }
      }}>
        <div className="muted">{text}</div>
        <label className="muted">{tr("Password")}<input className="input" type="password" autoComplete="current-password" autoFocus required value={pw} onChange={(e) => setPw(e.target.value)} /></label>
        {error && <div className="error">{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button>
          <button className={`btn ${danger ? "btn-danger" : "btn-primary"}`} disabled={busy}>{confirm}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Settings → Security & sessions: everything about two-factor. */
export function TwoFactorSettings() {
  const toast = useToast();
  const [st, setSt] = useState<MfaStatus | null>(null);
  const [totpSetup, setTotpSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [confirmAction, setConfirmAction] = useState<null | { title: string; text: string; confirm: string; danger?: boolean; run: (pw: string | undefined) => Promise<unknown>; ok: string }>(null);
  const [busy, setBusy] = useState(false);
  const webauthn = typeof window !== "undefined" && browserSupportsWebAuthn();
  const load = useCallback(() => { void api<MfaStatus>("me/security").then(setSt, (e) => toast({ text: errText(e), kind: "error" })); }, [toast]);
  useEffect(load, [load]);
  if (!st) return <LoadingMail compact />;

  const withCodes = (r: { recoveryCodes?: string[] }) => { if (r.recoveryCodes?.length) setCodes(r.recoveryCodes); };
  /** Accounts without a password need a recent sign-in for these changes: offered right away, else the error is shown. */
  const fail = (e: unknown) => { void offerSignInAgain(e).then((handled) => { if (!handled) toast({ text: errText(e), kind: "error" }); }); };
  /** Asks for the password only when the account has one (accounts made by single sign-on don't). */
  const guarded = async (a: NonNullable<typeof confirmAction>) => {
    if (st.passwordRequired) { setConfirmAction(a); return; }
    if (!await askConfirm(a.text, { title: a.title, ok: a.confirm, danger: a.danger })) return;
    void a.run(undefined).then(() => { toast({ text: a.ok }); load(); }, fail);
  };
  const lastOne = (st.totp ? 1 : 0) + st.passkeys.length === 1;
  const lastWarning = lastOne ? ` ${st.required ? tr("Your organization requires two-factor, so add another method first.") : tr("This is your last method: two-factor turns off and your recovery codes stop working.")}` : "";

  const onAddPasskey = async () => {
    const name = await askPrompt(tr("Name this passkey or security key"), deviceName(navigator.userAgent));
    if (!name?.trim()) return;
    // Accounts made by single sign-on have no password to ask for (the server doesn't want one then).
    const password = st.passwordRequired ? await askPassword(tr("Your password"), { title: "Confirm it's you", ok: "Continue" }) : undefined;
    if (password === null) return;
    setBusy(true);
    try { withCodes(await addPasskey(name.trim(), password)); toast({ text: tr("Passkey added") }); load(); } catch (e) { fail(e); } finally { setBusy(false); }
  };

  return (
    <div style={{ display: "grid", gap: 14, maxWidth: 560 }}>
      <div className="row" style={{ gap: 8 }}>
        <ShieldCheck {...I} color={st.enabled ? "#16a34a" : undefined} />
        <span>{st.enabled ? tr("Two-factor authentication is on.") : tr("Two-factor authentication is off.")}</span>
        {st.required && <span className="muted">{tr("Required by your organization.")}</span>}
      </div>
      {!st.passwordRequired && <div className="muted" style={{ fontSize: 12 }}>{tr("You sign in with single sign-on, so changes here need a recent sign-in: within 10 minutes of signing in.")}</div>}
      {!st.enabled && <div className="muted" style={{ fontSize: 12 }}>{tr("Add a passkey or an authenticator app. Then signing in needs your password and that second step, so a stolen password alone isn't enough.")}</div>}

      {/* passkeys and security keys */}
      <div className="admin-card" style={{ margin: 0 }}>
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <strong className="row" style={{ gap: 6 }}><Fingerprint {...I} />{tr("Passkeys and security keys")}</strong>
          {webauthn ? <button className="btn" disabled={busy} onClick={() => void onAddPasskey()}>{busy ? tr("Waiting for your device…") : tr("Add a passkey")}</button>
            : <span className="muted" style={{ fontSize: 12 }}>{tr("This browser can't use passkeys")}</span>}
        </div>
        <div className="muted" style={{ fontSize: 12 }}>{tr("Use your fingerprint, face, screen lock or a USB/NFC security key. Nothing to type, and it can't be phished. A passkey also signs you in on its own: choose “Sign in with a passkey” on the sign-in page, no password needed.")}</div>
        {st.passkeys.length === 0 ? <div className="muted" style={{ fontSize: 12 }}>{tr("None added.")}</div> : (
          <table className="table"><tbody>
            {st.passkeys.map((p) => (
              <tr key={p.id}>
                <td>{p.name}<div className="muted" style={{ fontSize: 11.5 }}>{p.deviceType === "multiDevice" ? tr("Synced passkey") : tr("Security key or single-device passkey")} · {tr("added {date}", { date: fmtDate(p.createdAt) })} · {p.lastUsedAt ? tr("last used {date}", { date: fmtDate(p.lastUsedAt) }) : tr("not used yet")}</div></td>
                <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                  <button className="icon-btn sm" title={tr("Rename")} aria-label={tr("Rename")} onClick={async () => { const name = await askPrompt(tr("Name"), p.name); if (name?.trim()) void api(`me/passkeys/${p.id}`, { method: "PATCH", body: { name } }).then(load, (e) => toast({ text: errText(e), kind: "error" })); }}><Pencil size={15} /></button>
                  <button className="icon-btn sm" title={tr("Remove")} aria-label={tr("Remove")} onClick={() => guarded({ title: tr("Remove “{name}”", { name: p.name }), text: `${tr("You won't be able to sign in with it any more.")}${lastWarning}`, confirm: tr("Remove"), danger: true, ok: tr("Passkey removed"),
                    run: (password) => api(`me/passkeys/${p.id}`, { method: "DELETE", body: { password } }) })}><Trash2 size={15} /></button>
                </td>
              </tr>
            ))}
          </tbody></table>
        )}
      </div>

      {/* authenticator app */}
      <div className="admin-card" style={{ margin: 0 }}>
        <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
          <strong className="row" style={{ gap: 6 }}><Smartphone {...I} />{tr("Authenticator app")}</strong>
          {st.totp ? <button className="btn btn-danger" onClick={() => guarded({ title: tr("Remove the authenticator app"), text: `${tr("Codes from the app will no longer be accepted.")}${lastWarning}`, confirm: tr("Remove"), danger: true, ok: tr("Authenticator app removed"),
              run: (password) => api("me/mfa/disable", { body: { password } }) })}>{tr("Remove")}</button>
            : !totpSetup && <button className="btn" disabled={busy} onClick={async () => {
              if (busy) return;
              // Like adding a passkey: a stolen session alone can't plant an authenticator of its own. Accounts made by
              // single sign-on have no password, and aren't asked for one.
              const password = st.passwordRequired ? await askPassword(tr("Your password"), { title: "Confirm it's you", ok: "Continue" }) : undefined;
              if (password === null) return;
              setBusy(true);
              try { setTotpSetup(await api<{ secret: string; uri: string }>("me/mfa/setup", { body: password === undefined ? {} : { password } })); }
              catch (e) { fail(e); }
              finally { setBusy(false); }
            }}>{tr("Set up")}</button>}
        </div>
        <div className="muted" style={{ fontSize: 12 }}>{st.totp ? tr("On. Enter the 6-digit code from the app when you sign in.") : tr("A 6-digit code from Google Authenticator, Microsoft Authenticator, 1Password or similar.")}</div>
        {totpSetup && (
          <form style={{ display: "grid", gap: 6 }} onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            setBusy(true);
            try { withCodes(await api<{ recoveryCodes?: string[] }>("me/mfa/confirm", { body: { code } })); setTotpSetup(null); setCode(""); toast({ text: tr("Authenticator app set up") }); load(); } catch (err) { toast({ text: errText(err), kind: "error" }); }
            finally { setBusy(false); }
          }}>
            <div>{tr("Scan this QR code with your authenticator app (or enter the key), then enter the 6-digit code it shows:")}</div>
            <TotpKey secret={totpSetup.secret} uri={totpSetup.uri} />
            <div className="row" style={{ flexWrap: "wrap" }}>
              <input className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder="123456" aria-label={tr("6-digit code")} style={{ maxWidth: 140 }} />
              <button className="btn btn-primary" disabled={busy}>{tr("Verify and turn on")}</button>
              <button type="button" className="btn" onClick={() => { setTotpSetup(null); setCode(""); }}>{tr("Cancel")}</button>
            </div>
          </form>
        )}
      </div>

      {/* recovery codes */}
      {st.enabled && (
        <div className="admin-card" style={{ margin: 0 }}>
          <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>
            <strong className="row" style={{ gap: 6 }}><KeyRound {...I} />{tr("Recovery codes")}</strong>
            <button className="btn" onClick={() => guarded({ title: tr("Make new recovery codes"), text: tr("Your current codes stop working and 10 new ones are shown once."), confirm: tr("Make new codes"), ok: tr("New recovery codes made"),
              run: async (password) => withCodes(await api<{ recoveryCodes: string[] }>("me/recovery-codes", { body: { password } })) })}>{st.recoveryCodesLeft ? tr("Make new codes") : tr("Make codes")}</button>
          </div>
          <div className={st.recoveryCodesLeft <= 3 ? "error" : "muted"} style={{ fontSize: 12 }}>
            {st.recoveryCodesLeft ? tr(st.recoveryCodesLeft === 1 ? "{n} unused code left." : "{n} unused codes left.", { n: st.recoveryCodesLeft }) : tr("You have no recovery codes.")}
            {st.recoveryCodesLeft <= 3 && ` ${tr("Make a new set so you can still sign in if you lose your device.")}`}
          </div>
        </div>
      )}

      {confirmAction && (
        <PasswordModal title={confirmAction.title} text={confirmAction.text} confirm={confirmAction.confirm} danger={confirmAction.danger} onClose={() => setConfirmAction(null)}
          onSubmit={async (pw) => { await confirmAction.run(pw); toast({ text: confirmAction.ok }); setConfirmAction(null); load(); }} />
      )}
      {codes && <Modal title={tr("Save your recovery codes")} onClose={() => undefined}><RecoveryCodes codes={codes} onDone={() => { setCodes(null); load(); }} /></Modal>}
    </div>
  );
}
