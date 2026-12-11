import { describe, expect, it } from "vitest";
import { addAllDays, allDayDiff, wallDayDiff } from "@/client/apps/allDay";

/** An instant's wall clock in `zone`, as a browser-local Date (what time.ts toWallDate gives). */
const wallIn = (zone: string) => (d: Date | string) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" })
    .formatToParts(new Date(d)).map((x) => [x.type, Number(x.value)]));
  return new Date(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!);
};

describe("a timed repeating event made all-day for the whole series", () => {
  it("moves the series by the days between the dates on the user's clock", () => {
    // London, weekly at noon from Wed 1 July 2026 (BST, 11:00Z); edited on Wed 2 December (GMT, 12:00Z).
    const series = "2026-07-01T11:00:00.000Z", occ = "2026-12-02T12:00:00.000Z";
    const london = wallIn("Europe/London");
    expect(wallDayDiff(series, occ, london)).toBe(154);
    // Rounding to the nearest UTC midnight counts one day more (12:00Z rounds up), moving the series a day early.
    expect(allDayDiff(series, occ)).toBe(155);
    // The new all-day date (2 December) moved back lands on the series' first date.
    expect(addAllDays("2026-12-02T00:00:00.000Z", -wallDayDiff(series, occ, london)).toISOString()).toBe("2026-07-01T00:00:00.000Z");
  });

  it("uses the user's dates, not UTC's, for a late-evening series", () => {
    // Manila 07:00 is 23:00Z the day before: both occurrences are a week apart on either clock.
    const manila = wallIn("Asia/Manila");
    expect(wallDayDiff("2026-03-01T23:00:00.000Z", "2026-03-08T23:00:00.000Z", manila)).toBe(7);
    // New York 23:30 on 1 March is 04:30Z on 2 March; one week later (after the daylight saving change) 03:30Z.
    const ny = wallIn("America/New_York");
    expect(wallDayDiff("2026-03-02T04:30:00.000Z", "2026-03-09T03:30:00.000Z", ny)).toBe(7);
  });
});
