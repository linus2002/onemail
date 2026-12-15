"use client";
/**
 * The one place the browser formats and reads dates. Configured from the
 * person's Language & region preferences (configureRegion is called when
 * preferences load or change); every component formats through these helpers
 * instead of toLocaleString, so the chosen time zone applies everywhere.
 */
import * as t from "../lib/time";
import { language, setLanguage } from "./i18n";

type RegionPrefs = { timeZone: string; locale: string; dateOrder: "auto" | "dmy" | "mdy" | "ymd"; weekStart: "auto" | "0" | "1" | "6"; language?: string };
export const deviceTimeZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } };

let region: t.Region = { timeZone: deviceTimeZone(), locale: undefined, hour12: true, dateOrder: "auto" };
/** The person's own zone (Settings → Language & region, else the device's), whatever the calendar is viewed in. */
let homeZone = region.timeZone;
/** Calendar → "View in another time zone": a temporary zone over the person's setting (null = none). */
let zoneOverride: string | null = null;
export function overrideZone(tz: string | null) {
  zoneOverride = tz && t.isValidTimeZone(tz) ? tz : null;
  // Back to "(yours)": the person's own zone straight away, not at the next preferences update.
  region = { ...region, timeZone: zoneOverride ?? homeZone };
}
let weekStartDay = t.localeWeekStart(undefined);

export function configureRegion(p: { region?: RegionPrefs; reading?: { time24h?: boolean } } | null | undefined) {
  const r = p?.region;
  setLanguage(r?.language ?? "auto");
  // Dates follow the chosen format, else a chosen interface language, else the browser.
  const locale = r && r.locale !== "auto" ? r.locale : r?.language && r.language !== "auto" ? language() : undefined;
  homeZone = r && r.timeZone !== "auto" && t.isValidTimeZone(r.timeZone) ? r.timeZone : deviceTimeZone();
  region = {
    timeZone: zoneOverride ?? homeZone,
    locale, hour12: !(p?.reading?.time24h ?? false), dateOrder: r?.dateOrder ?? "auto",
  };
  weekStartDay = r && r.weekStart !== "auto" ? Number(r.weekStart) : t.localeWeekStart(locale);
}

export const zone = () => region.timeZone;
/** The person's own zone, even while the calendar shows another one: what new events and booking pages are kept in. */
export const ownZone = () => homeZone;
export const regionNow = () => region;
export const weekStart = () => weekStartDay;

/** Format a date (Date, ISO string or ms) in the chosen zone and formats. */
export const fmt = (d: Date | string | number | null | undefined, style: t.DateStyle = "dateTime") => (d === null || d === undefined || d === "" ? "" : t.formatDate(d, style, region));

/** Message-list style: time today, weekday this week, date otherwise. */
export function fmtSmart(d: Date | string): string {
  const date = new Date(d);
  const now = new Date();
  if (t.dayKey(date, region.timeZone) === t.dayKey(now, region.timeZone)) return fmt(date, "time");
  if (Math.abs(now.getTime() - date.getTime()) < 6 * 86400_000) return `${fmt(date, "weekdayShort")} ${fmt(date, "time")}`;
  return fmt(date, "dateLong");
}

/** Days between the calendar dates of two instants in the chosen zone (0 = same day). */
export function dayDiff(a: Date, b: Date): number {
  const k = (d: Date) => { const w = t.wallOf(d, region.timeZone); return Date.UTC(w.y, w.mo - 1, w.d) / 86400_000; };
  return Math.round(k(a) - k(b));
}

export const toInput = (d: Date | string, withTime = true) => t.toInputValue(new Date(d), region.timeZone, withTime);
export const fromInput = (v: string) => t.fromInputValue(v, region.timeZone);
export const dayKey = (d: Date) => t.dayKey(d, region.timeZone);

/**
 * Calendar layout helpers. The grid does its arithmetic on browser-local Date
 * objects; these convert between real instants and "wall dates" whose local
 * fields equal the clock in the chosen zone.
 */
export function toWallDate(d: Date | string): Date {
  const w = t.wallOf(new Date(d), region.timeZone);
  return new Date(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
}
export function fromWallDate(w: Date): Date {
  return t.fromWall(region.timeZone, w.getFullYear(), w.getMonth() + 1, w.getDate(), w.getHours(), w.getMinutes(), w.getSeconds());
}
export const offsetLabel = (tz: string) => t.offsetLabel(tz);

/** "9 AM" / "09" style hour label in the chosen language and clock. */
export const hourLabel = (h: number) => new Intl.DateTimeFormat(region.locale, { hour: region.hour12 ? "numeric" : "2-digit", hourCycle: region.hour12 ? "h12" : "h23", timeZone: "UTC" }).format(Date.UTC(2000, 0, 1, h));

/** A number in the chosen language's format (1,234.5 / 1.234,5 …). */
export const num = (n: number) => new Intl.NumberFormat(region.locale).format(n);
