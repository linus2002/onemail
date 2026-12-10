import { describe, expect, it } from "vitest";
import { expand, formatRRule, parseRRule } from "@/server/apps/recurrence";

const days = (start: string, rule: string, n = 4, tz = "UTC") =>
  expand(new Date(start), parseRRule(rule), new Date("2026-01-01"), new Date("2028-01-01"), 0, [], n, tz).map((d) => d.toISOString().slice(0, 10));

describe("monthly and yearly rules that pick days within the month", () => {
  it("2nd Tuesday, written either way (BYDAY=2TU or BYDAY=TU;BYSETPOS=2)", () => {
    const want = ["2026-01-13", "2026-02-10", "2026-03-10", "2026-04-14"];
    expect(days("2026-01-13T09:00:00Z", "FREQ=MONTHLY;BYDAY=2TU")).toEqual(want);
    expect(days("2026-01-13T09:00:00Z", "FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2")).toEqual(want);
  });
  it("last Friday, last weekday and last day of the month", () => {
    expect(days("2026-01-30T09:00:00Z", "FREQ=MONTHLY;BYDAY=-1FR")).toEqual(["2026-01-30", "2026-02-27", "2026-03-27", "2026-04-24"]);
    expect(days("2026-01-30T09:00:00Z", "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1")).toEqual(["2026-01-30", "2026-02-27", "2026-03-31", "2026-04-30"]);
    expect(days("2026-01-31T09:00:00Z", "FREQ=MONTHLY;BYMONTHDAY=-1")).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
  });
  it("yearly 4th Thursday of November", () => {
    expect(days("2026-11-26T17:00:00Z", "FREQ=YEARLY;BYMONTH=11;BYDAY=4TH", 3)).toEqual(["2026-11-26", "2027-11-25"]);
  });
  it("keeps the wall-clock time in the event's zone across daylight saving", () => {
    const times = expand(new Date("2026-02-10T14:00:00Z"), parseRRule("FREQ=MONTHLY;BYDAY=2TU"), new Date("2026-01-01"), new Date("2027-01-01"), 0, [], 3, "America/New_York");
    // 9:00 in New York: 14:00Z in winter, 13:00Z once daylight saving starts on 8 March.
    expect(times.map((d) => d.toISOString())).toEqual(["2026-02-10T14:00:00.000Z", "2026-03-10T13:00:00.000Z", "2026-04-14T13:00:00.000Z"]);
  });
  it("honours INTERVAL and COUNT", () => {
    expect(days("2026-01-13T09:00:00Z", "FREQ=MONTHLY;INTERVAL=2;COUNT=3;BYDAY=2TU", 9)).toEqual(["2026-01-13", "2026-03-10", "2026-05-12"]);
  });
  it("leaves plain rules as they were", () => {
    expect(days("2026-01-31T09:00:00Z", "FREQ=MONTHLY")).toEqual(["2026-01-31", "2026-03-31", "2026-05-31", "2026-07-31"]);
    expect(days("2026-01-05T09:00:00Z", "FREQ=WEEKLY;BYDAY=MO,WE")).toEqual(["2026-01-05", "2026-01-07", "2026-01-12", "2026-01-14"]);
  });
  it("round-trips the new parts", () => {
    expect(formatRRule(parseRRule("FREQ=MONTHLY;BYDAY=-1FR"))).toBe("FREQ=MONTHLY;BYDAY=-1FR");
    expect(formatRRule(parseRRule("FREQ=YEARLY;BYMONTH=11;BYDAY=4TH"))).toBe("FREQ=YEARLY;BYDAY=4TH;BYMONTH=11");
    expect(formatRRule(parseRRule("FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2"))).toBe("FREQ=MONTHLY;BYDAY=TU;BYSETPOS=2");
  });
});
