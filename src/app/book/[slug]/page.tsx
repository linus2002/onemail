"use client";
import { use, useEffect, useMemo, useState } from "react";
import { api, ApiError } from "@/client/api";
import { Logo } from "@/client/Logo";
import { useLanguage, useT } from "@/client/i18n";

type Info = { title: string; description: string; owner: string; durationMinutes: number; timezone: string; location: string; slots: string[] };

/** Public booking page: pick a free time with someone, give a name and email, done. */
export default function BookingPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = use(params);
  const t = useT();
  const lang = useLanguage(); // dates in the page's language, not the browser's
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Why the page couldn't load: it doesn't exist (404), or something else went wrong (retry). */
  const [loadError, setLoadError] = useState<{ notFound: boolean; message: string } | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [slot, setSlot] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", email: "", note: "" });
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  // Times are shown in the visitor's own zone.
  const zone = useMemo(() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } }, []);
  const load = () => api<Info>(`book/${encodeURIComponent(slug)}?days=21`).then(
    (r) => { setInfo(r); setLoadError(null); },
    (err) => {
      if (err instanceof ApiError && err.status === 404) setLoadError({ notFound: true, message: "This booking page doesn't exist or is turned off." });
      else setLoadError({ notFound: false, message: err instanceof ApiError && err.status < 500 ? err.message : "The booking page couldn't be loaded. Try again." });
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); }, [slug]);

  const dayKey = (iso: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
  const days = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const s of info?.slots ?? []) m.set(dayKey(s), [...(m.get(dayKey(s)) ?? []), s]);
    return [...m.entries()];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, zone]);
  const fmtDay = (k: string) => new Intl.DateTimeFormat(lang, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${k}T12:00:00Z`));
  const fmtTime = (iso: string) => new Intl.DateTimeFormat(lang, { hour: "numeric", minute: "2-digit", timeZone: zone }).format(new Date(iso));
  const fmtFull = (iso: string) => new Intl.DateTimeFormat(lang, { dateStyle: "full", timeStyle: "short", timeZone: zone }).format(new Date(iso));
  // The picked day, while it still has free times (another visitor may have taken its last one), else the first day.
  const shownDay = (day && days.some(([k]) => k === day) ? day : null) ?? days[0]?.[0] ?? null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!slot || busy) return;
    setBusy(true); setError(null);
    try {
      await api(`book/${encodeURIComponent(slug)}`, { body: { startsAt: slot, ...form } });
      setDone(slot);
    } catch (err) {
      setError(err instanceof ApiError ? t(err.message) : t("The booking didn't go through. Try again."));
      if (err instanceof ApiError && err.status === 409) { setSlot(null); void load(); }
    } finally { setBusy(false); }
  }

  return (
    <main className="auth-wrap">
      <div className="auth-card" style={{ maxWidth: 560 }}>
        <div className="brand"><Logo size={24} />Relaymail</div>
        {!info && !loadError && <div className="muted">{t("Loading…")}</div>}
        {!info && loadError?.notFound && <><h1>{t("Booking page not found")}</h1><div className="muted">{t(loadError.message)}</div></>}
        {!info && loadError && !loadError.notFound && (
          <>
            <h1>{t("Something went wrong")}</h1>
            {/* Kept in English (the first load runs while hydrating) and translated here. */}
            <div className="muted" role="alert">{t(loadError.message)}</div>
            <div><button type="button" className="btn" onClick={() => { setLoadError(null); void load(); }}>{t("Try again")}</button></div>
          </>
        )}
        {info && done && (
          <>
            <h1>{t("Check your email to confirm")}</h1>
            <div>{t("{title} with {owner}", { title: info.title, owner: info.owner })}</div>
            <div><strong>{fmtFull(done)}</strong></div>
            {info.location && <div className="muted">{info.location}</div>}
            <div className="muted">{t("We sent a link to {email}. The time is booked only once you open it and confirm, within 24 hours.", { email: form.email })}</div>
          </>
        )}
        {info && !done && (
          <>
            <h1>{info.title}</h1>
            <div className="muted">{t("With {owner} · {minutes} minutes", { owner: info.owner, minutes: info.durationMinutes })}{info.location ? ` · ${info.location}` : ""}</div>
            {info.description && <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{info.description}</p>}
            {!days.length && <div className="muted">{t("No free times in the next three weeks. Check back later.")}</div>}
            {days.length > 0 && !slot && (
              <>
                <div className="muted" style={{ fontSize: 12 }}>{t("Times are in your time zone ({zone}).", { zone })}</div>
                <div className="row" style={{ flexWrap: "wrap", gap: 6 }} role="group" aria-label={t("Day")}>
                  {days.map(([k]) => <button key={k} type="button" className={`btn${k === shownDay ? " btn-primary" : ""}`} aria-pressed={k === shownDay} onClick={() => setDay(k)}>{fmtDay(k)}</button>)}
                </div>
                <div className="row" style={{ flexWrap: "wrap", gap: 6 }} role="group" aria-label={t("Time")}>
                  {(days.find(([k]) => k === shownDay)?.[1] ?? []).map((s) => <button key={s} type="button" className="btn" onClick={() => setSlot(s)}>{fmtTime(s)}</button>)}
                </div>
              </>
            )}
            {slot && (
              <form onSubmit={submit} style={{ display: "grid", gap: 10 }}>
                <div><strong>{fmtFull(slot)}</strong> <button type="button" className="btn btn-ghost" onClick={() => setSlot(null)}>{t("Change")}</button></div>
                <label>{t("Your name")}<input className="input" required maxLength={120} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} autoFocus /></label>
                <label>{t("Email address")}<input className="input" type="email" required maxLength={254} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
                <label>{t("Anything to share before the meeting? (optional)")}<textarea className="input" rows={3} maxLength={2000} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
                <div className="muted" style={{ fontSize: 12 }}>{t("We'll email you a link to confirm the booking.")}</div>
                <button className="btn btn-primary" disabled={busy}>{busy ? t("Booking…") : t("Book this time")}</button>
              </form>
            )}
            {error && <div className="error" role="alert">{error}</div>}
          </>
        )}
      </div>
    </main>
  );
}
