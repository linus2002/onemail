import { describe, expect, it } from "vitest";
import { addAllDays, allDayDiff, allDayInput, allDayInstant, allDayWall, fromAllDayInput, wallMinutes, wallToAllDay } from "@/client/apps/allDay";

describe("all-day events as UTC dates", () => {
  it("keeps UTC midnights as they are", () => {
    expect(allDayInstant("2026-03-01T00:00:00.000Z").toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(allDayInput("2026-12-31T00:00:00.000Z")).toBe("2026-12-31");
  });

  it("reads an older value saved at another zone's local midnight as its own date", () => {
    // New York midnight (05:00 UTC) and Manila midnight (16:00 UTC the day before).
    expect(allDayInput("2026-03-01T05:00:00.000Z")).toBe("2026-03-01");
    expect(allDayInput("2026-03-01T16:00:00.000Z")).toBe("2026-03-02");
    // After a daylight saving change (New York 04:00 UTC).
    expect(allDayInput("2026-07-04T04:00:00.000Z")).toBe("2026-07-04");
  });

  it("turns a date into a local wall date and back without the browser's zone shifting it", () => {
    const w = allDayWall("2026-03-08T00:00:00.000Z");
    expect([w.getFullYear(), w.getMonth(), w.getDate(), w.getHours()]).toEqual([2026, 2, 8, 0]);
    expect(wallToAllDay(w).toISOString()).toBe("2026-03-08T00:00:00.000Z");
    expect(wallToAllDay(new Date(2026, 10, 1, 23, 30)).toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });

  it("parses date inputs and refuses anything else", () => {
    expect(fromAllDayInput("2026-02-28")?.toISOString()).toBe("2026-02-28T00:00:00.000Z");
    expect(fromAllDayInput("2026-02-30")).toBeNull();
    expect(fromAllDayInput("2026-02-28T10:00")).toBeNull();
    expect(fromAllDayInput("")).toBeNull();
  });

  it("counts and adds whole days (no daylight saving in UTC)", () => {
    expect(allDayDiff("2026-03-07T00:00:00.000Z", "2026-03-10T00:00:00.000Z")).toBe(3);
    expect(allDayDiff("2026-03-10T00:00:00.000Z", "2026-03-07T00:00:00.000Z")).toBe(-3);
    expect(addAllDays("2026-10-24T00:00:00.000Z", 2).toISOString()).toBe("2026-10-26T00:00:00.000Z");
    expect(addAllDays("2026-01-01T05:00:00.000Z", -1).toISOString()).toBe("2025-12-31T00:00:00.000Z");
  });

  it("places times by the clock, not by elapsed time", () => {
    expect(wallMinutes(new Date(2026, 2, 8, 14, 30))).toBe(870);
    expect(wallMinutes(new Date(2026, 2, 8, 0, 0))).toBe(0);
  });
});
