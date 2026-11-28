/**
 * Calendar recurrence engine (pure). Supports the RFC 5545 RRULE subset used by
 * the UI: FREQ=DAILY|WEEKLY|MONTHLY|YEARLY, INTERVAL, COUNT, UNTIL, BYDAY (weekly).
 * Expansion runs on the event's wall clock in its own time zone, so "every
 * Monday 9:00" in New York stays at 9:00 across daylight-saving changes.
 */
import { fromWall, wallOf } from "../../lib/time";

export interface RRule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  until?: Date;
  byDay?: number[]; // 0=SU … 6=SA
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
  if (parts.UNTIL) rule.until = parseIcsDate(parts.UNTIL);
  if (parts.BYDAY) rule.byDay = parts.BYDAY.split(",").map((d: string) => DAYS.indexOf(d.slice(-2))).filter((n: number) => n >= 0);
  return rule;
}

export function formatRRule(r: RRule): string {
  const out = [`FREQ=${r.freq}`];
  if (r.interval > 1) out.push(`INTERVAL=${r.interval}`);
  if (r.count) out.push(`COUNT=${r.count}`);
  if (r.until) out.push(`UNTIL=${formatIcsDate(r.until)}`);
  if (r.byDay?.length) out.push(`BYDAY=${r.byDay.map((d) => DAYS[d]).join(",")}`);
  return out.join(";");
}

export function parseIcsDate(v: string): Date {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(v.trim());
  if (!m) throw new Error(`Invalid date ${v}`);
  return new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)));
}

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
    if (rule.until && d > rule.until) return false;
    if (rule.count && produced >= rule.count) return false;
    produced++;
    if (d.getTime() + durationMs > from.getTime() && d < to && !ex.has(d.getTime())) out.push(d);
    return out.length < max && d < to;
  };

  if (rule.freq === "WEEKLY" && rule.byDay?.length) {
    const days = [...rule.byDay].sort();
    const weekStart = new Date(wallStart);
    weekStart.setUTCDate(wallStart.getUTCDate() - wallStart.getUTCDay());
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
  for (let i = 0; i < 100_000; i++) {
    let d: Date | null;
    const n = i * rule.interval;
    if (rule.freq === "DAILY") { d = new Date(wallStart); d.setUTCDate(wallStart.getUTCDate() + n); }
    else if (rule.freq === "WEEKLY") { d = new Date(wallStart); d.setUTCDate(wallStart.getUTCDate() + n * 7); }
    else if (rule.freq === "MONTHLY") d = addMonths(wallStart, n);
    else d = addMonths(wallStart, n * 12);
    if (!d) continue;
    if (!emit(d)) return out;
  }
  return out;
}
