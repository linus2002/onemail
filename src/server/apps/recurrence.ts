/**
 * Calendar recurrence engine (pure). Supports the RFC 5545 RRULE subset used by
 * the UI and by phones (ActiveSync) and other calendars: FREQ=DAILY|WEEKLY|MONTHLY|YEARLY, INTERVAL, COUNT,
 * UNTIL, BYDAY (weekly days, or "2TU" / "-1FR" style ordinal days for monthly and yearly rules), BYSETPOS,
 * BYMONTHDAY, BYMONTH and WKST.
 * Expansion runs on the event's wall clock in its own time zone, so "every
 * Monday 9:00" in New York stays at 9:00 across daylight-saving changes.
 */
import { sql, type SQL } from "drizzle-orm";
import { fromWall, isValidTimeZone, offsetMinutes, wallOf } from "../../lib/time";

export interface RRule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  until?: Date;
  /**
   * UNTIL without "Z" (a local date-time, or a date): RFC 5545 reads it in the event's own time zone, so `until`
   * then holds that wall-clock time (as if it were UTC) and is compared on the event's wall clock.
   */
  untilFloating?: boolean;
  /** WKST, the day weeks start on (0=SU … 6=SA); RFC 5545's default is Monday. Only matters for weekly rules with INTERVAL > 1 and BYDAY. */
  wkst?: number;
  byDay?: number[]; // 0=SU … 6=SA
  /** Monthly/yearly "the 2nd Tuesday" (n 1-5) or "the last Friday" (n -1…-5): BYDAY=2TU. */
  byDayN?: { day: number; n: number }[];
  /** Picks among each month's matching days: BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1 is the last weekday. */
  bySetPos?: number[];
  /** Days of the month, negative from the end (-1 is the last day). */
  byMonthDay?: number[];
  /** Months 1-12 (yearly rules, or limiting a monthly one). */
  byMonth?: number[];
}

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

export function parseRRule(s: string): RRule {
  const parts = Object.fromEntries(s.replace(/^RRULE:/i, "").split(";").filter(Boolean).map((p) => {
    const [k, v] = p.split("=");
    return [k!.toUpperCase(), (v ?? "").toUpperCase()];
  }));
  const freq = parts.FREQ;
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") throw new Error("Unsupported recurrence frequency");
  const interval = Math.max(1, Math.min(1000, Number(parts.INTERVAL ?? 1) || 1));
  const rule: RRule = { freq, interval };
  if (parts.COUNT) rule.count = Math.max(1, Math.min(5000, Number(parts.COUNT)));
  if (parts.UNTIL) {
    const u = parts.UNTIL.trim();
    rule.until = parseIcsDate(u);
    if (!u.endsWith("Z")) {
      rule.untilFloating = true;
      // A date: the whole of that day (on the event's clock).
      if (/^\d{8}$/.test(u)) rule.until = new Date(rule.until.getTime() + 86400_000 - 1000);
    }
  }
  if (parts.WKST) {
    const d = DAYS.indexOf(parts.WKST.trim());
    if (d < 0) throw new Error("Invalid WKST");
    rule.wkst = d;
  }
  if (parts.BYDAY) {
    const plain: number[] = [];
    const nth: { day: number; n: number }[] = [];
    for (const item of parts.BYDAY.split(",") as string[]) {
      const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item.trim());
      if (!m) continue;
      const day = DAYS.indexOf(m[2]!);
      const n = m[1] ? Number(m[1]) : 0;
      // An ordinal only means something for monthly and yearly rules; elsewhere it's the plain weekday.
      if (n && n >= -5 && n <= 5 && (freq === "MONTHLY" || freq === "YEARLY")) nth.push({ day, n });
      else plain.push(day);
    }
    if (plain.length) rule.byDay = plain;
    if (nth.length) rule.byDayN = nth;
  }
  const ints = (v: string | undefined, lo: number, hi: number) => (v ?? "").split(",").map(Number).filter((n) => Number.isInteger(n) && n !== 0 && n >= lo && n <= hi);
  const setPos = ints(parts.BYSETPOS, -366, 366);
  if (setPos.length) rule.bySetPos = setPos;
  const monthDay = ints(parts.BYMONTHDAY, -31, 31);
  if (monthDay.length) rule.byMonthDay = monthDay;
  const month = ints(parts.BYMONTH, 1, 12);
  if (month.length) rule.byMonth = month;
  return rule;
}

export function formatRRule(r: RRule): string {
  const out = [`FREQ=${r.freq}`];
  if (r.interval > 1) out.push(`INTERVAL=${r.interval}`);
  if (r.count) out.push(`COUNT=${r.count}`);
  if (r.until) out.push(`UNTIL=${r.untilFloating ? formatIcsDate(r.until).replace(/Z$/, "") : formatIcsDate(r.until)}`);
  const byDay = [...(r.byDayN ?? []).map((x) => `${x.n}${DAYS[x.day]}`), ...(r.byDay ?? []).map((d) => DAYS[d])];
  if (byDay.length) out.push(`BYDAY=${byDay.join(",")}`);
  if (r.byMonthDay?.length) out.push(`BYMONTHDAY=${r.byMonthDay.join(",")}`);
  if (r.byMonth?.length) out.push(`BYMONTH=${r.byMonth.join(",")}`);
  if (r.bySetPos?.length) out.push(`BYSETPOS=${r.bySetPos.join(",")}`);
  if (r.wkst !== undefined) out.push(`WKST=${DAYS[r.wkst]}`);
  return out.join(";");
}

/** The rule, or null when it can't be read: a stored rule we don't understand shows the event once rather than failing the whole calendar. */
export function safeRRule(s: string | null | undefined): RRule | null {
  if (!s) return null;
  try { return parseRRule(s); } catch { return null; }
}

/** A rule from another calendar (invitation, file, device) as we keep it: as given when we can read it, else none (the event then happens once). */
export function acceptedRRule(s: string | null | undefined): string | null {
  return s && s.length <= 500 && safeRRule(s) ? s : null;
}

/** The real instant a rule ends, for an event in `timeZone` (floating UNTIL is that zone's wall clock). */
export function untilInstant(rule: RRule, timeZone = "UTC"): Date | undefined {
  if (!rule.until || !rule.untilFloating || timeZone === "UTC" || timeZone === "Etc/UTC") return rule.until;
  const u = rule.until;
  return fromWall(timeZone, u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate(), u.getUTCHours(), u.getUTCMinutes(), u.getUTCSeconds());
}

/** A date or date-time value read as if it were UTC (no TZID handling: use parseIcsDateTime for properties). */
export function parseIcsDate(v: string): Date {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v.trim());
  if (!m) throw new Error(`Invalid date ${v}`);
  return new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)));
}

/** The most common Windows zone names (Outlook / Exchange send these as TZID), to IANA zones. */
export const WINDOWS_TIME_ZONES: Record<string, string> = {
  "UTC": "UTC", "Coordinated Universal Time": "UTC", "GMT Standard Time": "Europe/London", "Greenwich Standard Time": "Atlantic/Reykjavik",
  "W. Europe Standard Time": "Europe/Berlin", "Romance Standard Time": "Europe/Paris", "Central Europe Standard Time": "Europe/Budapest",
  "Central European Standard Time": "Europe/Warsaw", "E. Europe Standard Time": "Europe/Chisinau", "FLE Standard Time": "Europe/Kiev",
  "GTB Standard Time": "Europe/Bucharest", "Russian Standard Time": "Europe/Moscow", "Turkey Standard Time": "Europe/Istanbul",
  "Israel Standard Time": "Asia/Jerusalem", "Egypt Standard Time": "Africa/Cairo", "South Africa Standard Time": "Africa/Johannesburg",
  "W. Central Africa Standard Time": "Africa/Lagos", "E. Africa Standard Time": "Africa/Nairobi", "Arab Standard Time": "Asia/Riyadh",
  "Arabian Standard Time": "Asia/Dubai", "Iran Standard Time": "Asia/Tehran", "Pakistan Standard Time": "Asia/Karachi",
  "West Asia Standard Time": "Asia/Tashkent", "India Standard Time": "Asia/Kolkata", "Sri Lanka Standard Time": "Asia/Colombo",
  "Nepal Standard Time": "Asia/Kathmandu", "Bangladesh Standard Time": "Asia/Dhaka", "Myanmar Standard Time": "Asia/Yangon",
  "SE Asia Standard Time": "Asia/Bangkok", "China Standard Time": "Asia/Shanghai", "Singapore Standard Time": "Asia/Singapore",
  "Taipei Standard Time": "Asia/Taipei", "W. Australia Standard Time": "Australia/Perth", "Tokyo Standard Time": "Asia/Tokyo",
  "Korea Standard Time": "Asia/Seoul", "AUS Central Standard Time": "Australia/Darwin", "Cen. Australia Standard Time": "Australia/Adelaide",
  "E. Australia Standard Time": "Australia/Brisbane", "AUS Eastern Standard Time": "Australia/Sydney", "Tasmania Standard Time": "Australia/Hobart",
  "New Zealand Standard Time": "Pacific/Auckland", "Hawaiian Standard Time": "Pacific/Honolulu", "Alaskan Standard Time": "America/Anchorage",
  "Pacific Standard Time": "America/Los_Angeles", "US Mountain Standard Time": "America/Phoenix", "Mountain Standard Time": "America/Denver",
  "Central Standard Time": "America/Chicago", "Central Standard Time (Mexico)": "America/Mexico_City", "Canada Central Standard Time": "America/Regina",
  "Central America Standard Time": "America/Guatemala", "Eastern Standard Time": "America/New_York", "SA Pacific Standard Time": "America/Bogota",
  "Atlantic Standard Time": "America/Halifax", "Newfoundland Standard Time": "America/St_Johns", "Pacific SA Standard Time": "America/Santiago",
  "Argentina Standard Time": "America/Argentina/Buenos_Aires", "E. South America Standard Time": "America/Sao_Paulo",
};

/**
 * The IANA zone an iCalendar TZID names, or null when it can't be told. Accepts IANA names (also quoted or
 * "/"-prefixed, and vendor paths ending in one, e.g. "/mozilla.org/20050126_1/America/New_York") and the
 * common Windows names ("Eastern Standard Time").
 */
export function resolveTzid(tzid: string | null | undefined): string | null {
  const t = (tzid ?? "").trim().replace(/^"|"$/g, "").replace(/^\/+/, "").trim();
  if (!t) return null;
  if (isValidTimeZone(t)) return t;
  const win = WINDOWS_TIME_ZONES[t];
  if (win && isValidTimeZone(win)) return win;
  const tail = /([A-Za-z_]+\/[A-Za-z_+-]+(?:\/[A-Za-z_+-]+)?)$/.exec(t)?.[1];
  return tail && isValidTimeZone(tail) ? tail : null;
}

export interface IcsDateTime {
  date: Date;
  /** A DATE value (VALUE=DATE or 8 digits): UTC midnight, Relaymail's all-day convention. */
  allDay: boolean;
  /** The zone the value was written in: the TZID's IANA zone, "UTC" for Z times, `floatingZone` for floating times, null for dates. */
  zone: string | null;
}

/**
 * An iCalendar DATE / DATE-TIME property value (DTSTART, DTEND, RECURRENCE-ID, EXDATE) as an instant, honouring
 * its TZID parameter: DTSTART;TZID=America/New_York:20261210T090000 is 14:00 UTC. Z times are UTC; floating
 * times (and TZIDs that can't be resolved) are read in `floatingZone`.
 */
export function parseIcsDateTime(value: string, params: Record<string, string> = {}, floatingZone = "UTC"): IcsDateTime {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
  if (!m) throw new Error(`Invalid date ${value}`);
  const [y, mo, d, h, mi, s] = [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)];
  if (params.VALUE?.toUpperCase() === "DATE" || !m[4]) return { date: new Date(Date.UTC(y, mo - 1, d)), allDay: true, zone: null };
  if (m[7]) return { date: new Date(Date.UTC(y, mo - 1, d, h, mi, s)), allDay: false, zone: "UTC" };
  const zone = resolveTzid(params.TZID) ?? (isValidTimeZone(floatingZone) ? floatingZone : "UTC");
  const date = zone === "UTC" || zone === "Etc/UTC" ? new Date(Date.UTC(y, mo - 1, d, h, mi, s)) : fromWall(zone, y, mo, d, h, mi, s);
  return { date, allDay: false, zone };
}

/**
 * UID of the separate event that holds a changed occurrence of a repeating event (an iCalendar RECURRENCE-ID
 * override): events are unique by (calendar, uid), so the override can't share the series' UID.
 */
export const overrideUid = (uid: string, recurrenceId: Date) => `${uid}#${recurrenceId.toISOString()}`;
/** The date part overrideUid adds (an ISO instant); matched exactly, so an unrelated event whose UID merely starts "<series uid>#" isn't taken for one. */
const OVERRIDE_SUFFIX = /#\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The series UID an override UID belongs to, or null when it isn't one. */
export function seriesOfOverride(uid: string): string | null {
  const m = OVERRIDE_SUFFIX.exec(uid);
  return m && m.index > 0 ? uid.slice(0, m.index) : null;
}
/** SQL: events.uid is an override of the series `uid` (same exact format as overrideUid). */
export const isOverrideOf = (uid: string): SQL => sql`(starts_with(events.uid, ${`${uid}#`}) and substr(events.uid, length(${`${uid}#`}) + 1) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$')`;

/**
 * The zone to repeat an event in: its own, except all-day events, which are stored as UTC midnight and repeat by
 * date (in a zone with daylight saving they'd otherwise drift an hour and stop matching their cancelled dates).
 */
export const occurrenceZone = (e: { allDay?: boolean | null; timezone?: string | null }) => (e.allDay ? "UTC" : e.timezone ?? "UTC");

const DAY_MS = 86_400_000;
const isUtcMidnight = (d: Date) => ((d.getTime() % DAY_MS) + DAY_MS) % DAY_MS === 0;
/**
 * An all-day event's start and end as Relaymail keeps them: UTC midnights of its dates (end exclusive, at least a
 * day later). Times that aren't midnights (e.g. local midnight in the event's zone, as the web calendar once sent)
 * are read as dates in `zone`, the way migration 0094 moved existing rows. Timed events are returned as they are.
 */
export function allDayUtc<T extends { allDay: boolean; startsAt: Date; endsAt: Date }>(e: T, zone?: string | null): T {
  if (!e.allDay || (isUtcMidnight(e.startsAt) && isUtcMidnight(e.endsAt) && e.endsAt > e.startsAt)) return e;
  const z = !isUtcMidnight(e.startsAt) && zone && isValidTimeZone(zone) ? zone : "UTC";
  const day = (d: Date) => { const w = wallOf(d, z); return Date.UTC(w.y, w.mo - 1, w.d); };
  const wallMs = (d: Date) => { const w = wallOf(d, z); return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s); };
  const start = day(e.startsAt);
  const days = Math.max(1, Math.round((wallMs(e.endsAt) - wallMs(e.startsAt)) / DAY_MS));
  return { ...e, startsAt: new Date(start), endsAt: new Date(start + days * DAY_MS) };
}

/**
 * The time an occurrence keeps busy, as instants: a timed one as it is; an all-day one (UTC midnights, `durationMs`
 * whole days) from midnight to midnight of those dates in the event's zone, where its owner is.
 */
export function busySpan(e: { allDay?: boolean | null; timezone?: string | null }, start: Date, durationMs: number): [number, number] {
  if (!e.allDay) return [start.getTime(), start.getTime() + durationMs];
  const z = e.timezone && isValidTimeZone(e.timezone) ? e.timezone : "UTC";
  const at = (t: number) => { const d = new Date(t); return fromWall(z, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()).getTime(); };
  return [at(start.getTime()), at(start.getTime() + durationMs)];
}

/** Whether two zones show the same time over the year from `from` (checked daily, at that time of day). */
export function sameClock(a: string | null | undefined, b: string | null | undefined, from: Date): boolean {
  if (!a || !b || !isValidTimeZone(a) || !isValidTimeZone(b)) return false;
  for (let i = 0; i <= 366; i++) {
    const t = new Date(from.getTime() + i * DAY_MS);
    if (offsetMinutes(t, a) !== offsetMinutes(t, b)) return false;
  }
  return true;
}

/**
 * Whether two RRULEs give the same dates for a series starting at `start` (repeated in `timeZone`), however they
 * are written: "FREQ=WEEKLY" and "FREQ=WEEKLY;BYDAY=TU" for a Tuesday start, parts in another order, a WKST.
 * Compared written the same way (parts sorted), else by their occurrences: all of them when both end, the first
 * ones (up to 500, over ten years or more) when neither does.
 */
export function sameRecurrence(a: string | null | undefined, b: string | null | undefined, start: Date, timeZone = "UTC"): boolean {
  if ((a ?? null) === (b ?? null)) return true;
  if (!a || !b) return false;
  let ra: RRule, rb: RRule;
  try { ra = parseRRule(a); rb = parseRRule(b); } catch { return false; }
  const zone = isValidTimeZone(timeZone) ? timeZone : "UTC";
  // A weekly rule naming no day repeats on the start's weekday: "FREQ=WEEKLY" (web) is the phone's "FREQ=WEEKLY;BYDAY=TU".
  const startDay = ra.freq === "WEEKLY" || rb.freq === "WEEKLY" ? wallOf(start, zone).dow : 0;
  const filled = (r: RRule): RRule => (r.freq === "WEEKLY" && !r.byDay?.length ? { ...r, byDay: [startDay] } : r);
  if (canonicalRRule(filled(ra)) === canonicalRRule(filled(rb))) return true;
  if (Boolean(ra.count || ra.until) !== Boolean(rb.count || rb.until)) return false;
  // Same frequency, another interval: a different series (every 15 vs every 20 years agree for the first ten).
  if (ra.freq === rb.freq && ra.interval !== rb.interval) return false;
  const same = (x: Date[], y: Date[]) => x.length === y.length && x.every((d, i) => d.getTime() === y[i]!.getTime());
  try {
    if (ra.count || ra.until) {
      // Both end: compare every occurrence, to each one's real end (COUNT is at most 5000).
      const MAX = 5001;
      const to = new Date(8.64e15);
      const xa = expand(start, ra, start, to, 1, [], MAX, zone), xb = expand(start, rb, start, to, 1, [], MAX, zone);
      if (!same(xa, xb)) return false;
      // More than could be compared (a far UNTIL): only the same end is known to give the same dates.
      return xa.length < MAX || (ra.count === rb.count && ra.until?.getTime() === rb.until?.getTime());
    }
    // Both endless: the first occurrences (up to 500), over ten years and at least four of the longer period.
    const MAX = 500;
    const to = new Date(start.getTime() + Math.max(10 * 366, 4 * Math.max(periodDays(ra), periodDays(rb))) * DAY_MS);
    return same(expand(start, ra, start, to, 1, [], MAX, zone), expand(start, rb, start, to, 1, [], MAX, zone));
  } catch { return false; } // dates past what a Date holds
}
const periodDays = (r: RRule) => r.interval * { DAILY: 1, WEEKLY: 7, MONTHLY: 31, YEARLY: 366 }[r.freq];
const sorted = (v: number[] | undefined) => (v?.length ? [...v].sort((x, y) => x - y) : undefined);
const canonicalRRule = (r: RRule) => formatRRule({
  ...r, byDay: sorted(r.byDay), byMonthDay: sorted(r.byMonthDay), byMonth: sorted(r.byMonth), bySetPos: sorted(r.bySetPos),
  byDayN: r.byDayN?.length ? [...r.byDayN].sort((x, y) => x.n - y.n || x.day - y.day) : undefined,
});

export function formatIcsDate(d: Date, dateOnly = false): string {
  const iso = d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return dateOnly ? iso.slice(0, 8) : iso;
}

function addMonths(d: Date, n: number): Date | null {
  const r = new Date(d);
  r.setUTCMonth(r.getUTCMonth() + n);
  return r.getUTCDate() === d.getUTCDate() ? r : null; // skip months without that day (e.g. 31st)
}

/**
 * Occurrence start times of a recurring event overlapping [from, to).
 * `durationMs` lets occurrences that start before `from` but end inside it be included.
 */
export function expand(start: Date, rule: RRule, from: Date, to: Date, durationMs = 0, exdates: string[] = [], max = 2000, timeZone = "UTC"): Date[] {
  const out: Date[] = [];
  const ex = new Set(exdates.map((e) => new Date(e).getTime()));
  let produced = 0;
  // Generate on a "wall clock as UTC" timeline, then map each wall time to the real instant in the zone.
  const utcZone = timeZone === "UTC" || timeZone === "Etc/UTC";
  const w = wallOf(start, timeZone);
  const wallStart = utcZone ? start : new Date(Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s));
  const real = (fake: Date) => (utcZone ? fake : fromWall(timeZone, fake.getUTCFullYear(), fake.getUTCMonth() + 1, fake.getUTCDate(), fake.getUTCHours(), fake.getUTCMinutes(), fake.getUTCSeconds()));
  const emit = (fake: Date): boolean => {
    const d = real(fake);
    if (rule.until && (rule.untilFloating ? fake > rule.until : d > rule.until)) return false;
    if (rule.count && produced >= rule.count) return false;
    produced++;
    if (d.getTime() + durationMs > from.getTime() && d < to && !ex.has(d.getTime())) out.push(d);
    return out.length < max && d < to;
  };

  if (rule.freq === "WEEKLY" && rule.byDay?.length) {
    // Days counted from the week's first day (WKST, Monday unless the rule says otherwise): with INTERVAL > 1,
    // "every 2 weeks on Monday and Sunday" depends on which week a Sunday belongs to.
    const wk = rule.wkst ?? 1;
    const days = [...rule.byDay].map((d) => (d - wk + 7) % 7).sort((a, b) => a - b);
    const weekStart = new Date(wallStart);
    weekStart.setUTCDate(wallStart.getUTCDate() - ((wallStart.getUTCDay() - wk + 7) % 7));
    for (let w = 0; w < 100_000; w += rule.interval) {
      for (const day of days) {
        const d = new Date(weekStart);
        d.setUTCDate(weekStart.getUTCDate() + w * 7 + day);
        if (d < wallStart) continue;
        if (!emit(d)) return out;
      }
    }
    return out;
  }
  // Monthly/yearly rules that pick days within the month ("2nd Tuesday", "last weekday", "the 15th", "every
  // March"): each period's matching days are worked out from the month itself.
  if ((rule.freq === "MONTHLY" || rule.freq === "YEARLY") && (rule.byDay?.length || rule.byDayN?.length || rule.byMonthDay?.length || rule.byMonth?.length)) {
    const h = wallStart.getUTCHours(), mi = wallStart.getUTCMinutes(), s = wallStart.getUTCSeconds();
    const y0 = wallStart.getUTCFullYear(), m0 = wallStart.getUTCMonth();
    const wallTo = to.getTime() + 2 * 86400_000; // wall clock and real time differ by at most a day
    for (let i = 0; i < 100_000; i++) {
      const months: [number, number][] = [];
      if (rule.freq === "MONTHLY") {
        const t = m0 + i * rule.interval;
        const y = y0 + Math.floor(t / 12), m = ((t % 12) + 12) % 12;
        if (!rule.byMonth?.length || rule.byMonth.includes(m + 1)) months.push([y, m]);
        if (Date.UTC(y, m, 1) > wallTo) return out;
      } else {
        const y = y0 + i * rule.interval;
        for (const m of rule.byMonth?.length ? [...rule.byMonth].sort((a, b) => a - b).map((x) => x - 1) : [m0]) months.push([y, m]);
        if (Date.UTC(y, 0, 1) > wallTo) return out;
      }
      for (const [y, m] of months) {
        for (const day of monthDays(y, m, rule, wallStart.getUTCDate())) {
          const d = new Date(Date.UTC(y, m, day, h, mi, s));
          if (d < wallStart) continue;
          if (!emit(d)) return out;
        }
      }
    }
    return out;
  }
  for (let i = 0; i < 100_000; i++) {
    let d: Date | null;
    const n = i * rule.interval;
    if (rule.freq === "DAILY") {
      d = new Date(wallStart); d.setUTCDate(wallStart.getUTCDate() + n);
      // FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR: only those days (and only they count towards COUNT).
      if (rule.byDay?.length && !rule.byDay.includes(d.getUTCDay())) continue;
    }
    else if (rule.freq === "WEEKLY") { d = new Date(wallStart); d.setUTCDate(wallStart.getUTCDate() + n * 7); }
    else if (rule.freq === "MONTHLY") d = addMonths(wallStart, n);
    else d = addMonths(wallStart, n * 12);
    if (!d) continue;
    if (!emit(d)) return out;
  }
  return out;
}

/** The days (1-31, ascending) of month `m` (0-11) of year `y` that a monthly/yearly rule picks. */
function monthDays(y: number, m: number, rule: RRule, startDay: number): number[] {
  const len = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const dow = (day: number) => new Date(Date.UTC(y, m, day)).getUTCDay();
  let days: number[];
  const weekdays = rule.byDay?.length || rule.byDayN?.length;
  if (weekdays) {
    const set = new Set<number>();
    for (let day = 1; day <= len; day++) if (rule.byDay?.includes(dow(day))) set.add(day);
    for (const { day: wd, n } of rule.byDayN ?? []) {
      const all: number[] = [];
      for (let day = 1; day <= len; day++) if (dow(day) === wd) all.push(day);
      const pick = n > 0 ? all[n - 1] : all[all.length + n];
      if (pick) set.add(pick);
    }
    days = [...set];
    // Both given: the days that are both (e.g. Friday the 13th).
    if (rule.byMonthDay?.length) {
      const md = new Set(rule.byMonthDay.map((v) => (v > 0 ? v : len + 1 + v)));
      days = days.filter((d) => md.has(d));
    }
  } else if (rule.byMonthDay?.length) {
    days = rule.byMonthDay.map((v) => (v > 0 ? v : len + 1 + v)).filter((d) => d >= 1 && d <= len);
  } else {
    days = startDay <= len ? [startDay] : []; // months without that day are skipped, as before
  }
  days = [...new Set(days)].sort((a, b) => a - b);
  if (rule.bySetPos?.length) {
    const picked = rule.bySetPos.map((p) => (p > 0 ? days[p - 1] : days[days.length + p])).filter((d): d is number => d !== undefined);
    days = [...new Set(picked)].sort((a, b) => a - b);
  }
  return days;
}
