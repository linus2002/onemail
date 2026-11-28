/**
 * Time-zone and regional formatting helpers shared by the server and the
 * browser. Built only on Intl (no tz database shipped): offsets come from
 * Intl.DateTimeFormat, which knows every IANA zone and its DST rules.
 *
 * Terms: an "instant" is a Date (a point in time). A "wall time" is what a
 * clock on the wall shows in a zone: year, month (1-12), day, hour, minute.
 */

export type Wall = { y: number; mo: number; d: number; h: number; mi: number; s: number; dow: number };

const partsCache = new Map<string, Intl.DateTimeFormat>();
function partsFormatter(timeZone: string) {
  let f = partsCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", weekday: "short" });
    partsCache.set(timeZone, f);
  }
  return f;
}
const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}
export function isValidLocale(tag: string): boolean {
  if (!tag || tag.length > 35) return false;
  try { return Intl.getCanonicalLocales(tag).length === 1; } catch { return false; }
}

/** Wall time of an instant in a zone. */
export function wallOf(date: Date, timeZone: string): Wall {
  const p: Record<string, string> = {};
  for (const x of partsFormatter(timeZone).formatToParts(date)) p[x.type] = x.value;
  return { y: +p.year!, mo: +p.month!, d: +p.day!, h: +p.hour! % 24, mi: +p.minute!, s: +p.second!, dow: DOW[p.weekday!] ?? 0 };
}

/** Offset of the zone from UTC at an instant, in minutes (e.g. +120 for Berlin in summer). */
export function offsetMinutes(date: Date, timeZone: string): number {
  const w = wallOf(date, timeZone);
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60_000);
}

/**
 * The instant at which a zone's clock shows the given wall time. Times that
 * don't exist (skipped by a spring-forward change) move forward by the gap;
 * repeated times (fall-back) resolve to the first occurrence.
 */
export function fromWall(timeZone: string, y: number, mo: number, d: number, h = 0, mi = 0, s = 0): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const o1 = offsetMinutes(new Date(guess), timeZone);
  let t = guess - o1 * 60_000;
  const o2 = offsetMinutes(new Date(t), timeZone);
  if (o2 !== o1) {
    const t2 = guess - o2 * 60_000;
    const w = wallOf(new Date(t2), timeZone);
    t = w.h === h && w.mi === mi ? Math.min(t, t2) : Math.max(t, t2);
  }
  return new Date(t);
}

export const pad2 = (n: number) => String(n).padStart(2, "0");
/** "YYYY-MM-DD" of an instant in a zone. */
export function dayKey(date: Date, timeZone: string): string {
  const w = wallOf(date, timeZone);
  return `${w.y}-${pad2(w.mo)}-${pad2(w.d)}`;
}
/** Value for <input type="datetime-local"> showing the instant in a zone. */
export function toInputValue(date: Date, timeZone: string, withTime = true): string {
  const w = wallOf(date, timeZone);
  const day = `${w.y}-${pad2(w.mo)}-${pad2(w.d)}`;
  return withTime ? `${day}T${pad2(w.h)}:${pad2(w.mi)}` : day;
}
/** Instant for an <input type="datetime-local"> or type="date" value, read in a zone. */
export function fromInputValue(v: string, timeZone: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(v);
  if (!m) return null;
  return fromWall(timeZone, +m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0));
}
/** Add whole days to a wall date (keeps the clock time across DST changes). */
export function addWallDays(date: Date, days: number, timeZone: string): Date {
  const w = wallOf(date, timeZone);
  const t = new Date(Date.UTC(w.y, w.mo - 1, w.d + days));
  return fromWall(timeZone, t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), w.h, w.mi, w.s);
}

// ---------------------------------------------------------------- formatting
export type Region = { timeZone: string; locale?: string; hour12: boolean; dateOrder: "auto" | "dmy" | "mdy" | "ymd" };
export type DateStyle = "date" | "dateLong" | "time" | "dateTime" | "dateTimeLong" | "weekday" | "weekdayShort" | "monthYear" | "dayMonth" | "full";

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(r: Region, opts: Intl.DateTimeFormatOptions) {
  const key = JSON.stringify([r.locale, r.timeZone, opts]);
  let f = fmtCache.get(key);
  if (!f) { f = new Intl.DateTimeFormat(r.locale, { timeZone: r.timeZone, ...opts }); fmtCache.set(key, f); }
  return f;
}

function numericDate(date: Date, r: Region): string {
  if (r.dateOrder === "auto") return formatter(r, { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
  const w = wallOf(date, r.timeZone);
  const [d, m, y] = [pad2(w.d), pad2(w.mo), String(w.y)];
  return r.dateOrder === "dmy" ? `${d}/${m}/${y}` : r.dateOrder === "mdy" ? `${m}/${d}/${y}` : `${y}-${m}-${d}`;
}

export function formatDate(date: Date | string | number, style: DateStyle, r: Region): string {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return "";
  // Explicit hour cycles: 24-hour clocks show 00:05 (never 0:05 or 24:05); 12-hour clocks 12:05 AM.
  const time = (): Intl.DateTimeFormatOptions => (r.hour12 ? { hour: "numeric", minute: "2-digit", hourCycle: "h12" } : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  switch (style) {
    case "date": return numericDate(d, r);
    case "dateLong": return formatter(r, { year: "numeric", month: "short", day: "numeric" }).format(d);
    case "time": return formatter(r, time()).format(d);
    case "dateTime": return `${numericDate(d, r)} ${formatter(r, time()).format(d)}`;
    case "dateTimeLong": return formatter(r, { year: "numeric", month: "short", day: "numeric", ...time() }).format(d);
    case "weekday": return formatter(r, { weekday: "long" }).format(d);
    case "weekdayShort": return formatter(r, { weekday: "short" }).format(d);
    case "monthYear": return formatter(r, { month: "long", year: "numeric" }).format(d);
    case "dayMonth": return formatter(r, { month: "short", day: "numeric" }).format(d);
    case "full": return formatter(r, { weekday: "long", year: "numeric", month: "long", day: "numeric", ...time(), timeZoneName: "short" }).format(d);
  }
}

/** First day of the week for a locale (0 = Sunday), using Intl.Locale weekInfo where the runtime has it. */
export function localeWeekStart(locale: string | undefined): number {
  try {
    const loc = new Intl.Locale(locale ?? Intl.DateTimeFormat().resolvedOptions().locale) as Intl.Locale & { weekInfo?: { firstDay: number }; getWeekInfo?: () => { firstDay: number } };
    const first = loc.getWeekInfo?.().firstDay ?? loc.weekInfo?.firstDay;
    if (first) return first % 7; // weekInfo uses 1 = Monday … 7 = Sunday
  } catch { /* fall through */ }
  return /^(en-US|en-CA|ja|ko|zh|he|pt-BR|en-PH|hi)/.test(locale ?? "") ? 0 : 1;
}

/** "UTC+05:30" style label for a zone at an instant. */
export function offsetLabel(timeZone: string, at = new Date()): string {
  const o = offsetMinutes(at, timeZone);
  const sign = o < 0 ? "−" : "+";
  const a = Math.abs(o);
  return `UTC${sign}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}
