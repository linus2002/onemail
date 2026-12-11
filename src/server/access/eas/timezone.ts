/**
 * ActiveSync time zones (MS-ASDTYPE 2.6.4): Calendar:TimeZone is a base64 Windows TIME_ZONE_INFORMATION
 * structure (172 bytes): Bias, StandardName, StandardDate, StandardBias, DaylightName, DaylightDate, DaylightBias.
 * Bias is in minutes, UTC = local time + bias. The two dates are "day-in-month" rules (wYear 0, wMonth,
 * wDayOfWeek 0 = Sunday, wDay = week 1-4 or 5 for the last, wHour/wMinute local time before the change).
 *
 * Outgoing: built from the event's IANA zone, with its transitions this year found through Intl.
 * Incoming: matched against IANA zones by the same rules (the names the device sends first, then common
 * zones, then every zone); no match gives a fixed-offset zone when there's no daylight saving, else UTC.
 */
import { isValidTimeZone, offsetMinutes } from "../../../lib/time";
import { resolveTzid, WINDOWS_TIME_ZONES } from "../../apps/recurrence";

export type TzRule = { month: number; dow: number; week: number; hour: number; minute: number };
/** stdBias / dstBias: the full offsets as Windows biases (UTC = local + bias) in standard and daylight time. */
export type TzRules = { stdBias: number; dstBias: number; std: TzRule | null; dst: TzRule | null; stdName: string; dstName: string };

const SIZE = 172;
const DAY = 86_400_000, MIN = 60_000;

const daysIn = (y: number, mo: number) => new Date(Date.UTC(y, mo, 0)).getUTCDate();
const weekOf = (y: number, mo: number, d: number) => (d + 7 > daysIn(y, mo) ? 5 : Math.ceil(d / 7));

/** Instants in `year` where the zone's offset changes, with the offsets before and after. */
function transitions(zone: string, year: number) {
  const out: { at: number; from: number; to: number }[] = [];
  const start = Date.UTC(year, 0, 1), end = Date.UTC(year + 1, 0, 1);
  let t = start, prevO = offsetMinutes(new Date(start), zone);
  // A week at a time (offsets don't change twice within one), then to the minute.
  while (t < end) {
    const next = Math.min(t + 7 * DAY, end);
    if (offsetMinutes(new Date(next), zone) === prevO) { t = next; continue; }
    let lo = t, hi = next;
    while (hi - lo > MIN) {
      const mid = lo + Math.max(1, Math.floor((hi - lo) / 2 / MIN)) * MIN;
      if (offsetMinutes(new Date(mid), zone) === prevO) lo = mid; else hi = mid;
    }
    const to = offsetMinutes(new Date(hi), zone);
    out.push({ at: hi, from: prevO, to });
    prevO = to; t = hi;
  }
  return out;
}

const cache = new Map<string, TzRules>();

/** The zone's rules this year (or `year`), as Windows writes them. */
export function rulesFor(zone: string, year = new Date().getUTCFullYear()): TzRules {
  const key = `${zone}\0${year}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const tr = transitions(zone, year);
  const toDst = tr.find((x) => x.to > x.from), toStd = tr.find((x) => x.to < x.from);
  const name = zone.slice(0, 31);
  let r: TzRules;
  if (!toDst || !toStd) {
    const o = offsetMinutes(new Date(), zone);
    r = { stdBias: -o || 0, dstBias: -o || 0, std: null, dst: null, stdName: name, dstName: name };
  } else {
    /** The local time just before a change. */
    const local = (x: { at: number; from: number }) => new Date(x.at + x.from * MIN);
    // "The last" (week 5) only when the change falls on the last such weekday this year and the next few: a rule
    // like Israel's "the Friday before the last Sunday" is the last Friday in some years only (then the 4th).
    const lastEveryYear = (dst: boolean) => [0, 1, 2, 3].every((k) => {
      const x = transitions(zone, year + k).find((t) => (dst ? t.to > t.from : t.to < t.from));
      if (!x) return true;
      const w = local(x);
      return weekOf(w.getUTCFullYear(), w.getUTCMonth() + 1, w.getUTCDate()) === 5;
    });
    const rule = (x: { at: number; from: number }, dst: boolean): TzRule => {
      const w = local(x);
      const d = w.getUTCDate();
      const week = weekOf(w.getUTCFullYear(), w.getUTCMonth() + 1, d) === 5 && lastEveryYear(dst) ? 5 : Math.min(4, Math.ceil(d / 7));
      return { month: w.getUTCMonth() + 1, dow: w.getUTCDay(), week, hour: w.getUTCHours(), minute: w.getUTCMinutes() };
    };
    r = { stdBias: -toStd.to, dstBias: -toDst.to, std: rule(toStd, false), dst: rule(toDst, true), stdName: name, dstName: name };
  }
  if (cache.size > 2000) cache.clear();
  cache.set(key, r);
  return r;
}

/** Calendar:TimeZone for an IANA zone (UTC when it isn't one). */
export function encodeTimeZone(zone: string): string {
  const z = zone && isValidTimeZone(zone) ? zone : "UTC";
  const r = rulesFor(z);
  const b = Buffer.alloc(SIZE);
  b.writeInt32LE(r.stdBias, 0);
  b.write(r.stdName, 4, 62, "utf16le");
  const sys = (at: number, t: TzRule | null) => {
    if (!t) return;
    b.writeUInt16LE(0, at); b.writeUInt16LE(t.month, at + 2); b.writeUInt16LE(t.dow, at + 4); b.writeUInt16LE(t.week, at + 6);
    b.writeUInt16LE(t.hour, at + 8); b.writeUInt16LE(t.minute, at + 10);
  };
  sys(68, r.std);
  b.writeInt32LE(0, 84);
  b.write(r.dstName, 88, 62, "utf16le");
  sys(152, r.dst);
  b.writeInt32LE(r.dst ? r.dstBias - r.stdBias : 0, 168);
  return b.toString("base64");
}

/** A device's Calendar:TimeZone, read (null when it isn't one). */
export function decodeTimeZone(b64: string | undefined): TzRules | null {
  if (!b64) return null;
  const b = Buffer.from(b64.trim(), "base64");
  if (b.length < SIZE) return null;
  const bias = b.readInt32LE(0);
  const name = (at: number) => b.subarray(at, at + 64).toString("utf16le").replace(/\0[\s\S]*$/, "").trim();
  const sys = (at: number): TzRule | null => {
    const y = b.readUInt16LE(at), month = b.readUInt16LE(at + 2), dow = b.readUInt16LE(at + 4), day = b.readUInt16LE(at + 6);
    if (!month || month > 12) return null;
    // An absolute date (wYear set): its day of the month, as a week rule.
    const week = y ? weekOf(y, month, day) : Math.min(5, Math.max(1, day));
    return { month, dow: y ? new Date(Date.UTC(y, month - 1, day)).getUTCDay() : dow % 7, week, hour: b.readUInt16LE(at + 8), minute: b.readUInt16LE(at + 10) };
  };
  const std = sys(68), dst = sys(152);
  const stdBias = bias + b.readInt32LE(84), dstBias = bias + b.readInt32LE(168);
  const both = Boolean(std && dst && stdBias !== dstBias);
  return { stdBias, dstBias: both ? dstBias : stdBias, std: both ? std : null, dst: both ? dst : null, stdName: name(4), dstName: name(88) };
}

/**
 * Week 4 and "the last" (5) are taken as the same: they're the same day in most years, and a rule like Israel's
 * ("the Friday before the last Sunday") is written either way (Windows: the last; rulesFor: the 4th when it isn't
 * the last in every coming year).
 */
const sameWeek = (a: number, b: number) => a === b || (a >= 4 && b >= 4);
const sameRule = (a: TzRule | null, b: TzRule | null) => (!a || !b ? a === b : a.month === b.month && sameWeek(a.week, b.week) && a.dow === b.dow);
function sameRules(a: TzRules, b: TzRules) {
  return a.stdBias === b.stdBias && a.dstBias === b.dstBias && sameRule(a.std, b.std) && sameRule(a.dst, b.dst);
}

let allZones: string[] | null = null;
function zoneList(): string[] {
  if (!allZones) {
    const supported = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf;
    const all = supported ? supported("timeZone") : [];
    allZones = [...new Set(["UTC", ...Object.values(WINDOWS_TIME_ZONES), ...all])].filter(isValidTimeZone);
  }
  return allZones;
}

/**
 * The IANA zone a device's Calendar:TimeZone describes. `prefer`: zones to pick first when they match (the
 * event's own zone): many zones share the same rules (Berlin, Paris, Rome…), and any of them gives the same times.
 */
export function zoneFromDevice(b64: string | undefined, prefer: (string | null | undefined)[] = []): string | null {
  const r = decodeTimeZone(b64);
  if (!r) return null;
  const year = new Date().getUTCFullYear();
  const fits = (z: string | null | undefined): z is string => Boolean(z && isValidTimeZone(z) && sameRules(rulesFor(z, year), r));
  for (const z of [...prefer, resolveTzid(r.stdName), resolveTzid(r.dstName)]) if (fits(z)) return z;
  // Cheap check first (offsets in January and July), the full rules only for zones that pass it.
  const want = new Set([-r.stdBias, -r.dstBias]);
  const jan = new Date(Date.UTC(year, 0, 1)), jul = new Date(Date.UTC(year, 6, 1));
  for (const z of zoneList()) {
    const a = offsetMinutes(jan, z), c = offsetMinutes(jul, z);
    if (!want.has(a) || !want.has(c) || (want.size === 2 && a === c)) continue;
    if (fits(z)) return z;
  }
  if (!r.dst && r.stdBias % 60 === 0) {
    const h = r.stdBias / 60;
    const z = h === 0 ? "UTC" : `Etc/GMT${h > 0 ? "+" : "-"}${Math.abs(h)}`;
    if (isValidTimeZone(z)) return z;
  }
  return "UTC";
}
