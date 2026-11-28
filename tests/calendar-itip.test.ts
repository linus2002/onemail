import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { setTransport, type Transport } from "@/server/mail/delivery";
import { ensureDefaultCalendar } from "@/server/apps/routes";
import { createEvent, deleteEvent, getInvitation, nextReminderOccurrence, rsvp, updateEvent, type EventInput } from "@/server/apps/calendar-service";
import { buildItip, parseItip } from "@/server/apps/formats";
import { ingestRaw } from "@/server/mail/ingest";
import { composeMime } from "@/server/mail/system-send";

const client = { ip: null, userAgent: null };
const remote: { to: string[]; raw: string }[] = [];
const fake: Transport = { async send(raw, env) { remote.push({ to: env.to, raw: raw.toString() }); return { accepted: env.to, rejected: [] }; } };
let org: { userId: string; mailboxId: string; calId: string };
let att: { userId: string; mailboxId: string };

async function inbox(mailboxId: string) {
  const inboxF = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.kind, "inbox")) });
  return getDb().select().from(schema.messages).where(eq(schema.messages.folderId, inboxF!.id));
}
const input = (over: Partial<EventInput> = {}): EventInput => ({
  calendarId: org.calId, title: "Design review", description: "Agenda inside", location: "Room 2", startsAt: new Date(Date.now() + 3 * 86400_000),
  endsAt: new Date(Date.now() + 3 * 86400_000 + 3600_000), allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], ...over,
});

beforeAll(async () => {
  await resetDb();
  setTransport(fake);
  const a = await register({ orgName: "Org", domain: "org.test", localPart: "olivia", displayName: "Olivia Org", password: "a-very-strong-password" }, client);
  const b = await register({ orgName: "Att", domain: "att.test", localPart: "adam", displayName: "Adam Att", password: "a-very-strong-password" }, client);
  org = { userId: a.user.id, mailboxId: a.mailbox.id, calId: (await ensureDefaultCalendar(a.user.id))[0]!.id };
  att = { userId: b.user.id, mailboxId: b.mailbox.id };
});

describe("iTIP format", () => {
  it("round-trips organizer, attendees, partstat and sequence", () => {
    const ics = buildItip("REQUEST", { uid: "x@y", title: "T", description: "", location: "", startsAt: new Date("2026-12-01T10:00:00Z"), endsAt: new Date("2026-12-01T11:00:00Z"), allDay: false, rrule: null, sequence: 3,
      organizer: { email: "o@x.io", name: "O" }, attendees: [{ email: "a@x.io", partstat: "ACCEPTED" }, { email: "b@x.io", name: "B, Jr", partstat: "NEEDS-ACTION" }] });
    const p = parseItip(ics);
    expect(p.method).toBe("REQUEST");
    expect(p.events[0]).toMatchObject({ uid: "x@y", sequence: 3, organizer: { email: "o@x.io", name: "O" }, attendees: [{ email: "a@x.io", partstat: "ACCEPTED" }, { email: "b@x.io", partstat: "NEEDS-ACTION" }] });
  });
});

describe("invitations", () => {
  let eventId: string;
  it("sends a REQUEST to local and remote attendees", async () => {
    const e = await createEvent(org.userId, input({ attendees: [{ email: "adam@att.test", status: "needs_action" }, { email: "ext@remote.example", status: "needs_action" }, { email: "olivia@org.test", status: "needs_action" }] }));
    eventId = e.id;
    expect(e.attendees.map((a) => a.email)).toEqual(["adam@att.test", "ext@remote.example"]); // organizer removed from guest list
    await drainJobs();
    const mail = (await inbox(att.mailboxId)).find((m) => m.subject.startsWith("Invitation: Design review"));
    expect(mail).toBeTruthy();
    expect(remote.some((r) => r.to.includes("ext@remote.example") && /METHOD:REQUEST/.test(r.raw) && /text\/calendar/i.test(r.raw))).toBe(true);
    const inv = await getInvitation(att.userId, att.mailboxId, mail!.id);
    expect(inv).toMatchObject({ method: "REQUEST", title: "Design review", location: "Room 2", organizer: { email: "olivia@org.test" }, myStatus: "needs_action", inCalendar: false });
  });

  it("accepting adds the event to the attendee's calendar and updates the organizer via REPLY", async () => {
    const mail = (await inbox(att.mailboxId)).find((m) => m.subject.startsWith("Invitation: Design review"))!;
    await rsvp(att.userId, att.mailboxId, mail.id, "accepted");
    const copy = (await getDb().select().from(schema.events).where(eq(schema.events.organizer, "olivia@org.test")))[0];
    expect(copy).toMatchObject({ title: "Design review", organizer: "olivia@org.test" });
    expect((await getInvitation(att.userId, att.mailboxId, mail.id))).toMatchObject({ myStatus: "accepted", inCalendar: true });
    await drainJobs(); // organizer ingests the REPLY → calendar.itip job
    const ev = await getDb().query.events.findFirst({ where: eq(schema.events.id, eventId) });
    expect(ev!.attendees.find((a) => a.email === "adam@att.test")?.status).toBe("accepted");
    const notes = await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, org.userId));
    expect(notes.some((n) => n.title.includes("accepted"))).toBe(true);
  });

  it("ignores a spoofed REPLY from a non-attendee", async () => {
    const ev = (await getDb().query.events.findFirst({ where: eq(schema.events.id, eventId) }))!;
    const ics = buildItip("REPLY", { ...ev, organizer: { email: "olivia@org.test" }, attendees: [{ email: "adam@att.test", partstat: "DECLINED" }] });
    const raw = await composeMime({ from: "mallory@evil.example", to: "olivia@org.test", subject: "Declined", text: "x", icalEvent: { method: "REPLY", content: ics } });
    await ingestRaw(raw, { mailFrom: "mallory@evil.example", rcptTo: ["olivia@org.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    await drainJobs();
    const after = await getDb().query.events.findFirst({ where: eq(schema.events.id, eventId) });
    expect(after!.attendees.find((a) => a.email === "adam@att.test")?.status).toBe("accepted");
  });

  it("organizer updates propagate to the attendee's copy; removed guests get CANCEL", async () => {
    remote.length = 0;
    const ev = (await getDb().query.events.findFirst({ where: eq(schema.events.id, eventId) }))!;
    await updateEvent(org.userId, eventId, input({ title: "Design review v2", startsAt: ev.startsAt, endsAt: ev.endsAt, attendees: [{ email: "adam@att.test", status: "needs_action" }] }));
    await drainJobs();
    const copy = (await getDb().select().from(schema.events).where(eq(schema.events.organizer, "olivia@org.test")))[0]!;
    expect(copy.title).toBe("Design review v2");
    expect(copy.attendees.find((a) => a.email === "adam@att.test")?.status).toBe("accepted"); // my answer kept
    expect((await getDb().query.events.findFirst({ where: eq(schema.events.id, eventId) }))!.attendees[0]?.status).toBe("accepted"); // organizer keeps known answers
    expect(remote.some((r) => r.to.includes("ext@remote.example") && /METHOD:CANCEL/.test(r.raw))).toBe(true);
  });

  it("deleting the event cancels it for attendees", async () => {
    await deleteEvent(org.userId, eventId, null);
    await drainJobs();
    expect(await getDb().select().from(schema.events).where(eq(schema.events.organizer, "olivia@org.test"))).toHaveLength(0);
    expect((await inbox(att.mailboxId)).some((m) => m.subject.startsWith("Cancelled: Design review v2"))).toBe(true);
  });
});

describe("reminders", () => {
  it("computes the next reminder occurrence for single and recurring events", () => {
    const now = new Date("2026-12-01T08:00:00Z");
    expect(nextReminderOccurrence({ startsAt: new Date("2026-12-01T09:00:00Z"), endsAt: new Date("2026-12-01T10:00:00Z"), rrule: null, exdates: [], reminderMinutes: 15 }, now)?.toISOString()).toBe("2026-12-01T09:00:00.000Z");
    expect(nextReminderOccurrence({ startsAt: new Date("2026-11-01T09:00:00Z"), endsAt: new Date("2026-11-01T10:00:00Z"), rrule: null, exdates: [], reminderMinutes: 15 }, now)).toBeNull();
    expect(nextReminderOccurrence({ startsAt: new Date("2026-11-02T09:00:00Z"), endsAt: new Date("2026-11-02T10:00:00Z"), rrule: "FREQ=DAILY", exdates: ["2026-12-01T09:00:00.000Z"], reminderMinutes: 120 }, now)?.toISOString()).toBe("2026-12-02T09:00:00.000Z");
    expect(nextReminderOccurrence({ startsAt: new Date("2026-12-01T09:00:00Z"), endsAt: new Date("2026-12-01T10:00:00Z"), rrule: null, exdates: [], reminderMinutes: null }, now)).toBeNull();
  });

  it("fires a notification + reminder email, and edits cancel stale reminders", async () => {
    const e = await createEvent(org.userId, input({ title: "Call with bank", reminderMinutes: 30 }));
    await updateEvent(org.userId, e.id, input({ title: "Call with bank (moved)", reminderMinutes: 30 }));
    await drainJobs();
    const notes = await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, org.userId));
    const reminders = notes.filter((n) => n.kind === "calendar.reminder");
    expect(reminders.map((n) => n.title)).toEqual(["Reminder: Call with bank (moved)"]); // the pre-edit job was a no-op
    expect((await inbox(org.mailboxId)).some((m) => m.subject.startsWith("Reminder: Call with bank (moved)"))).toBe(true);
  });
});
