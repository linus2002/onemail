/** Ninth audit: calendar reminders, moved series, EXDATE in invitations, imports, tasks, notes, sharing. */
import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { setTransport, type Transport } from "@/server/mail/delivery";
import { ensureDefaultCalendar, listOccurrences } from "@/server/apps/routes";
import { cancelCalendarInvitations, createEvent, proposeTime, reminderJob, remapExceptions, rsvp, updateEvent, type EventInput } from "@/server/apps/calendar-service";
import { buildItip, countIcsEvents, decodeVcardValue, parseCsv, parseIcs, parseItip, parseVcf, toIcs } from "@/server/apps/formats";
import { decodeTextFile } from "@/lib/decode-text";
import { nextDue, spawnNext } from "@/server/apps/task-sharing";
import { updatePreferences } from "@/server/settings/preferences";
import { calendarAccess, freeBusy, shareCalendar, sharedWithMe } from "@/server/apps/calendar-sharing";
import { noteFor, notesSharedWith, shareNote } from "@/server/apps/note-sharing";
import { createGroup, membership, registerStreamRoutes } from "@/server/apps/streams";
import { hashPassword } from "@/server/security/crypto";
import { createMailbox } from "@/server/org/provisioning";
import { occupiedTimes, resourceAvailability } from "@/server/apps/resources";

const client = { ip: null, userAgent: null };
const remote: { to: string[]; raw: string }[] = [];
const fake: Transport = { async send(raw, env) { remote.push({ to: env.to, raw: raw.toString() }); return { accepted: env.to, rejected: [] }; } };
let org: { userId: string; mailboxId: string; calId: string };
let att: { userId: string; mailboxId: string };

async function inbox(mailboxId: string) {
  const f = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.kind, "inbox")) });
  return getDb().select().from(schema.messages).where(eq(schema.messages.folderId, f!.id));
}
const input = (over: Partial<EventInput> = {}): EventInput => ({
  calendarId: org.calId, title: "Event", description: "", location: "", startsAt: new Date(Date.now() + 3 * 86400_000),
  endsAt: new Date(Date.now() + 3 * 86400_000 + 3600_000), allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], ...over,
});
const reminderJobsOf = async (eventId: string) => (await getDb().select().from(schema.jobs).where(eq(schema.jobs.queue, "calendar.reminder"))).filter((j) => j.payload.eventId === eventId);
const remindersFor = async (userId: string, title: string) => (await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, userId))).filter((n) => n.kind === "calendar.reminder" && n.title === `Reminder: ${title}`);

beforeAll(async () => {
  await resetDb();
  setTransport(fake);
  const a = await register({ orgName: "Org", domain: "org.test", localPart: "olivia", displayName: "Olivia Org", password: "a-very-strong-password" }, client);
  const b = await register({ orgName: "Att", domain: "att.test", localPart: "adam", displayName: "Adam Att", password: "a-very-strong-password" }, client);
  await verifyDomains();
  org = { userId: a.user.id, mailboxId: a.mailbox.id, calId: (await ensureDefaultCalendar(a.user.id))[0]!.id };
  att = { userId: b.user.id, mailboxId: b.mailbox.id };
});

describe("reminders survive changes that don't move the event", () => {
  it("a cancelled date or a touched row leaves the pending reminder valid; a moved time doesn't", async () => {
    const start = new Date(Date.now() + 2 * 86400_000);
    const e = await createEvent(org.userId, input({ title: "Weekly 1:1", startsAt: start, endsAt: new Date(start.getTime() + 1800_000), rrule: "FREQ=WEEKLY", reminderMinutes: 10 }));
    const [job] = await reminderJobsOf(e.id);
    expect(job).toBeDefined();
    // What declining one date of the series does (rsvp, an organizer's CANCEL for a date, a device refresh): a later
    // date leaves the series and updated_at moves, without arming a new reminder.
    const later = new Date(start.getTime() + 14 * 86400_000).toISOString();
    await getDb().update(schema.events).set({ exdates: [later], updatedAt: new Date(Date.now() + 5000) }).where(eq(schema.events.id, e.id));
    await reminderJob(job!.payload, { attempt: 1, jobId: job!.id });
    expect(await remindersFor(org.userId, "Weekly 1:1")).toHaveLength(1);
    // And the next date's reminder was armed from it.
    expect((await reminderJobsOf(e.id)).some((j) => j.payload.occurrence === new Date(start.getTime() + 7 * 86400_000).toISOString() && j.status === "pending")).toBe(true);

    // Moving the series makes the old reminder a no-op (the move armed its own).
    const moved = new Date(start.getTime() + 3600_000);
    await updateEvent(org.userId, e.id, input({ title: "Weekly 1:1", startsAt: moved, endsAt: new Date(moved.getTime() + 1800_000), rrule: "FREQ=WEEKLY", reminderMinutes: 10 }));
    await reminderJob(job!.payload, { attempt: 1, jobId: job!.id });
    expect(await remindersFor(org.userId, "Weekly 1:1")).toHaveLength(1);
  });

  it("a date cancelled under a pending reminder skips to the next date", async () => {
    const start = new Date(Date.now() + 86400_000);
    const e = await createEvent(org.userId, input({ title: "Daily", startsAt: start, endsAt: new Date(start.getTime() + 900_000), rrule: "FREQ=DAILY", reminderMinutes: 5 }));
    const [job] = await reminderJobsOf(e.id);
    await getDb().update(schema.events).set({ exdates: [start.toISOString()], updatedAt: new Date(Date.now() + 5000) }).where(eq(schema.events.id, e.id));
    await reminderJob(job!.payload, { attempt: 1, jobId: job!.id });
    expect(await remindersFor(org.userId, "Daily")).toHaveLength(0);
    expect((await reminderJobsOf(e.id)).some((j) => j.payload.occurrence === new Date(start.getTime() + 86400_000).toISOString())).toBe(true);
  });
});

describe("moving a series carries its cancelled dates", () => {
  const mon = (d: number, h: number) => new Date(Date.UTC(2027, 5, d, h)); // June 2027: Mondays 7, 14, 21, 28
  it("shifts by the wall-clock step in the event's zone, also across daylight saving", () => {
    // Weekly Monday 09:00 Berlin from January; a July date cancelled (09:00 CEST = 07:00Z).
    const prev = { startsAt: new Date(Date.UTC(2027, 0, 4, 8)), rrule: "FREQ=WEEKLY", allDay: false, timezone: "Europe/Berlin", exdates: [new Date(Date.UTC(2027, 6, 5, 7)).toISOString()] };
    const r = remapExceptions(prev, { startsAt: new Date(Date.UTC(2027, 0, 4, 9)), rrule: "FREQ=WEEKLY", allDay: false, timezone: "Europe/Berlin" }); // to 10:00
    expect(r.exdates).toEqual([new Date(Date.UTC(2027, 6, 5, 8)).toISOString()]); // 10:00 CEST
    expect(r.moved.size).toBe(1);
  });
  it("follows a move to another weekday, and drops dates that are no longer in the series", () => {
    const prev = { startsAt: mon(7, 9), rrule: "FREQ=WEEKLY", allDay: false, timezone: "UTC", exdates: [mon(14, 9).toISOString(), mon(28, 9).toISOString()] };
    expect(remapExceptions(prev, { startsAt: mon(8, 9), rrule: "FREQ=WEEKLY", allDay: false, timezone: "UTC" }).exdates).toEqual([mon(15, 9).toISOString(), mon(29, 9).toISOString()]);
    // Every two weeks from the 7th: the 21st is a date, the 14th and 28th aren't (and nothing lines up after a shift).
    expect(remapExceptions(prev, { startsAt: mon(7, 9), rrule: "FREQ=WEEKLY;INTERVAL=2", allDay: false, timezone: "UTC" }).exdates).toEqual([]);
    expect(remapExceptions(prev, { startsAt: mon(7, 9), rrule: null, allDay: false, timezone: "UTC" }).exdates).toEqual([]);
    expect(remapExceptions(prev, { startsAt: mon(7, 9), rrule: "FREQ=WEEKLY", allDay: false, timezone: "UTC" }).exdates).toEqual(prev.exdates);
  });
  it("an edit that moves the whole series keeps the cancelled date hidden", async () => {
    const e = await createEvent(org.userId, input({ title: "Moving series", startsAt: mon(7, 9), endsAt: mon(7, 10), rrule: "FREQ=WEEKLY" }));
    await getDb().update(schema.events).set({ exdates: [mon(14, 9).toISOString()] }).where(eq(schema.events.id, e.id));
    await updateEvent(org.userId, e.id, input({ title: "Moving series", startsAt: mon(7, 11), endsAt: mon(7, 12), rrule: "FREQ=WEEKLY" }));
    const row = await getDb().query.events.findFirst({ where: eq(schema.events.id, e.id) });
    expect(row!.exdates).toEqual([mon(14, 11).toISOString()]);
    const occ = (await listOccurrences(org.userId, mon(1, 0), mon(30, 0))).filter((o) => o.id === e.id).map((o) => o.startsAt);
    expect(occ).toEqual([mon(7, 11), mon(21, 11), mon(28, 11)].map((d) => d.toISOString()));
  });
});

describe("invitations carry the series' cancelled dates", () => {
  it("EXDATE is written like DTSTART (TZID or UTC) in iTIP and read back", () => {
    const base = { uid: "s@x", title: "T", description: "", location: "", startsAt: new Date(Date.UTC(2027, 0, 4, 8)), endsAt: new Date(Date.UTC(2027, 0, 4, 9)), allDay: false, rrule: "FREQ=WEEKLY", sequence: 0, organizer: { email: "o@x.io" }, attendees: [] };
    const ics = buildItip("REQUEST", { ...base, timeZone: "Europe/Berlin", exdates: [new Date(Date.UTC(2027, 0, 11, 8)).toISOString()] });
    expect(ics).toContain("EXDATE;TZID=Europe/Berlin:20270111T090000");
    expect(parseItip(ics).events[0]!.exdates).toEqual([new Date(Date.UTC(2027, 0, 11, 8)).toISOString()]);
    expect(buildItip("REQUEST", { ...base, timeZone: "UTC", exdates: [new Date(Date.UTC(2027, 0, 11, 8)).toISOString()] })).toContain("EXDATE:20270111T080000Z");
    expect(toIcs([{ ...base, timezone: "UTC", exdates: [new Date(Date.UTC(2027, 0, 11, 8)).toISOString()] }])).toContain("EXDATE:20270111T080000Z");
  });

  it("an invitation to a series with a cancelled date leaves that date out of the guest's copy", async () => {
    remote.length = 0;
    const start = new Date(Date.UTC(2027, 2, 1, 9));
    const e = await createEvent(org.userId, input({ title: "Series with gap", startsAt: start, endsAt: new Date(start.getTime() + 3600_000), rrule: "FREQ=WEEKLY", timezone: "Europe/Berlin" }));
    const gap = new Date(start.getTime() + 7 * 86400_000).toISOString();
    await getDb().update(schema.events).set({ exdates: [gap] }).where(eq(schema.events.id, e.id));
    await updateEvent(org.userId, e.id, input({ title: "Series with gap", startsAt: start, endsAt: new Date(start.getTime() + 3600_000), rrule: "FREQ=WEEKLY", timezone: "Europe/Berlin", attendees: [{ email: "adam@att.test", status: "needs_action" }, { email: "ext@remote.example", status: "needs_action" }] }));
    await drainJobs();
    expect(remote.some((r) => r.to.includes("ext@remote.example") && /EXDATE;TZID=Europe\/Berlin:20270308T100000/.test(r.raw.replace(/\r\n /g, "")))).toBe(true);
    const mail = (await inbox(att.mailboxId)).find((m) => m.subject.startsWith("Invitation: Series with gap"))!;
    await rsvp(att.userId, att.mailboxId, mail.id, "accepted");
    const copy = (await getDb().select().from(schema.events).where(and(eq(schema.events.organizer, "olivia@org.test"), eq(schema.events.title, "Series with gap"))))[0];
    expect(copy!.exdates).toEqual([gap]);
  });

  it("a proposed time is written in the organizer's time zone", async () => {
    await updatePreferences(org.userId, { region: { timeZone: "Europe/Berlin" } });
    const start = new Date(Date.UTC(2027, 4, 3, 10));
    await createEvent(org.userId, input({ title: "Zone check", startsAt: start, endsAt: new Date(start.getTime() + 3600_000), attendees: [{ email: "adam@att.test", status: "needs_action" }] }));
    await drainJobs();
    const mail = (await inbox(att.mailboxId)).find((m) => m.subject.startsWith("Invitation: Zone check"))!;
    await proposeTime(att.userId, att.mailboxId, mail.id, { startsAt: new Date(Date.UTC(2027, 4, 3, 12)), endsAt: new Date(Date.UTC(2027, 4, 3, 13)) });
    await drainJobs();
    const got = (await inbox(org.mailboxId)).find((m) => m.subject === "New time proposed: Zone check");
    expect(got?.snippet ?? "").toMatch(/2:00\s?PM.*Europe\/Berlin/);
  });
});

describe("deleting a calendar", () => {
  it("tells guests of upcoming events the owner organized in it that they're cancelled", async () => {
    remote.length = 0;
    const [cal] = await getDb().insert(schema.calendars).values({ userId: org.userId, name: "Projects" }).returning();
    await createEvent(org.userId, input({ calendarId: cal!.id, title: "Kickoff", attendees: [{ email: "ext@remote.example", status: "needs_action" }] }));
    const past = new Date(Date.now() - 10 * 86400_000);
    await getDb().insert(schema.events).values({ calendarId: cal!.id, uid: "past@x", title: "Old one", startsAt: past, endsAt: new Date(past.getTime() + 3600_000), attendees: [{ email: "ext@remote.example", status: "accepted" }] });
    await drainJobs();
    remote.length = 0;
    await cancelCalendarInvitations(org.userId, cal!.id);
    await drainJobs();
    const cancels = remote.filter((r) => /METHOD:CANCEL/.test(r.raw));
    expect(cancels).toHaveLength(1);
    expect(cancels[0]!.raw).toContain("Kickoff");
  });
});

describe("imports", () => {
  it("reads DURATION, repairs an end before the start and counts every VEVENT", () => {
    const ics = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "SUMMARY:Ninety minutes", "DTSTART:20270301T090000Z", "DURATION:PT1H30M", "END:VEVENT",
      "BEGIN:VEVENT", "UID:b", "SUMMARY:Two days", "DTSTART;VALUE=DATE:20270301", "DURATION:P2D", "END:VEVENT",
      "BEGIN:VEVENT", "UID:c", "SUMMARY:Backwards", "DTSTART:20270301T090000Z", "DTEND:20270301T080000Z", "END:VEVENT",
      "BEGIN:VEVENT", "UID:d", "SUMMARY:Over DST", "DTSTART;TZID=Europe/Berlin:20270327T120000", "DURATION:P1D", "END:VEVENT",
      "BEGIN:VEVENT", "UID:e", "DESCRIPTION:no start", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    const ev = parseIcs(ics);
    expect(ev.map((e) => e.endsAt.toISOString())).toEqual(["2027-03-01T10:30:00.000Z", "2027-03-03T00:00:00.000Z", "2027-03-01T10:00:00.000Z", "2027-03-28T10:00:00.000Z"]);
    expect(countIcsEvents(ics)).toBe(5);
  });

  it("decodes quoted-printable vCard values in their charset", () => {
    const vcf = ["BEGIN:VCARD", "VERSION:2.1", "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=BCrgen;;;", "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:J=C3=BCrgen M=C3=BC=",
      "ller", "NOTE;CHARSET=ISO-8859-1;QUOTED-PRINTABLE:Caf=E9", "EMAIL;INTERNET:j@x.de", "END:VCARD"].join("\r\n");
    const [c] = parseVcf(vcf);
    expect(c).toMatchObject({ firstName: "Jürgen", lastName: "Müller", displayName: "Jürgen Müller", notes: "Café", emails: ["j@x.de"] });
    expect(decodeVcardValue("SGVsbG8=", { ENCODING: "b" })).toBe("Hello");
  });

  it("reads CSV written in Windows-1252, and drops a UTF-8 byte-order mark", () => {
    const cp1252 = Uint8Array.from([...Buffer.from("First Name,Last Name,E-mail Address\r\nJos", "latin1"), 0xe9, ...Buffer.from(",M", "latin1"), 0xfc, ...Buffer.from("ller,jose@x.es\r\n", "latin1")]);
    expect(parseCsv(decodeTextFile(cp1252))[0]).toMatchObject({ firstName: "José", lastName: "Müller", emails: ["jose@x.es"] });
    const bom = Uint8Array.from([0xef, 0xbb, 0xbf, ...Buffer.from("Name,Email\r\nZoë,z@x.io\r\n", "utf8")]);
    expect(decodeTextFile(bom).startsWith("Name")).toBe(true);
    expect(parseCsv(decodeTextFile(bom))[0]).toMatchObject({ displayName: "Zoë" });
  });
});

describe("repeating tasks", () => {
  it("counts weekdays on the owner's calendar, not UTC's", () => {
    // Friday 23:00 in Los Angeles is Saturday 07:00 UTC: the next weekday is Monday 23:00 there.
    const fri = new Date("2027-01-09T07:00:00Z");
    expect(nextDue(fri, "weekdays", "America/Los_Angeles").toISOString()).toBe("2027-01-12T07:00:00.000Z");
    expect(nextDue(fri, "weekdays").toISOString()).toBe("2027-01-11T07:00:00.000Z");
    // A daily 09:00 keeps 09:00 across the spring change.
    expect(nextDue(new Date("2027-03-27T08:00:00Z"), "daily", "Europe/Berlin").toISOString()).toBe("2027-03-28T07:00:00.000Z");
  });

  it("completing, reopening and completing again lines up one next task, not two", async () => {
    const [t] = await getDb().insert(schema.tasks).values({ userId: org.userId, title: "Water plants", repeat: "daily", dueAt: new Date("2027-02-01T09:00:00Z"), status: "completed" }).returning();
    const first = await spawnNext(t!);
    expect(first?.dueAt?.toISOString()).toBe("2027-02-02T09:00:00.000Z");
    expect(first?.nextTaskId).toBeNull();
    expect(await spawnNext(t!)).toBeNull();
    expect((await getDb().select().from(schema.tasks).where(eq(schema.tasks.title, "Water plants")))).toHaveLength(2);
    // The next one deleted: completing again lines up a new one.
    await getDb().delete(schema.tasks).where(eq(schema.tasks.id, first!.id));
    expect(await spawnNext(t!)).not.toBeNull();
  });
});

describe("sharing, free/busy and Streams moderators", () => {
  let orgId: string, cara: string;
  async function colleague(local: string) {
    const [u] = await getDb().insert(schema.users).values({ email: `${local}@org.test`, displayName: local, passwordHash: await hashPassword("a-very-strong-password") }).returning();
    await getDb().insert(schema.orgMembers).values({ orgId, userId: u!.id, role: "user" });
    await createMailbox(getDb(), { orgId, domainId: null, address: `${local}@org.test`, displayName: local, quotaBytes: 1e9, ownerUserId: u!.id });
    return u!.id;
  }
  beforeAll(async () => {
    orgId = (await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, org.userId) }))!.orgId;
    cara = await colleague("cara");
  });

  it("free/busy for several people in one go, and shares stop once the person is no longer an active member", async () => {
    const dan = await colleague("dan");
    await createEvent(dan, input({ calendarId: (await ensureDefaultCalendar(dan))[0]!.id, title: "Dan busy", startsAt: new Date(Date.UTC(2027, 7, 2, 9)), endsAt: new Date(Date.UTC(2027, 7, 2, 10)) }));
    const fb = await freeBusy(org.userId, ["dan@org.test", "cara@org.test", "adam@att.test"], new Date(Date.UTC(2027, 7, 2)), new Date(Date.UTC(2027, 7, 3)));
    expect(fb).toEqual({ "dan@org.test": [{ start: "2027-08-02T09:00:00.000Z", end: "2027-08-02T10:00:00.000Z" }], "cara@org.test": [], "adam@att.test": null });

    await shareCalendar(org.userId, org.calId, { email: "cara@org.test", permission: "view" });
    const [note] = await getDb().insert(schema.notes).values({ userId: org.userId, title: "Plan" }).returning();
    await shareNote(org.userId, note!.id, "cara@org.test", true);
    expect((await sharedWithMe(cara)).some((s) => s.calendar.id === org.calId)).toBe(true);
    expect((await noteFor(cara, note!.id)).role).toBe("editor");
    await getDb().update(schema.orgMembers).set({ status: "suspended" }).where(eq(schema.orgMembers.userId, cara));
    expect((await sharedWithMe(cara)).some((s) => s.calendar.id === org.calId)).toBe(false);
    await expect(calendarAccess(cara, org.calId)).rejects.toThrow(/not found/i);
    await expect(noteFor(cara, note!.id)).rejects.toThrow(/not found/i);
    expect(await notesSharedWith(cara)).toHaveLength(0);
    await getDb().update(schema.orgMembers).set({ status: "active" }).where(eq(schema.orgMembers.userId, cara));
    expect((await noteFor(cara, note!.id)).role).toBe("editor");
  });

  it("the last moderator of a group can't make themselves a member", async () => {
    const { group } = await createGroup(org.userId, { name: "Ops", description: "", memberEmails: ["cara@org.test"] });
    const routes = new Map<string, (c: unknown) => Promise<unknown>>();
    registerStreamRoutes(((method: string, path: string, h: (c: unknown) => Promise<unknown>) => { routes.set(`${method} ${path}`, h); }) as never);
    const addMembers = routes.get("POST streams/groups/:id/members")!;
    const call = (body: unknown) => addMembers({ user: { userId: org.userId }, params: { id: group.id }, body, query: new URLSearchParams() });
    await expect(call({ emails: ["olivia@org.test"], role: "member" })).rejects.toThrow(/last moderator/);
    expect((await membership(org.userId, group.id)).role).toBe("moderator");
    await call({ emails: ["cara@org.test"], role: "moderator" });
    await call({ emails: ["olivia@org.test"], role: "member" });
    expect((await membership(org.userId, group.id)).role).toBe("member");
  });

  it("room availability only reads bookings that can fall in the period", async () => {
    const [room] = await getDb().insert(schema.calendarResources).values({ orgId, name: "Room A" }).returning();
    const old = new Date(Date.UTC(2020, 0, 6, 9));
    const [past] = await getDb().insert(schema.events).values({ calendarId: org.calId, uid: "old-booking@x", title: "Old", startsAt: old, endsAt: new Date(old.getTime() + 3600_000) }).returning();
    await getDb().insert(schema.resourceBookings).values({ resourceId: room!.id, eventId: past!.id });
    const from = new Date(Date.UTC(2027, 8, 6)), to = new Date(Date.UTC(2027, 8, 7));
    const e = await createEvent(org.userId, input({ title: "Booked", startsAt: new Date(Date.UTC(2027, 8, 6, 9)), endsAt: new Date(Date.UTC(2027, 8, 6, 10)), resourceIds: [room!.id] }));
    const r = (await resourceAvailability(orgId, from, to)).find((x) => x.id === room!.id)!;
    expect(r.busy).toEqual([{ startsAt: "2027-09-06T09:00:00.000Z", endsAt: "2027-09-06T10:00:00.000Z" }]);
    expect(occupiedTimes(e)).toHaveLength(1);
  });
});
