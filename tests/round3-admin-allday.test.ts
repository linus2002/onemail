import { describe, expect, it } from "vitest";
import { addWallDays, allDayDiff } from "@/client/apps/allDay";
import { fromWall, wallOf } from "@/lib/time";

/** time.ts toWallDate/fromWallDate for a fixed zone: wall clocks as browser-local Dates. */
const clock = (zone: string) => ({
  toWall: (d: Date | string) => { const w = wallOf(new Date(d), zone); return new Date(w.y, w.mo - 1, w.d, w.h, w.mi, w.s); },
  fromWall: (w: Date) => fromWall(zone, w.getFullYear(), w.getMonth() + 1, w.getDate(), w.getHours(), w.getMinutes(), w.getSeconds()),
});

describe("an all-day repeating series made timed for the whole series", () => {
  it("keeps the chosen time when a daylight saving change falls between the series start and the occurrence", () => {
    // London, all-day every week from Fri 20 March 2026 (GMT); edited on Fri 3 April (BST) to 10:00–11:00.
    const london = clock("Europe/London");
    const series = "2026-03-20T00:00:00.000Z", occ = "2026-04-03T00:00:00.000Z";
    const days = allDayDiff(series, occ);
    expect(days).toBe(14);
    const start = "2026-04-03T09:00:00.000Z"; // 10:00 BST
    // Subtracting 14 × 24 h would give 09:00Z = 09:00 GMT, an hour early; on the wall clock it stays 10:00.
    expect(new Date(new Date(start).getTime() - days * 86400_000).toISOString()).toBe("2026-03-20T09:00:00.000Z");
    expect(addWallDays(start, -days, london.toWall, london.fromWall).toISOString()).toBe("2026-03-20T10:00:00.000Z");
  });

  it("is plain whole days when no change falls in between", () => {
    const manila = clock("Asia/Manila");
    expect(addWallDays("2026-03-08T01:00:00.000Z", -7, manila.toWall, manila.fromWall).toISOString()).toBe("2026-03-01T01:00:00.000Z");
  });
});
