import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { setTransport, type Transport } from "@/server/mail/delivery";
import { ensureDefaultCalendar } from "@/server/apps/routes";
import { createEvent, meaningfulChange, rsvp, updateEvent, type EventInput } from "@/server/apps/calendar-service";
import { buildItip, parseIcs, parseItip, type ItipEvent } from "@/server/apps/formats";
import { expand, overrideUid, parseIcsDateTime, parseRRule, resolveTzid } from "@/server/apps/recurrence";
import { bookingToken, confirmBooking, savePage } from "@/server/apps/booking-pages";
import { ingestRaw } from "@/server/mail/ingest";
import { composeMime } from "@/server/mail/system-send";

const cal = (...lines: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...lines, "END:VCALENDAR"].join("\r\n");

describe("iCalendar time zones (TZID)", () => {
  it("reads TZID local times in that zone, Z as UTC, DATE as all-day", () => {
    const [e] = parseIcs(cal("BEGIN:VEVENT", "UID:a", "SUMMARY:NY", "DTSTART;TZID=America/New_York:20261210T090000", "DTEND;TZID=America/New_York:20261210T100000", "END:VEVENT"));
    expect(e!.startsAt.toISOString()).toBe("2026-12-10T14:00:00.000Z");
    expect(e!.endsAt.toISOString()).toBe("2026-12-10T15:00:00.000Z");
    expect(e!.timeZone).toBe("America/New_York");
    const [z] = parseIcs(cal("BEGIN:VEVENT", "UID:b", "SUMMARY:Z", "DTSTART:20261210T090000Z", "END:VEVENT"));
    expect(z!.startsAt.toISOString()).toBe("2026-12-10T09:00:00.000Z");
    expect(z!.timeZone).toBe("UTC");
    const [d] = parseIcs(cal("BEGIN:VEVENT", "UID:c", "SUMMARY:D", "DTSTART;VALUE=DATE:20261210", "END:VEVENT"));
    expect(d).toMatchObject({ allDay: true, timeZone: null });
    expect(d!.startsAt.toISOString()).toBe("2026-12-10T00:00:00.000Z");
  });

  it("maps Windows zone names and vendor paths, and reads floating / unknown zones in the fallback zone", () => {
    expect(resolveTzid("Eastern Standard Time")).toBe("America/New_York");
    expect(resolveTzid("\"W. Europe Standard Time\"")).toBe("Europe/Berlin");
    expect(resolveTzid("/mozilla.org/20050126_1/Europe/Paris")).toBe("Europe/Paris");
    expect(resolveTzid("Nowhere Standard Time")).toBeNull();
    expect(parseIcsDateTime("20260710T090000", { TZID: "Eastern Standard Time" }).date.toISOString()).toBe("2026-07-10T13:00:00.000Z"); // EDT
    expect(parseIcsDateTime("20260710T090000", {}, "Europe/Berlin").date.toISOString()).toBe("2026-07-10T07:00:00.000Z");
    expect(parseIcsDateTime("20260710T090000", { TZID: "Nowhere" }).date.toISOString()).toBe("2026-07-10T09:00:00.000Z");
  });

  it("keeps a repeating TZID event at its local time across daylight saving, and reads EXDATE in its zone", () => {
    const [e] = parseIcs(cal("BEGIN:VEVENT", "UID:r", "SUMMARY:Weekly", "DTSTART;TZID=America/New_York:20261026T090000", "RRULE:FREQ=WEEKLY;COUNT=3",
      "EXDATE;TZID=America/New_York:20261109T090000", "END:VEVENT"));
    const occ = expand(e!.startsAt, parseRRule(e!.rrule!), new Date("2026-10-01T00:00:00Z"), new Date("2026-12-01T00:00:00Z"), 0, e!.exdates, 10, e!.timeZone!);
    // US clocks go back on 2026-11-01: 09:00 EDT is 13:00Z, 09:00 EST is 14:00Z.
    expect(occ.map((d) => d.toISOString())).toEqual(["2026-10-26T13:00:00.000Z", "2026-11-02T14:00:00.000Z"]);
  });

  it("iTIP messages carry RECURRENCE-ID in the event's zone", () => {
    const p = parseItip(cal("METHOD:REQUEST", "BEGIN:VEVENT", "UID:s", "SUMMARY:Moved", "RECURRENCE-ID;TZID=Europe/Berlin:20261215T100000", "DTSTART;TZID=Europe/Berlin:20261215T150000", "SEQUENCE:2", "END:VEVENT"));
    expect(p.events[0]!.recurrenceId!.toISOString()).toBe("2026-12-15T09:00:00.000Z");
    expect(p.events[0]!.startsAt.toISOString()).toBe("2026-12-15T14:00:00.000Z");
  });
});

describe("what counts as a change for guests", () => {
  const base = { title: "T", description: "D", location: "L", startsAt: new Date("2027-01-01T09:00:00Z"), endsAt: new Date("2027-01-01T10:00:00Z"), allDay: false, rrule: null, timezone: "UTC" };
  it("time, place, title, description and repeat rule count; a zone change only for repeating events", () => {
    expect(meaningfulChange(base, { ...base })).toBe(false);
    expect(meaningfulChange(base, { ...base, timezone: "Europe/Paris" })).toBe(false);
    expect(meaningfulChange(base, { ...base, location: "M" })).toBe(true);
    expect(meaningfulChange(base, { ...base, startsAt: new Date("2027-01-01T09:30:00Z") })).toBe(true);
    expect(meaningfulChange(base, { ...base, rrule: "FREQ=DAILY" })).toBe(true);
    expect(meaningfulChange({ ...base, rrule: "FREQ=DAILY" }, { ...base, rrule: "FREQ=DAILY", timezone: "Europe/Paris" })).toBe(true);
  });
});

// ---------------------------------------------------------------- database
const remote: { to: string[]; raw: string }[] = [];
const fake: Transport = { async send(raw, env) { remote.push({ to: env.to, raw: raw.toString() }); return { accepted: env.to, rejected: [] }; } };
const client = { ip: null, userAgent: null };
let org: { userId: string; calId: string };
let att: { userId: string; mailboxId: string };

beforeAll(async () => {
  await resetDb();
  setTransport(fake);
  const a = await register({ orgName: "Org", domain: "org.test", localPart: "olivia", displayName: "Olivia Org", password: "a-very-strong-password" }, client);
  const b = await register({ orgName: "Att", domain: "att.test", localPart: "adam", displayName: "Adam Att", password: "a-very-strong-password" }, client);
  await verifyDomains();
  org = { userId: a.user.id, calId: (await ensureDefaultCalendar(a.user.id))[0]!.id };
  att = { userId: b.user.id, mailboxId: b.mailbox.id };
});

const BOSS = "boss@remote.example";
async function fromBoss(method: "REQUEST" | "CANCEL", events: ItipEvent[], subject: string) {
  // Several VEVENTs in one message (e.g. a series and changed dates of it).
  const blocks = events.map((e) => /BEGIN:VEVENT[\s\S]*END:VEVENT\r\n/.exec(buildItip(method, e))![0]);
  const ics = buildItip(method, events[0]!).replace(/BEGIN:VEVENT[\s\S]*END:VEVENT\r\n/, blocks.join(""));
  const raw = await composeMime({ from: BOSS, to: "adam@att.test", subject, text: "x", icalEvent: { method, content: ics } });
  await ingestRaw(raw, { mailFrom: BOSS, rcptTo: ["adam@att.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
  await drainJobs();
}
async function inboxMail(subject: string) {
  const f = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, att.mailboxId), eq(schema.folders.kind, "inbox")) });
  return (await getDb().select().from(schema.messages).where(eq(schema.messages.folderId, f!.id))).find((m) => m.subject === subject)!;
}
const attEvents = async () => (await getDb().select().from(schema.events).where(eq(schema.events.organizer, BOSS)));

describe("one changed date of a repeating invitation (RECURRENCE-ID)", () => {
  const start = new Date("2027-01-04T14:00:00Z"); // Monday 09:00 New York
  const series: ItipEvent = { uid: "weekly@remote.example", title: "Weekly sync", description: "", location: "", startsAt: start, endsAt: new Date(start.getTime() + 3600_000), allDay: false,
    rrule: "FREQ=WEEKLY", sequence: 0, organizer: { email: BOSS }, attendees: [{ email: "adam@att.test", partstat: "NEEDS-ACTION" }] };
  const rid = new Date(start.getTime() + 7 * 86400_000);

  it("moving one date keeps the series and adds that date as its own event", async () => {
    await fromBoss("REQUEST", [series], "Weekly sync");
    await rsvp(att.userId, att.mailboxId, (await inboxMail("Weekly sync")).id, "accepted");
    const moved = { ...series, rrule: null, recurrenceId: rid, sequence: 1, startsAt: new Date(rid.getTime() + 3 * 3600_000), endsAt: new Date(rid.getTime() + 4 * 3600_000), title: "Weekly sync (moved)" };
    await fromBoss("REQUEST", [moved], "Weekly sync moved");
    const rows = await attEvents();
    const master = rows.find((e) => e.uid === series.uid)!;
    expect(master).toMatchObject({ rrule: "FREQ=WEEKLY", title: "Weekly sync" });
    expect(master.startsAt.toISOString()).toBe(start.toISOString());
    expect(master.exdates).toContain(rid.toISOString());
    const ov = rows.find((e) => e.uid === overrideUid(series.uid, rid))!;
    expect(ov).toMatchObject({ rrule: null, title: "Weekly sync (moved)", sequence: 1 });
    expect(ov.startsAt.toISOString()).toBe(new Date(rid.getTime() + 3 * 3600_000).toISOString());
    expect(ov.attendees.find((a) => a.email === "adam@att.test")?.status).toBe("accepted");
  });

  it("cancelling one date hides only that date; cancelling a moved date removes its event", async () => {
    const third = new Date(start.getTime() + 14 * 86400_000);
    await fromBoss("CANCEL", [{ ...series, rrule: null, recurrenceId: third, sequence: 2 }, { ...series, rrule: null, recurrenceId: rid, sequence: 2 }], "Weekly sync cancelled");
    const rows = await attEvents();
    const master = rows.find((e) => e.uid === series.uid)!;
    expect(master.rrule).toBe("FREQ=WEEKLY");
    expect(master.exdates).toEqual(expect.arrayContaining([rid.toISOString(), third.toISOString()]));
    expect(rows.some((e) => e.uid === overrideUid(series.uid, rid))).toBe(false);
  });
});

describe("edits that only matter to the organizer", () => {
  it("changing only the reminder sends nothing and keeps the SEQUENCE", async () => {
    const at = new Date(Date.now() + 5 * 86400_000);
    const input: EventInput = { calendarId: org.calId, title: "Budget", description: "", location: "", startsAt: at, endsAt: new Date(at.getTime() + 3600_000), allDay: false,
      timezone: "UTC", rrule: null, reminderMinutes: 10, attendees: [{ email: "guest@remote.example", status: "needs_action" }] };
    const e = await createEvent(org.userId, input);
    await drainJobs();
    remote.length = 0;
    const same = await updateEvent(org.userId, e.id, { ...input, reminderMinutes: 60 });
    await drainJobs();
    expect(same.sequence).toBe(e.sequence);
    expect(remote).toHaveLength(0);
    const moved = await updateEvent(org.userId, e.id, { ...input, reminderMinutes: 60, location: "Room 9" });
    await drainJobs();
    expect(moved.sequence).toBe(e.sequence + 1);
    expect(remote.some((r) => r.to.includes("guest@remote.example") && /METHOD:REQUEST/.test(r.raw))).toBe(true);
  });
});

describe("booking links", () => {
  it("a confirmation link books once: after the owner deletes the booking, it can't recreate it", async () => {
    const page = await savePage(org.userId, { title: "Chat", slug: "olivia-chat", durationMinutes: 30, timezone: "UTC", minNoticeHours: 0, maxDaysAhead: 30,
      hours: { "0": [{ start: "00:00", end: "23:30" }], "1": [{ start: "00:00", end: "23:30" }], "2": [{ start: "00:00", end: "23:30" }], "3": [{ start: "00:00", end: "23:30" }], "4": [{ start: "00:00", end: "23:30" }], "5": [{ start: "00:00", end: "23:30" }], "6": [{ start: "00:00", end: "23:30" }] } });
    const day = new Date(Date.now() + 3 * 86400_000);
    const startsAt = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 20, 0));
    const token = bookingToken(page, { startsAt, name: "Val", email: "val@far.example", note: "" });
    const r = await confirmBooking("olivia-chat", token);
    expect(r).not.toHaveProperty("already");
    const ev = await getDb().query.events.findFirst({ where: eq(schema.events.title, "Chat: Val") });
    await getDb().delete(schema.events).where(eq(schema.events.id, ev!.id));
    expect(await confirmBooking("olivia-chat", token)).toMatchObject({ already: true });
    expect(await getDb().query.events.findFirst({ where: eq(schema.events.title, "Chat: Val") })).toBeUndefined();
  });
});
