import "./helpers";
import { describe, expect, it } from "vitest";
import { buildItip, parseIcs, parseItip, toIcs, type IcsEvent } from "@/server/apps/formats";
import { allDayUtc, busySpan, expand, parseRRule } from "@/server/apps/recurrence";
import { meaningfulChange } from "@/server/apps/calendar-service";
import { encodeTimeZone } from "@/server/access/eas/timezone";
import { easCanRepeat, eventData, eventFromData, nthRule, recurrenceFromData } from "@/server/access/eas/items";
import { child, el, textOf, type WNode } from "@/server/access/eas/wbxml";

const weekly: IcsEvent = {
  uid: "standup@test", title: "Standup", description: "", location: "", allDay: false, rrule: "FREQ=WEEKLY;COUNT=6",
  // Monday 2 March 2026, 9:00 in New York (EST, UTC-5); daylight saving starts on 8 March.
  startsAt: new Date("2026-03-02T14:00:00Z"), endsAt: new Date("2026-03-02T14:30:00Z"),
  exdates: ["2026-03-16T13:00:00.000Z"], timeZone: "America/New_York",
};

describe("iCalendar export keeps the event's zone", () => {
  it("writes local times with TZID and a VTIMEZONE, and reads them back", () => {
    const ics = toIcs([weekly]);
    expect(ics).toContain("DTSTART;TZID=America/New_York:20260302T090000");
    expect(ics).toContain("DTEND;TZID=America/New_York:20260302T093000");
    expect(ics).toContain("EXDATE;TZID=America/New_York:20260316T090000");
    expect(ics).toMatch(/BEGIN:VTIMEZONE\r\nTZID:America\/New_York\r\n/);
    expect(ics).toContain("RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU");
    expect(ics).toContain("RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU");
    expect(ics).toContain("TZOFFSETTO:-0400");
    expect(ics.indexOf("BEGIN:VTIMEZONE")).toBeLessThan(ics.indexOf("BEGIN:VEVENT"));

    const [back] = parseIcs(ics);
    expect(back).toMatchObject({ timeZone: "America/New_York", allDay: false, rrule: "FREQ=WEEKLY;COUNT=6" });
    expect(back!.startsAt.toISOString()).toBe(weekly.startsAt.toISOString());
    expect(back!.endsAt.toISOString()).toBe(weekly.endsAt.toISOString());
    expect(back!.exdates).toEqual(["2026-03-16T13:00:00.000Z"]);
    // Repeats stay at 9:00 local after the change to daylight saving (14:00Z, then 13:00Z).
    const occ = expand(back!.startsAt, parseRRule(back!.rrule!), new Date("2026-01-01T00:00:00Z"), new Date("2026-12-31T00:00:00Z"), 0, back!.exdates, 100, back!.timeZone!);
    expect(occ.map((d) => d.toISOString())).toEqual(["2026-03-02T14:00:00.000Z", "2026-03-09T13:00:00.000Z", "2026-03-23T13:00:00.000Z", "2026-03-30T13:00:00.000Z", "2026-04-06T13:00:00.000Z"]);
  });

  it("reads the zone of stored rows (events.timezone) and keeps UTC and all-day events as they were", () => {
    const row = { ...weekly, timeZone: undefined, timezone: "Europe/Berlin" };
    const ics = toIcs([row, { ...weekly, uid: "utc@test", timeZone: "UTC" }, { ...weekly, uid: "day@test", allDay: true, startsAt: new Date("2026-07-04T00:00:00Z"), endsAt: new Date("2026-07-05T00:00:00Z"), exdates: [] }]);
    expect(ics).toContain("DTSTART;TZID=Europe/Berlin:20260302T150000");
    expect(ics).toContain("BYDAY=-1SU");
    expect(ics).toContain("DTSTART:20260302T140000Z");
    expect(ics).toContain("DTSTART;VALUE=DATE:20260704");
    expect(ics.match(/BEGIN:VTIMEZONE/g)).toHaveLength(1);
    const back = parseIcs(ics);
    expect(back.map((e) => e.timeZone)).toEqual(["Europe/Berlin", "UTC", null]);
    expect(back[0]!.startsAt.toISOString()).toBe(weekly.startsAt.toISOString());
  });

  it("writes zones without daylight saving as a fixed offset", () => {
    const ics = toIcs([{ ...weekly, timeZone: "Asia/Kolkata" }]);
    expect(ics).toContain("DTSTART;TZID=Asia/Kolkata:20260302T193000");
    expect(ics).toMatch(/BEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:\+0530\r\nTZOFFSETTO:\+0530/);
    expect(parseIcs(ics)[0]!.startsAt.toISOString()).toBe(weekly.startsAt.toISOString());
  });

  it("sends invitations in the zone, so a guest's copy keeps it", () => {
    const ics = buildItip("REQUEST", { ...weekly, sequence: 1, organizer: { email: "ann@test" }, attendees: [{ email: "bob@test", partstat: "NEEDS-ACTION" }] });
    expect(ics).toContain("DTSTART;TZID=America/New_York:20260302T090000");
    const one = buildItip("CANCEL", { ...weekly, recurrenceId: new Date("2026-03-23T13:00:00Z"), sequence: 2, organizer: { email: "ann@test" }, attendees: [] });
    expect(one).toContain("RECURRENCE-ID;TZID=America/New_York:20260323T090000");
    const m = parseItip(ics);
    expect(m.method).toBe("REQUEST");
    expect(m.events[0]).toMatchObject({ timeZone: "America/New_York", sequence: 1, organizer: { email: "ann@test" }, attendees: [{ email: "bob@test" }] });
    expect(m.events[0]!.startsAt.toISOString()).toBe(weekly.startsAt.toISOString());
    expect(parseItip(one).events[0]!.recurrenceId!.toISOString()).toBe("2026-03-23T13:00:00.000Z");
  });
});

describe("all-day events are kept as UTC dates", () => {
  it("normalises local midnights to the UTC midnight of the same date, and leaves UTC dates and timed events alone", () => {
    const ny = allDayUtc({ allDay: true, startsAt: new Date("2026-07-04T04:00:00Z"), endsAt: new Date("2026-07-06T04:00:00Z") }, "America/New_York");
    expect([ny.startsAt.toISOString(), ny.endsAt.toISOString()]).toEqual(["2026-07-04T00:00:00.000Z", "2026-07-06T00:00:00.000Z"]);
    const tokyo = allDayUtc({ allDay: true, startsAt: new Date("2026-07-03T15:00:00Z"), endsAt: new Date("2026-07-03T15:00:00Z") }, "Asia/Tokyo");
    expect([tokyo.startsAt.toISOString(), tokyo.endsAt.toISOString()]).toEqual(["2026-07-04T00:00:00.000Z", "2026-07-05T00:00:00.000Z"]);
    const utc = { allDay: true, startsAt: new Date("2026-07-04T00:00:00Z"), endsAt: new Date("2026-07-05T00:00:00Z") };
    expect(allDayUtc(utc, "America/New_York")).toBe(utc);
    const timed = { allDay: false, startsAt: new Date("2026-07-04T04:00:00Z"), endsAt: new Date("2026-07-04T05:00:00Z") };
    expect(allDayUtc(timed, "America/New_York")).toBe(timed);
  });

  it("counts an all-day date as busy for the owner's local day", () => {
    expect(busySpan({ allDay: true, timezone: "America/New_York" }, new Date("2026-07-04T00:00:00Z"), 86_400_000).map((t) => new Date(t).toISOString()))
      .toEqual(["2026-07-04T04:00:00.000Z", "2026-07-05T04:00:00.000Z"]);
    expect(busySpan({ allDay: false, timezone: "America/New_York" }, new Date("2026-07-04T14:00:00Z"), 3_600_000)).toEqual([Date.parse("2026-07-04T14:00:00Z"), Date.parse("2026-07-04T15:00:00Z")]);
  });
});

describe("daily rules with days", () => {
  it("repeats only on the days named, and counts only those", () => {
    // Friday 11 December 2026, 9:00 UTC.
    const occ = expand(new Date("2026-12-11T09:00:00Z"), parseRRule("FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR;COUNT=5"), new Date("2026-12-01T00:00:00Z"), new Date("2027-01-31T00:00:00Z"));
    expect(occ.map((d) => d.toISOString().slice(0, 10))).toEqual(["2026-12-11", "2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17"]);
    const open = expand(new Date("2026-12-11T09:00:00Z"), parseRRule("FREQ=DAILY;BYDAY=SA,SU"), new Date("2026-12-01T00:00:00Z"), new Date("2026-12-21T00:00:00Z"));
    expect(open.map((d) => d.getUTCDay())).toEqual([6, 0, 6, 0]);
  });
});

type Row = Parameters<typeof eventData>[0];
const event = (o: Partial<Row>): Row => ({
  id: "00000000-0000-0000-0000-000000000001", calendarId: "00000000-0000-0000-0000-000000000002", uid: "u@test", title: "Standup", description: "", location: "",
  startsAt: new Date("2026-03-10T14:00:00Z"), endsAt: new Date("2026-03-10T14:30:00Z"), allDay: false, timezone: "America/New_York", rrule: null, exdates: [],
  reminderMinutes: null, showAs: "busy", attendees: [], organizer: null, sequence: 0, proposals: [], createdAt: new Date(), updatedAt: new Date(),
  ...o,
} as Row);
const data = (e: Row) => ({ tag: "AirSync:ApplicationData", children: eventData(e, "ann@test", { bodyPrefs: [], mimeSupport: 0 }) }) as WNode;
const fromDevice = (zone: string, current: string, start = "20260115T140000Z") => eventFromData({ tag: "AirSync:ApplicationData", children: [
  el("Calendar:TimeZone", encodeTimeZone(zone)), el("Calendar:Subject", "Standup"), el("Calendar:StartTime", start), el("Calendar:EndTime", start.replace("T14", "T15")),
] }, current);

describe("ActiveSync: zones sent back by phones", () => {
  it("keeps the event's zone for the old all-zero blob or a zone with the same clock all year, takes one that really differs", () => {
    // The unnamed all-zero blob every event used to be sent with: the phone just echoes it back.
    const legacy = eventFromData({ tag: "AirSync:ApplicationData", children: [
      el("Calendar:TimeZone", Buffer.alloc(172).toString("base64")), el("Calendar:Subject", "Standup"), el("Calendar:StartTime", "20260115T140000Z"), el("Calendar:EndTime", "20260115T150000Z"),
    ] }, "America/New_York");
    expect(legacy.timezone).toBe("America/New_York");
    // A real UTC zone (Iceland, Ghana) is a choice the phone made: taken (round 2).
    expect(fromDevice("UTC", "America/New_York").timezone).toBe("UTC");
    // Bogota is UTC-5 all year, New York only in winter: a different clock half the year, so the phone's zone wins (round 2).
    expect(fromDevice("America/Bogota", "America/New_York").timezone).toBe("America/Bogota");
    // Paris and Berlin keep the same clock all year: the event's zone stays.
    expect(fromDevice("Europe/Paris", "Europe/Berlin").timezone).toBe("Europe/Berlin");
    expect(fromDevice("Europe/Berlin", "America/New_York").timezone).toBe("Europe/Berlin");
    // A UTC event takes the phone's zone; a new event (no current zone) too.
    expect(fromDevice("Europe/Berlin", "UTC").timezone).toBe("Europe/Berlin");
    expect(fromDevice("UTC", "UTC").timezone).toBe("UTC");
  });

  it("doesn't count a zone with the same clock as a change for guests", () => {
    const e = { title: "x", description: "", location: "", startsAt: new Date("2026-03-10T14:00:00Z"), endsAt: new Date("2026-03-10T15:00:00Z"), allDay: false, rrule: "FREQ=WEEKLY", timezone: "Europe/Berlin" };
    expect(meaningfulChange(e, { ...e, timezone: "Europe/Paris" })).toBe(false);
    expect(meaningfulChange(e, { ...e, timezone: "America/New_York" })).toBe(true);
    expect(meaningfulChange(e, { ...e, timezone: "Europe/London" })).toBe(true);
  });
});

describe("ActiveSync: all-day series end dates", () => {
  it("sends Until as midnight in the event's zone and reads it back as the date", () => {
    const d = data(event({ allDay: true, startsAt: new Date("2026-07-04T00:00:00Z"), endsAt: new Date("2026-07-05T00:00:00Z"), rrule: "FREQ=YEARLY;UNTIL=20280704T000000Z" }));
    const rec = child(d, "Calendar:Recurrence")!;
    expect(textOf(rec, "Calendar:Until")).toBe("20280704T040000Z");
    expect(textOf(d, "Calendar:StartTime")).toBe("20260704T040000Z");
    // The phone sends it back as it got it.
    const back = eventFromData(d, "America/New_York");
    expect(back.rrule).toBe("FREQ=YEARLY;UNTIL=20280704T000000Z");
    const occ = expand(back.startsAt!, parseRRule(back.rrule!), new Date("2026-01-01T00:00:00Z"), new Date("2030-01-01T00:00:00Z"));
    expect(occ).toHaveLength(3);
    // Timed series keep Until as sent.
    expect(recurrenceFromData(el("Calendar:Recurrence", [el("Calendar:Type", 0), el("Calendar:Until", "20260320T140000Z")]))).toBe("FREQ=DAILY;UNTIL=20260320T140000Z");
  });
});

describe("ActiveSync: nth-day rules a phone can't hold", () => {
  it("maps only -1 to the last week, and sends the 5th or 2nd-to-last without a rule", () => {
    expect(nthRule("FREQ=MONTHLY;BYDAY=-1FR")).toEqual({ week: 5, mask: 32, month: null });
    expect(nthRule("FREQ=MONTHLY;BYDAY=4FR")).toEqual({ week: 4, mask: 32, month: null });
    expect(nthRule("FREQ=MONTHLY;BYDAY=5FR")).toBe(false);
    expect(nthRule("FREQ=MONTHLY;BYDAY=-2MO")).toBe(false);
    expect(nthRule("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2")).toBe(false);
    expect(easCanRepeat("FREQ=MONTHLY;BYDAY=5FR")).toBe(false);
    expect(easCanRepeat("FREQ=MONTHLY;BYDAY=2TU")).toBe(true);
    expect(easCanRepeat("FREQ=WEEKLY;BYDAY=MO")).toBe(true);
    const d = data(event({ rrule: "FREQ=MONTHLY;BYDAY=5FR", exdates: ["2026-05-29T13:00:00.000Z"] }));
    expect(child(d, "Calendar:Recurrence")).toBeUndefined();
    expect(child(d, "Calendar:Exceptions")).toBeUndefined();
    expect(child(data(event({ rrule: "FREQ=MONTHLY;BYDAY=-1FR" })), "Calendar:Recurrence")).toBeDefined();
  });

  it("sends a daily rule's days", () => {
    const rec = child(data(event({ rrule: "FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR" })), "Calendar:Recurrence");
    expect([textOf(rec, "Calendar:Type"), textOf(rec, "Calendar:DayOfWeek")]).toEqual(["0", "62"]);
  });
});
