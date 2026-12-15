"use client";
import { use, useEffect, useState } from "react";
import { api, ApiError } from "@/client/api";
import { Logo } from "@/client/Logo";
import { useLanguage, useT } from "@/client/i18n";

type View = {
  state: "ok" | "passcode" | "expired" | "revoked"; from: string | null; subject: string; sentAt: string | null; expiresAt: string | null; recipient: string;
  html?: string | null; text?: string | null; attachments?: { filename: string; sizeBytes: number }[];
};

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'">`;
const frameDoc = (html: string) => `<!doctype html><html><head><meta charset="utf-8">${CSP}<style>body{font:14px/1.5 system-ui,sans-serif;margin:0;user-select:none;-webkit-user-select:none;word-wrap:break-word}@media print{body{display:none}}</style></head><body>${html}</body></html>`;

/** Confidential message viewer: read it here, no forward / download / print. */
export default function SecureMessagePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = use(params);
  const t = useT();
  const lang = useLanguage();
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * Why the message couldn't be loaded: the link isn't valid (404), or something else went wrong (retry). Kept as the
   * English text and translated when shown: the first load runs while hydrating, when the language is still English.
   */
  const [loadError, setLoadError] = useState<{ notFound: boolean; message: string } | null>(null);
  const [access, setAccess] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = async (proof: string | null) => {
    let res: Response;
    try { res = await fetch(`/api/secure/${encodeURIComponent(token)}`, { headers: proof ? { "X-Secure-Access": proof } : {}, credentials: "omit" }); }
    catch { setLoadError({ notFound: false, message: "The message couldn't be loaded. Check your connection and try again." }); return; }
    if (res.status === 404 || res.status === 410) { setLoadError({ notFound: true, message: "This link isn't valid." }); return; }
    if (res.status === 429) { setLoadError({ notFound: false, message: "Too many attempts. Wait a few minutes, then try again." }); return; }
    if (!res.ok) { setLoadError({ notFound: false, message: "The message couldn't be loaded. Try again." }); return; }
    try { setView(await res.json() as View); setLoadError(null); }
    catch { setLoadError({ notFound: false, message: "The message couldn't be loaded. Try again." }); }
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(null); }, [token]);

  const send = async () => {
    setBusy(true); setError(null);
    try { const r = await api<{ sentTo: string }>(`secure/${encodeURIComponent(token)}/code`, { method: "POST" }); setSentTo(r.sentTo); }
    catch (e) { setError(e instanceof ApiError ? t(e.message) : t("Couldn't send the code")); } finally { setBusy(false); }
  };
  const verify = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null); setLoadError(null);
    try { const r = await api<{ access: string }>(`secure/${encodeURIComponent(token)}/verify`, { body: { code } }); setAccess(r.access); await load(r.access); }
    catch (err) { setError(err instanceof ApiError ? t(err.message) : t("That code isn't right")); } finally { setBusy(false); }
  };
  const when = (iso: string | null) => (iso ? new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) : "");

  return (
    <main className="auth-wrap" style={{ alignItems: "start" }}>
      <div className="auth-card" style={{ maxWidth: 760, width: "100%", userSelect: "none" }} onCopy={(e) => e.preventDefault()} onContextMenu={(e) => e.preventDefault()}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!view && !loadError && <div className="muted">{t("Loading…")}</div>}
        {!view && loadError?.notFound && <><h1>{t("Message not available")}</h1><div className="muted">{t(loadError.message)}</div></>}
        {!view && loadError && !loadError.notFound && (
          <>
            <h1>{t("Something went wrong")}</h1>
            <div className="muted" role="alert">{t(loadError.message)}</div>
            <div><button type="button" className="btn" onClick={() => { setLoadError(null); void load(access); }}>{t("Try again")}</button></div>
          </>
        )}
        {view && view.state === "expired" && <><h1>{t("This message has expired")}</h1><div className="muted">{t("{from} set it to be readable until {time}.", { from: view.from ?? "", time: when(view.expiresAt) })}</div></>}
        {view && view.state === "revoked" && <><h1>{t("Access was removed")}</h1><div className="muted">{t("{from} took back access to this message.", { from: view.from ?? "" })}</div></>}
        {view && view.state === "passcode" && (
          <>
            <h1>{t("Confidential message")}</h1>
            <div className="muted">{t("From {from}. To read it, confirm a one-time code sent to {email}.", { from: view.from ?? "", email: view.recipient })}</div>
            {!sentTo ? <button className="btn btn-primary" disabled={busy} onClick={() => void send()}>{t("Send me a code")}</button> : (
              <form onSubmit={verify} style={{ display: "grid", gap: 8 }}>
                <label>{t("Code sent to {email}", { email: sentTo })}<input className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6} required value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} autoFocus /></label>
                <div className="row"><button className="btn btn-primary" disabled={busy}>{t("Continue")}</button><button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void send()}>{t("Send a new code")}</button></div>
              </form>
            )}
            {error && <div className="error" role="alert">{error}</div>}
            {/* The code was right but the message itself didn't load (network, server, rate limit): say so, with a retry. */}
            {access && loadError && !error && (
              <div className="row" style={{ alignItems: "center" }}>
                <div className="error" role="alert">{t(loadError.message)}</div>
                <button type="button" className="btn" disabled={busy} onClick={() => { setLoadError(null); void load(access); }}>{t("Try again")}</button>
              </div>
            )}
          </>
        )}
        {view && view.state === "ok" && (
          <>
            <h1 style={{ marginBottom: 0 }}>{view.subject || t("(no subject)")}</h1>
            <div className="muted" style={{ fontSize: 12.5 }}>{t("From {from} · {time}", { from: view.from ?? "", time: when(view.sentAt) })}</div>
            <div className="banner" style={{ fontSize: 12.5 }}>{t("Confidential: readable until {time}. It can't be forwarded, downloaded or printed (screenshots can't be prevented).", { time: when(view.expiresAt) })}</div>
            {view.html
              ? <iframe title={t("Message")} sandbox="" srcDoc={frameDoc(view.html)} style={{ width: "100%", minHeight: 360, border: 0 }} />
              : <pre style={{ whiteSpace: "pre-wrap", font: "inherit", margin: 0 }}>{view.text}</pre>}
            {(view.attachments?.length ?? 0) > 0 && <div className="muted" style={{ fontSize: 12 }}>{t("Attachments, kept with the message and not downloadable: {names}", { names: view.attachments!.map((a) => a.filename).join(", ") })}</div>}
          </>
        )}
      </div>
    </main>
  );
}
