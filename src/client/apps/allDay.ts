/**
 * All-day events are stored as UTC midnights (like ICS VALUE=DATE imports, mail apps and the server's
 * repeat expansion, which runs all-day series on the UTC clock): the start is the first day at 00:00 UTC and
 * the end the midnight after the last day (exclusive). Their dates are the UTC date, whatever time zone the
 * calendar is shown in. These helpers convert between those instants, the calendar's "wall dates"
 * (browser-local Date objects at midnight) and date inputs (YYYY-MM-DD).
 */
const DAY = 86400_000;

/**
 * The UTC midnight an all-day instant stands for. Rounds to the nearest one, so a value stored at another
 * zone's local midnight (older events, up to ±12 hours off) still lands on its own date.
 */
export const allDayInstant = (d: Date | string | number): Date => new Date(Math.round(new Date(d).getTime() / DAY) * DAY);

/** An all-day instant as a wall date: browser-local midnight of its UTC date. */
export function allDayWall(d: Date | string | number): Date {
  const u = allDayInstant(d);
  return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate());
}

/** A wall date's day as an all-day instant (UTC midnight of that date). */
export const wallToAllDay = (w: Date): Date => new Date(Date.UTC(w.getFullYear(), w.getMonth(), w.getDate()));

/** An all-day instant as a date input value (YYYY-MM-DD). */
export const allDayInput = (d: Date | string | number): string => allDayInstant(d).toISOString().slice(0, 10);

/** A date input value (YYYY-MM-DD) as an all-day instant; null when it isn't a date. */
export function fromAllDayInput(v: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) || d.getUTCDate() !== Number(m[3]) ? null : d;
}

/** Whole days between two all-day instants (b − a). */
export const allDayDiff = (a: Date | string | number, b: Date | string | number): number => Math.round((allDayInstant(b).getTime() - allDayInstant(a).getTime()) / DAY);

/**
 * Whole days between the dates two timed instants fall on in the user's zone (b − a), with `toWall` giving an
 * instant's wall clock there. For a timed event turned all-day: rounding its times to the nearest UTC midnight
 * (allDayDiff) would be a day off for events after midday UTC.
 */
export function wallDayDiff(a: Date | string, b: Date | string, toWall: (d: Date | string) => Date): number {
  const date = (x: Date | string) => { const w = toWall(x); return Date.UTC(w.getFullYear(), w.getMonth(), w.getDate()); };
  return Math.round((date(b) - date(a)) / DAY);
}

/** An all-day instant moved by whole days. */
export const addAllDays = (d: Date | string | number, n: number): Date => new Date(allDayInstant(d).getTime() + n * DAY);

/** Minutes since the wall date's midnight on its own clock (0–1439), unaffected by daylight saving changes. */
export const wallMinutes = (w: Date): number => w.getHours() * 60 + w.getMinutes();

/**
 * A timed instant moved by whole calendar days on the user's own clock (same wall time, `n` dates later), with
 * `toWall`/`fromWall` converting to and from that clock. Adding n × 24 hours instead would land an hour off
 * when a daylight saving change falls in between.
 */
export function addWallDays(d: Date | string, n: number, toWall: (d: Date | string) => Date, fromWall: (w: Date) => Date): Date {
  const w = toWall(d);
  w.setDate(w.getDate() + n);
  return fromWall(w);
}
