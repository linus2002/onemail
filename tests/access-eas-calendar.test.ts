import "./helpers";
import { describe, expect, it } from "vitest";
import { decodeTimeZone, encodeTimeZone, rulesFor, zoneFromDevice, type TzRule } from "@/server/access/eas/timezone";
import { eventData, eventFromData, nthRule, recurrenceFromData } from "@/server/access/eas/items";
import { child, el, kids, textOf, type WNode } from "@/server/access/eas/wbxml";

/** A TIME_ZONE_INFORMATION blob as a phone writes it. */
function blob(o: { bias: number; name?: string; std?: TzRule; dst?: TzRule; dstBias?: number }) {
  const b = Buffer.alloc(172);
  b.writeInt32LE(o.bias, 0);
  if (o.name) { b.write(o.name, 4, 62, "utf16le"); b.write(o.name, 88, 62, "utf16le"); }
  const sys = (at: number, t?: TzRule) => { if (t) { b.writeUInt16LE(t.month, at + 2); b.writeUInt16LE(t.dow, at + 4); b.writeUInt16LE(t.week, at + 6); b.writeUInt16LE(t.hour, at + 8); } };
  sys(68, o.std); sys(152, o.dst);
  b.writeInt32LE(o.dstBias ?? 0, 168);
  return b.toString("base64");
}
const EU = { std: { month: 10, week: 5, dow: 0, hour: 3, minute: 0 }, dst: { month: 3, week: 5, dow: 0, hour: 2, minute: 0 }, dstBias: -60 };
const US = { std: { month: 11, week: 1, dow: 0, hour: 2, minute: 0 }, dst: { month: 3, week: 2, dow: 0, hour: 2, minute: 0 }, dstBias: -60 };

type Row = Parameters<typeof eventData>[0];
const event = (o: Partial<Row>): Row => ({
  id: "00000000-0000-0000-0000-000000000001", calendarId: "00000000-0000-0000-0000-000000000002", uid: "u@test", title: "Standup", description: "", location: "",
  startsAt: new Date("2026-03-10T14:00:00Z"), endsAt: new Date("2026-03-10T14:30:00Z"), allDay: false, timezone: "America/New_York", rrule: null, exdates: [],
  reminderMinutes: null, showAs: "busy", attendees: [], organizer: null, sequence: 0, proposals: [], createdAt: new Date(), updatedAt: new Date(),
  ...o,
} as Row);
const data = (e: Row) => ({ tag: "AirSync:ApplicationData", children: eventData(e, "ann@test", { bodyPrefs: [], mimeSupport: 0 }) }) as WNode;
const recurrence = (e: Row) => child(data(e), "Calendar:Recurrence");

describe("ActiveSync time zones", () => {
  it("writes the event's zone with its daylight-saving rules", () => {
    expect(decodeTimeZone(encodeTimeZone("America/New_York"))).toMatchObject({ stdBias: 300, dstBias: 240, dst: { month: 3, week: 2, dow: 0, hour: 2 }, std: { month: 11, week: 1, dow: 0, hour: 2 } });
    expect(decodeTimeZone(encodeTimeZone("Europe/Berlin"))).toMatchObject({ stdBias: -60, dstBias: -120, dst: { month: 3, week: 5, dow: 0, hour: 2 }, std: { month: 10, week: 5, dow: 0, hour: 3 } });
    expect(decodeTimeZone(encodeTimeZone("Australia/Sydney"))).toMatchObject({ stdBias: -600, dstBias: -660, dst: { month: 10, week: 1 }, std: { month: 4, week: 1 } });
    expect(decodeTimeZone(encodeTimeZone("Asia/Kolkata"))).toMatchObject({ stdBias: -330, dst: null, std: null });
    expect(decodeTimeZone(encodeTimeZone("not/a-zone"))).toMatchObject({ stdBias: 0, dst: null });
  });

  it("reads a phone's zone as an IANA zone with the same rules", () => {
    expect(zoneFromDevice(encodeTimeZone("America/New_York"))).toBe("America/New_York");
    expect(zoneFromDevice(blob({ bias: 300, name: "Eastern Standard Time", ...US }))).toBe("America/New_York");
    // No usable name: any zone with the same rules, the event's own first.
    const eu = zoneFromDevice(blob({ bias: -60, ...EU }))!;
    expect(rulesFor(eu)).toMatchObject({ stdBias: -60, dstBias: -120, dst: { month: 3, week: 5 } });
    expect(zoneFromDevice(blob({ bias: -60, ...EU }), ["Europe/Rome"])).toBe("Europe/Rome");
    expect(zoneFromDevice(blob({ bias: -60, ...EU }), ["America/New_York"])).not.toBe("America/New_York");
    expect(zoneFromDevice(blob({ bias: -345 }))).toBe("Asia/Kathmandu");
    expect(zoneFromDevice(blob({ bias: 0 }))).toBe("UTC");
    // Rules no zone has: UTC.
    expect(zoneFromDevice(blob({ bias: 60, std: { month: 2, week: 3, dow: 4, hour: 1, minute: 0 }, dst: { month: 9, week: 3, dow: 4, hour: 1, minute: 0 }, dstBias: -60 }))).toBe("UTC");
    expect(zoneFromDevice("AAAA")).toBeNull();
  });
});

describe("ActiveSync calendar items", () => {
  it("sends weekly rules with their days and nth-day rules as types 3 and 6", () => {
    // 10:00 in New York on a Tuesday.
    const weekly = recurrence(event({ rrule: "FREQ=WEEKLY" }));
    expect(textOf(weekly, "Calendar:Type")).toBe("1");
    expect(textOf(weekly, "Calendar:DayOfWeek")).toBe(String(1 << 2));
    const monthly = recurrence(event({ rrule: "FREQ=MONTHLY;BYDAY=2TU" }));
    expect([textOf(monthly, "Calendar:Type"), textOf(monthly, "Calendar:WeekOfMonth"), textOf(monthly, "Calendar:DayOfWeek")]).toEqual(["3", "2", String(1 << 2)]);
    expect(textOf(monthly, "Calendar:DayOfMonth")).toBeUndefined();
    const yearly = recurrence(event({ rrule: "FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU" }));
    expect([textOf(yearly, "Calendar:Type"), textOf(yearly, "Calendar:WeekOfMonth"), textOf(yearly, "Calendar:DayOfWeek"), textOf(yearly, "Calendar:MonthOfYear")]).toEqual(["6", "5", "1", "10"]);
    const byDate = recurrence(event({ rrule: "FREQ=MONTHLY" }));
    expect([textOf(byDate, "Calendar:Type"), textOf(byDate, "Calendar:DayOfMonth")]).toEqual(["2", "10"]);
    expect(decodeTimeZone(textOf(data(event({})), "Calendar:TimeZone"))).toMatchObject({ stdBias: 300, dstBias: 240 });
  });

  it("sends an all-day event as midnight in its zone", () => {
    const d = data(event({ allDay: true, startsAt: new Date("2026-07-04T00:00:00Z"), endsAt: new Date("2026-07-05T00:00:00Z"), rrule: "FREQ=YEARLY", exdates: ["2027-07-04T00:00:00.000Z"] }));
    expect(textOf(d, "Calendar:StartTime")).toBe("20260704T040000Z");
    expect(textOf(d, "Calendar:EndTime")).toBe("20260705T040000Z");
    expect(textOf(kids(child(d, "Calendar:Exceptions"), "Calendar:Exception")[0], "Calendar:ExceptionStartTime")).toBe("20270704T040000Z");
  });

  it("reads a phone's zone, all-day dates, nth-day rules and exceptions", () => {
    const berlin = encodeTimeZone("Europe/Berlin");
    const allDay = eventFromData({ tag: "AirSync:ApplicationData", children: [
      el("Calendar:TimeZone", berlin), el("Calendar:AllDayEvent", 1), el("Calendar:Subject", "Holiday"),
      el("Calendar:StartTime", "20260703T220000Z"), el("Calendar:EndTime", "20260704T220000Z"),
    ] });
    expect(allDay).toMatchObject({ timezone: "Europe/Berlin", timezoneSent: true, allDay: true });
    expect(allDay.startsAt!.toISOString()).toBe("2026-07-04T00:00:00.000Z");
    expect(allDay.endsAt!.toISOString()).toBe("2026-07-05T00:00:00.000Z");

    const series = eventFromData({ tag: "AirSync:ApplicationData", children: [
      el("Calendar:TimeZone", encodeTimeZone("America/New_York")), el("Calendar:Subject", "Review"),
      el("Calendar:StartTime", "20260310T140000Z"), el("Calendar:EndTime", "20260310T150000Z"),
      el("Calendar:Recurrence", [el("Calendar:Type", 3), el("Calendar:Interval", 1), el("Calendar:WeekOfMonth", 2), el("Calendar:DayOfWeek", 4)]),
      el("Calendar:Exceptions", [
        el("Calendar:Exception", [el("Calendar:Deleted", 1), el("Calendar:ExceptionStartTime", "20260414T140000Z")]),
        el("Calendar:Exception", [el("Calendar:ExceptionStartTime", "20260512T140000Z"), el("Calendar:StartTime", "20260513T140000Z"), el("Calendar:EndTime", "20260513T150000Z"), el("Calendar:Subject", "Review (moved)")]),
      ]),
    ] }, "America/New_York");
    expect(series.timezone).toBe("America/New_York");
    expect(series.rrule).toBe("FREQ=MONTHLY;BYDAY=2TU");
    expect(series.exceptions).toHaveLength(2);
    expect(series.exceptions[0]).toMatchObject({ deleted: true, changes: {} });
    expect(series.exceptions[0]!.occurrence.toISOString()).toBe("2026-04-14T14:00:00.000Z");
    expect(series.exceptions[1]).toMatchObject({ deleted: false, changes: { title: "Review (moved)" } });
    expect(series.exceptions[1]!.changes.startsAt!.toISOString()).toBe("2026-05-13T14:00:00.000Z");
    // No zone sent: the event's own is kept.
    expect(eventFromData({ tag: "AirSync:ApplicationData", children: [el("Calendar:Subject", "x")] }, "Asia/Tokyo")).toMatchObject({ timezone: "Asia/Tokyo", timezoneSent: false });
  });

  it("maps recurrence types both ways", () => {
    const rec = (...c: WNode[]) => recurrenceFromData(el("Calendar:Recurrence", c));
    expect(rec(el("Calendar:Type", 6), el("Calendar:Interval", 1), el("Calendar:WeekOfMonth", 5), el("Calendar:DayOfWeek", 32), el("Calendar:MonthOfYear", 11))).toBe("FREQ=YEARLY;BYMONTH=11;BYDAY=-1FR");
    expect(rec(el("Calendar:Type", 3), el("Calendar:WeekOfMonth", 5), el("Calendar:DayOfWeek", 62))).toBe("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1");
    expect(rec(el("Calendar:Type", 3), el("Calendar:WeekOfMonth", 5), el("Calendar:DayOfWeek", 127))).toBe("FREQ=MONTHLY;BYMONTHDAY=-1");
    expect(rec(el("Calendar:Type", 0), el("Calendar:DayOfWeek", 62))).toBe("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
    expect(rec(el("Calendar:Type", 1), el("Calendar:Interval", 2), el("Calendar:DayOfWeek", 2 | 8), el("Calendar:Occurrences", 4))).toBe("FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=MO,WE;WKST=SU"); // ActiveSync weeks start on Sunday
    expect(nthRule("FREQ=YEARLY;BYMONTH=11;BYDAY=-1FR")).toEqual({ week: 5, mask: 32, month: 11 });
    expect(nthRule("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1")).toEqual({ week: 5, mask: 62, month: null });
    expect(nthRule("FREQ=MONTHLY;BYMONTHDAY=-1")).toEqual({ week: 5, mask: 127, month: null });
    expect(nthRule("FREQ=WEEKLY;BYDAY=MO")).toBeNull();
  });
});
