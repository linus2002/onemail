import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { setTransport, type Transport } from "@/server/mail/delivery";
import { ensureDefaultCalendar } from "@/server/apps/routes";
import { createEvent, nextReminderOccurrence } from "@/server/apps/calendar-service";
import { freeBusy } from "@/server/apps/calendar-sharing";
import { freeSlots, savePage } from "@/server/apps/booking-pages";
import { parseItip } from "@/server/apps/formats";
import { ingestRaw } from "@/server/mail/ingest";
import { composeMime } from "@/server/mail/system-send";

const fake: Transport = { async send(_raw, env) { return { accepted: env.to, rejected: [] }; } };
const client = { ip: null, userAgent: null };
let ann: { userId: string; calId: string; email: string };

beforeAll(async () => {
  await resetDb();
  setTransport(fake);
  const a = await register({ orgName: "Busy", domain: "busy.test", localPart: "ann", displayName: "Ann Busy", password: "a-very-strong-password" }, client);
  await verifyDomains();
  ann = { userId: a.user.id, calId: (await ensureDefaultCalendar(a.user.id))[0]!.id, email: "ann@busy.test" };
});

const allDay = (title: string, date: string, timezone: string) => createEvent(ann.userId, {
  calendarId: ann.calId, title, description: "", location: "", startsAt: new Date(`${date}T00:00:00Z`), endsAt: new Date(new Date(`${date}T00:00:00Z`).getTime() + 86_400_000),
  allDay: true, timezone, rrule: null, reminderMinutes: null, attendees: [],
});

describe("all-day busy times near the edge of the asked window", () => {
  it("free/busy shows an all-day day kept in Tokyo when the window ends at its UTC midnight", async () => {
    await allDay("Tokyo holiday", "2027-03-12", "Asia/Tokyo");
    // Its local day is 2027-03-11 15:00Z – 2027-03-12 15:00Z; the UTC view asks for 2027-03-11 only.
    const busy = await freeBusy(ann.userId, [ann.email], new Date("2027-03-11T00:00:00Z"), new Date("2027-03-12T00:00:00Z"));
    expect(busy[ann.email]).toContainEqual({ start: "2027-03-11T15:00:00.000Z", end: "2027-03-12T15:00:00.000Z" });
  });

  it("a booking page doesn't offer an evening slot inside a west-of-UTC all-day busy day", async () => {
    await allDay("LA offsite", "2027-04-16", "America/Los_Angeles"); // a Friday: busy 07:00Z on the 16th – 07:00Z on the 17th
    const page = await savePage(ann.userId, { title: "Calls", slug: "ann-calls", durationMinutes: 30, timezone: "America/Los_Angeles", minNoticeHours: 0, maxDaysAhead: 60,
      hours: { "5": [{ start: "18:00", end: "21:00" }] } });
    // 19:00 in LA on the 16th is 02:00Z on the 17th, after the day's UTC end: a narrow window as confirmBooking uses.
    const at = new Date("2027-04-17T02:00:00Z");
    const slots = await freeSlots(page, new Date(at.getTime() - 1), new Date(at.getTime() + 30 * 60_000 + 1), new Date("2027-04-01T00:00:00Z"));
    expect(slots.map((d) => d.toISOString())).not.toContain(at.toISOString());
  });
});

describe("all-day reminders west of UTC", () => {
  const e = { startsAt: new Date("2027-03-12T00:00:00Z"), endsAt: new Date("2027-03-13T00:00:00Z"), exdates: [], reminderMinutes: 15, allDay: true, timezone: "America/Los_Angeles" };
  it("still has the day's reminder in the evening before, when its UTC midnight has passed", () => {
    // 18:00 on the 11th in LA (02:00Z on the 12th): the day starts at 08:00Z, so its reminder is still ahead.
    const after = new Date("2027-03-12T02:00:00Z");
    expect(nextReminderOccurrence({ ...e, rrule: null }, after)?.toISOString()).toBe("2027-03-12T00:00:00.000Z");
    expect(nextReminderOccurrence({ ...e, rrule: "FREQ=DAILY", startsAt: new Date("2027-03-01T00:00:00Z"), endsAt: new Date("2027-03-02T00:00:00Z") }, after)?.toISOString()).toBe("2027-03-12T00:00:00.000Z");
    // Once its local start has passed, the next day's.
    expect(nextReminderOccurrence({ ...e, rrule: "FREQ=DAILY", startsAt: new Date("2027-03-01T00:00:00Z"), endsAt: new Date("2027-03-02T00:00:00Z") }, new Date("2027-03-12T08:30:00Z"))?.toISOString()).toBe("2027-03-13T00:00:00.000Z");
    expect(nextReminderOccurrence({ ...e, rrule: null }, new Date("2027-03-12T08:30:00Z"))).toBeNull();
  });

  it("schedules it 15 minutes before local midnight", async () => {
    const row = await createEvent(ann.userId, {
      calendarId: ann.calId, title: "LA day", description: "", location: "", startsAt: new Date("2030-03-12T00:00:00Z"), endsAt: new Date("2030-03-13T00:00:00Z"),
      allDay: true, timezone: "America/Los_Angeles", rrule: null, reminderMinutes: 15, attendees: [],
    });
    const jobs = (await getDb().select().from(schema.jobs).where(eq(schema.jobs.queue, "calendar.reminder"))).filter((j) => j.payload.eventId === row.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.runAt.toISOString()).toBe("2030-03-12T06:45:00.000Z"); // PDT: midnight is 07:00Z
  });
});

describe("minimal iTIP replies", () => {
  const cal = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");

  it("reads a REPLY with no SUMMARY or DTSTART, and keeps each VEVENT's own lines", () => {
    const r = parseItip(cal("METHOD:REPLY", "BEGIN:VEVENT", "UID:m1", "SEQUENCE:3", "ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@far.example", "END:VEVENT"));
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ uid: "m1", sequence: 3, attendees: [{ email: "bob@far.example", partstat: "ACCEPTED" }] });
    // A REQUEST whose first VEVENT is skipped (no DTSTART): its ORGANIZER doesn't land on the next one.
    const q = parseItip(cal("METHOD:REQUEST", "BEGIN:VEVENT", "UID:x", "SUMMARY:Broken", "ORGANIZER:mailto:eve@evil.example", "SEQUENCE:9", "END:VEVENT",
      "BEGIN:VEVENT", "UID:y", "SUMMARY:Fine", "DTSTART:20270101T090000Z", "ORGANIZER:mailto:boss@remote.example", "END:VEVENT"));
    expect(q.events).toHaveLength(1);
    expect(q.events[0]).toMatchObject({ uid: "y", sequence: 0, organizer: { email: "boss@remote.example" } });
  });

  it("applies a minimal REPLY to the organizer's event", async () => {
    const ev = await createEvent(ann.userId, {
      calendarId: ann.calId, title: "Review", description: "", location: "", startsAt: new Date("2030-05-01T09:00:00Z"), endsAt: new Date("2030-05-01T10:00:00Z"),
      allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [{ email: "bob@far.example", status: "needs_action" }],
    });
    await drainJobs();
    const ics = cal("PRODID:-//Minimal//EN", "METHOD:REPLY", "BEGIN:VEVENT", `UID:${ev.uid}`, "DTSTAMP:20300401T000000Z", "SEQUENCE:0",
      "ATTENDEE;PARTSTAT=ACCEPTED:mailto:bob@far.example", "END:VEVENT") + "\r\n";
    const raw = await composeMime({ from: "bob@far.example", to: ann.email, subject: "Accepted", text: "x", icalEvent: { method: "REPLY", content: ics } });
    await ingestRaw(raw, { mailFrom: "bob@far.example", rcptTo: [ann.email] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    await drainJobs();
    const row = await getDb().query.events.findFirst({ where: and(eq(schema.events.id, ev.id)) });
    expect(row!.attendees).toEqual([expect.objectContaining({ email: "bob@far.example", status: "accepted" })]);
  });
});
