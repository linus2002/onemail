import { describe, expect, it } from "vitest";
import { expand, occurrenceZone, parseRRule } from "@/server/apps/recurrence";

describe("all-day repeating events", () => {
  it("repeat by date in UTC whatever the event's zone, so cancelled dates keep matching across daylight saving", () => {
    const e = { allDay: true, timezone: "America/New_York", startsAt: new Date("2026-03-02T00:00:00Z") };
    expect(occurrenceZone(e)).toBe("UTC");
    const days = expand(e.startsAt, parseRRule("FREQ=WEEKLY"), new Date("2026-03-01"), new Date("2026-03-31"), 0, ["2026-03-16T00:00:00.000Z"], 10, occurrenceZone(e));
    // Every Monday at UTC midnight (the all-day convention), the 16th left out, before and after the 8 March change.
    expect(days.map((d) => d.toISOString())).toEqual(["2026-03-02T00:00:00.000Z", "2026-03-09T00:00:00.000Z", "2026-03-23T00:00:00.000Z", "2026-03-30T00:00:00.000Z"]);
  });
  it("timed events keep their own zone", () => {
    expect(occurrenceZone({ allDay: false, timezone: "Europe/Paris" })).toBe("Europe/Paris");
    expect(occurrenceZone({ timezone: null })).toBe("UTC");
  });
});
