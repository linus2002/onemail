"use client";
import { useMemo, useState } from "react";
import { formatDate, isValidTimeZone, localeWeekStart, offsetLabel } from "../../lib/time";
import { deviceTimeZone } from "../time";
import type { Preferences } from "./types";
import { LANGUAGES, t } from "../i18n";

/** Formats people can pick: dates, times and numbers (the interface language is chosen separately). */
const LOCALES = ["en-US", "en-GB", "en-AU", "en-CA", "en-IN", "en-IE", "en-NZ", "en-ZA", "de-DE", "de-AT", "de-CH", "fr-FR", "fr-CA", "fr-BE", "es-ES", "es-MX", "es-AR", "it-IT", "pt-PT", "pt-BR", "nl-NL", "nl-BE",
  "sv-SE", "nb-NO", "da-DK", "fi-FI", "pl-PL", "cs-CZ", "hu-HU", "ro-RO", "el-GR", "tr-TR", "ru-RU", "uk-UA", "he-IL", "ar-SA", "hi-IN", "ta-IN", "bn-IN", "th-TH", "vi-VN", "id-ID", "ms-MY", "fil-PH",
  "ja-JP", "ko-KR", "zh-CN", "zh-TW", "zh-HK"];

function zones(): string[] {
  const all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  const list = all.length ? all : ["UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Asia/Kolkata", "Asia/Tokyo", "Australia/Sydney"];
  return list.includes("UTC") ? list : ["UTC", ...list];
}

export function LanguageRegion({ prefs, update, Row }: { prefs: Preferences; update: (patch: Record<string, unknown>) => Promise<void> | void; Row: (p: { label: string; children: React.ReactNode }) => React.ReactElement }) {
  const r = prefs.region;
  const device = deviceTimeZone();
  const [q, setQ] = useState("");
  const allZones = useMemo(zones, []);
  const names = useMemo(() => { try { return new Intl.DisplayNames(undefined, { type: "language" }); } catch { return null; } }, []);
  const label = (tag: string) => { const n = names?.of(tag); return n ? `${n} (${tag})` : tag; };
  const effectiveZone = r.timeZone === "auto" ? device : r.timeZone;
  const effectiveLocale = r.locale === "auto" ? undefined : r.locale;
  const sample = new Date();
  const region = { timeZone: effectiveZone, locale: effectiveLocale, hour12: !prefs.reading.time24h, dateOrder: r.dateOrder };
  const filtered = allZones.filter((z) => !q || z.toLowerCase().replace(/_/g, " ").includes(q.toLowerCase())).slice(0, 400);
  const weekdays = ["Sunday", "Monday", "Saturday"];
  const autoWeek = weekdays[[0, 1, 6].indexOf(localeWeekStart(effectiveLocale))] ?? "Monday";

  return (
    <>
      <h2>{t("Language & region")}</h2>
      <div className="muted">How dates, times and numbers are shown, and which time zone the times you type mean. Mail you send isn&apos;t affected: recipients see times in their own settings.</div>

      <Row label={t("Display language")}>
        <div style={{ display: "grid", gap: 4 }}>
          <select className="input" style={{ maxWidth: 360 }} aria-label={t("Display language")} value={r.language ?? "auto"} onChange={(e) => void update({ region: { language: e.target.value } })}>
            <option value="auto">{t("Same as my browser")}</option>
            {LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
          </select>
          <div className="muted" style={{ fontSize: 11.5 }}>{t("Menus, buttons and messages in Relaymail. Parts not translated yet are shown in English.")}</div>
        </div>
      </Row>

      <Row label="Time zone">
        <div style={{ display: "grid", gap: 6, maxWidth: 420 }}>
          <label className="row" style={{ display: "flex" }}><input type="radio" checked={r.timeZone === "auto"} onChange={() => void update({ region: { timeZone: "auto" } })} />Use my device&apos;s time zone ({device}, {offsetLabel(device)})</label>
          <label className="row" style={{ display: "flex" }}><input type="radio" checked={r.timeZone !== "auto"} onChange={() => void update({ region: { timeZone: device } })} />Always use a specific time zone</label>
          {r.timeZone !== "auto" && (
            <>
              <input className="input" placeholder="Search, e.g. Berlin or New York" value={q} onChange={(e) => setQ(e.target.value)} />
              <select className="input" size={6} value={r.timeZone} onChange={(e) => { if (isValidTimeZone(e.target.value)) void update({ region: { timeZone: e.target.value } }); }}>
                {!filtered.includes(r.timeZone) && <option value={r.timeZone}>{r.timeZone.replace(/_/g, " ")} ({offsetLabel(r.timeZone)})</option>}
                {filtered.map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")} ({offsetLabel(z)})</option>)}
              </select>
              {r.timeZone !== device && <div className="muted" style={{ fontSize: 11.5 }}>Your device is set to {device}. Times here use {r.timeZone}.</div>}
            </>
          )}
        </div>
      </Row>

      <Row label="Date and number format">
        <select className="input" style={{ maxWidth: 360 }} value={r.locale} onChange={(e) => void update({ region: { locale: e.target.value } })}>
          <option value="auto">Same as my browser</option>
          {LOCALES.map((l) => <option key={l} value={l}>{label(l)}</option>)}
        </select>
      </Row>
      <Row label="Short date order">
        <select className="input" style={{ maxWidth: 260 }} value={r.dateOrder} onChange={(e) => void update({ region: { dateOrder: e.target.value } })}>
          <option value="auto">From the format above ({formatDate(sample, "date", { ...region, dateOrder: "auto" })})</option>
          <option value="dmy">Day / month / year (31/12/2025)</option>
          <option value="mdy">Month / day / year (12/31/2025)</option>
          <option value="ymd">Year-month-day (2025-12-31)</option>
        </select>
      </Row>
      <Row label="Time format">
        <select className="input" style={{ maxWidth: 260 }} value={prefs.reading.time24h ? "24" : "12"} onChange={(e) => void update({ reading: { time24h: e.target.value === "24" } })}>
          <option value="12">12-hour (2:30 PM)</option><option value="24">24-hour (14:30)</option>
        </select>
      </Row>
      <Row label="Week starts on">
        <select className="input" style={{ maxWidth: 260 }} value={r.weekStart} onChange={(e) => void update({ region: { weekStart: e.target.value } })}>
          <option value="auto">From the format above ({autoWeek})</option><option value="1">Monday</option><option value="0">Sunday</option><option value="6">Saturday</option>
        </select>
      </Row>
      <Row label="Preview">
        <div style={{ display: "grid", gap: 2 }}>
          <div>{formatDate(sample, "full", region)}</div>
          <div className="muted" style={{ fontSize: 11.5 }}>{formatDate(sample, "dateTime", region)} · {new Intl.NumberFormat(effectiveLocale).format(1234567.89)}</div>
        </div>
      </Row>
      <div className="muted" style={{ fontSize: 11.5 }}>The interface itself is in English for now.</div>
    </>
  );
}
