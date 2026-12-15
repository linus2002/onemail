"use client";
import { use, useEffect, useMemo, useState } from "react";
import { api, ApiError } from "@/client/api";
import { Logo } from "@/client/Logo";
import { useLanguage, useT } from "@/client/i18n";

type Preview = { title: string; owner: string; location: string; timezone: string; name: string; email: string; startsAt: string; endsAt: string };

/**
 * The link from the booking confirmation email. Opening it shows the request; the visitor presses Confirm
 * (so mail scanners that open links don't book anything), and only then is the time booked.
 */
export default function ConfirmBookingPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  const { slug } = use(params);
  const sp = use(searchParams);
  const token = typeof sp.token === "string" ? sp.token : "";
  const t = useT();
  const lang = useLanguage(); // dates in the page's language, not the browser's
  const [info, setInfo] = useState<Preview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const zone = useMemo(() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } }, []);
  const fmtFull = (iso: string) => new Intl.DateTimeFormat(lang, { dateStyle: "full", timeStyle: "short", timeZone: zone }).format(new Date(iso));

  const load = () => {
    if (!token) { setLoadError("This confirmation link isn't complete. Open it again from the email."); return; }
    setLoadError(null);
    api<Preview>(`book/${encodeURIComponent(slug)}/confirm?token=${encodeURIComponent(token)}`).then(setInfo,
      (err) => setLoadError(err instanceof ApiError && err.status < 500 ? err.message : "The booking couldn't be loaded. Try again."));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [slug, token]);

  async function confirm() {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await api(`book/${encodeURIComponent(slug)}/confirm`, { body: { token } });
      setDone(true);
    } catch (err) {
      setError(err instanceof ApiError ? t(err.message) : t("The booking didn't go through. Try again."));
    } finally { setBusy(false); }
  }

  return (
    <main className="auth-wrap">
      <div className="auth-card" style={{ maxWidth: 560 }}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!info && !loadError && <div className="muted">{t("Loading…")}</div>}
        {!info && loadError && (
          <>
            <h1>{t("Couldn't open this booking")}</h1>
            {/* Set while hydrating (still English): translated here. */}
            <div className="muted" role="alert">{t(loadError)}</div>
            <div className="row" style={{ gap: 8 }}>
              <button type="button" className="btn" onClick={load}>{t("Try again")}</button>
              <a className="btn btn-ghost" href={`/book/${encodeURIComponent(slug)}`}>{t("Back to the booking page")}</a>
            </div>
          </>
        )}
        {info && done && (
          <>
            <h1>{t("You're booked")}</h1>
            <div>{t("{title} with {owner}", { title: info.title, owner: info.owner })}</div>
            <div><strong>{fmtFull(info.startsAt)}</strong></div>
            {info.location && <div className="muted">{info.location}</div>}
            <div className="muted">{t("An invitation is on its way to {email}.", { email: info.email })}</div>
          </>
        )}
        {info && !done && (
          <>
            <h1>{t("Confirm your booking")}</h1>
            <div>{t("{title} with {owner}", { title: info.title, owner: info.owner })}</div>
            <div><strong>{fmtFull(info.startsAt)}</strong></div>
            <div className="muted" style={{ fontSize: 12 }}>{t("Times are in your time zone ({zone}).", { zone })}</div>
            {info.location && <div className="muted">{info.location}</div>}
            <div className="muted">{info.name} · {info.email}</div>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void confirm()}>{busy ? t("Booking…") : t("Confirm booking")}</button>
            {error && <div className="error" role="alert">{error}</div>}
            {error && <a className="btn btn-ghost" href={`/book/${encodeURIComponent(slug)}`}>{t("Back to the booking page")}</a>}
          </>
        )}
      </div>
    </main>
  );
}
