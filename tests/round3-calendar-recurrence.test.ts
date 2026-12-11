import "./helpers";
import { describe, expect, it } from "vitest";
import { parseIcs, parseItip } from "@/server/apps/formats";
import { sameRecurrence } from "@/server/apps/recurrence";
import { easCanRepeat } from "@/server/access/eas/items";

const ics = (body: string[], method?: string) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", ...(method ? [`METHOD:${method}`] : []), ...body, "END:VCALENDAR"].join("\r\n");

// Google Calendar export: a DISPLAY alarm with its own DESCRIPTION and SUMMARY, and an EMAIL alarm with an ATTENDEE.
const googleEvent = [
  "BEGIN:VEVENT", "UID:g1@google.com", "DTSTART:20261210T090000Z", "DTEND:20261210T100000Z",
  "SUMMARY:Quarterly review", "DESCRIPTION:Agenda attached", "LOCATION:Room 4",
  "ORGANIZER;CN=Ann:mailto:ann@example.com", "ATTENDEE;CN=Bob;PARTSTAT=NEEDS-ACTION:mailto:bob@example.com",
  "BEGIN:VALARM", "ACTION:DISPLAY", "DESCRIPTION:This is an event reminder", "SUMMARY:Alarm notification", "TRIGGER:-P0DT0H30M0S", "END:VALARM",
  "BEGIN:VALARM", "ACTION:EMAIL", "DESCRIPTION:This is an event reminder", "SUMMARY:Alarm notification",
  "ATTENDEE:mailto:ann@example.com", "TRIGGER:-P0DT0H10M0S", "END:VALARM",
  "END:VEVENT",
];
// Outlook invitation: a reminder before the properties that follow it.
const outlookEvent = [
  "BEGIN:VEVENT", "UID:o1@outlook.com", "SEQUENCE:2", "DTSTART:20261211T150000Z", "DTEND:20261211T153000Z",
  "ORGANIZER;CN=Ann:mailto:ann@example.com", "ATTENDEE;CN=Bob;PARTSTAT=ACCEPTED:mailto:bob@example.com",
  "BEGIN:VALARM", "DESCRIPTION:REMINDER", "TRIGGER;RELATED=START:-PT15M", "ACTION:DISPLAY", "END:VALARM",
  "SUMMARY:Budget sync", "DESCRIPTION:Numbers for Q1", "LOCATION:Teams",
  "END:VEVENT",
];

describe("nested VALARMs don't change the event", () => {
  it("parseIcs keeps a Google export's title and description", () => {
    const [e] = parseIcs(ics(googleEvent));
    expect(e).toMatchObject({ uid: "g1@google.com", title: "Quarterly review", description: "Agenda attached", location: "Room 4" });
  });

  it("parseIcs keeps an Outlook event's title and description, also after the alarm", () => {
    const [e] = parseIcs(ics(outlookEvent));
    expect(e).toMatchObject({ title: "Budget sync", description: "Numbers for Q1", location: "Teams" });
  });

  it("parseItip: an EMAIL alarm's ATTENDEE is not a guest; title and description stay", () => {
    const m = parseItip(ics(googleEvent, "REQUEST"));
    expect(m.events).toHaveLength(1);
    expect(m.events[0]).toMatchObject({ title: "Quarterly review", description: "Agenda attached", organizer: { email: "ann@example.com" } });
    expect(m.events[0]!.attendees.map((a) => a.email)).toEqual(["bob@example.com"]);
  });

  it("parseItip: an Outlook invitation's description isn't REMINDER and its lines after the alarm still count", () => {
    const m = parseItip(ics(outlookEvent, "REQUEST"));
    expect(m.events[0]).toMatchObject({ title: "Budget sync", description: "Numbers for Q1", sequence: 2 });
    expect(m.events[0]!.attendees).toEqual([{ email: "bob@example.com", name: "Bob", partstat: "ACCEPTED" }]);
  });

  it("two events with alarms: each keeps its own properties", () => {
    const events = parseIcs(ics([...googleEvent, ...outlookEvent]));
    expect(events.map((e) => e.title)).toEqual(["Quarterly review", "Budget sync"]);
  });
});

describe("sameRecurrence compares how a series ends", () => {
  // Tuesday 6 January 2026, 9:00 UTC.
  const start = new Date("2026-01-06T09:00:00Z");
  const cases: [string, string][] = [
    ["FREQ=YEARLY;COUNT=20", "FREQ=YEARLY;COUNT=30"],
    ["FREQ=YEARLY;UNTIL=20400101T000000Z", "FREQ=YEARLY;UNTIL=20500101T000000Z"],
    ["FREQ=MONTHLY;COUNT=200", "FREQ=MONTHLY;COUNT=300"],
    ["FREQ=YEARLY;INTERVAL=15", "FREQ=YEARLY;INTERVAL=20"],
    ["FREQ=YEARLY;INTERVAL=11", "FREQ=YEARLY;INTERVAL=12"],
    ["FREQ=DAILY;UNTIL=20400101T000000Z", "FREQ=DAILY;UNTIL=20500101T000000Z"],
  ];
  for (const [a, b] of cases) {
    it(`${a} is not ${b}`, () => {
      expect(sameRecurrence(a, b, start)).toBe(false);
      expect(sameRecurrence(b, a, start)).toBe(false);
    });
  }

  it("FREQ=WEEKLY is FREQ=WEEKLY;BYDAY=<start weekday>, in the event's zone", () => {
    expect(sameRecurrence("FREQ=WEEKLY", "FREQ=WEEKLY;BYDAY=TU", start)).toBe(true);
    expect(sameRecurrence("FREQ=WEEKLY;INTERVAL=2;COUNT=10", "FREQ=WEEKLY;BYDAY=TU;COUNT=10;INTERVAL=2", start)).toBe(true);
    expect(sameRecurrence("FREQ=WEEKLY", "FREQ=WEEKLY;BYDAY=WE", start)).toBe(false);
    // 9:00 UTC on Tuesday is Monday evening in Honolulu.
    expect(sameRecurrence("FREQ=WEEKLY", "FREQ=WEEKLY;BYDAY=MO", start, "Pacific/Honolulu")).toBe(true);
  });

  it("still finds rules written differently that give the same dates", () => {
    expect(sameRecurrence("FREQ=YEARLY", "FREQ=MONTHLY;INTERVAL=12", start)).toBe(true);
    expect(sameRecurrence("FREQ=DAILY;COUNT=3", "FREQ=DAILY;UNTIL=20260108T090000Z", start)).toBe(true);
    expect(sameRecurrence("FREQ=YEARLY;COUNT=20", "FREQ=YEARLY;COUNT=20;WKST=MO", start)).toBe(true);
  });

  it("a plain weekly rule can go to a phone", () => {
    expect(easCanRepeat("FREQ=WEEKLY", { startsAt: start, allDay: false, timezone: "UTC" })).toBe(true);
    expect(easCanRepeat("FREQ=YEARLY;COUNT=30", { startsAt: start, allDay: false, timezone: "UTC" })).toBe(true);
  });
});
