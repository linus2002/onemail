/** Tenth audit: moved series and invitation copies, changed dates in invitations, shares, notes, paging, i18n. */
import "./helpers";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { setTransport, type Transport } from "@/server/mail/delivery";
import { ensureDefaultCalendar, registerAppRoutes } from "@/server/apps/routes";
import { calendarCancellations, createEvent, deleteEvent, remapExceptions, renameOverrides, rsvp, updateEvent, type EventInput } from "@/server/apps/calendar-service";
import { buildItip, parseItip } from "@/server/apps/formats";
import { overrideUid } from "@/server/apps/recurrence";
import { noteFor, shareNote } from "@/server/apps/note-sharing";
import { hashPassword } from "@/server/security/crypto";
import { createMailbox } from "@/server/org/provisioning";
import { englishOf, setLanguage, t } from "@/client/i18n";

vi.mock("@/client/api", () => ({ api: vi.fn() }));
import { api } from "@/client/api";
import { fetchPages } from "@/client/apps/paging";

const client = { ip: null, userAgent: null };
const fake: Transport = { async send(_raw, env) { return { accepted: env.to, rejected: [] }; } };
let org: { userId: string; mailboxId: string; calId: string };
let att: { userId: string; mailboxId: string };

const mon = (d: number, h = 9) => new Date(Date.UTC(2027, 5, d, h)); // June 2027: Mondays 7, 14, 21, 28
const input = (over: Partial<EventInput> = {}): EventInput => ({
  calendarId: org.calId, title: "Event", description: "", location: "", startsAt: mon(7), endsAt: mon(7, 10),
  allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], ...over,
});
async function inbox(mailboxId: string) {
  const f = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.kind, "inbox")) });
  return getDb().select().from(schema.messages).where(eq(schema.messages.folderId, f!.id));
}

beforeAll(async () => {
  await resetDb();
  setTransport(fake);
  const a = await register({ orgName: "Org", domain: "org.test", localPart: "olivia", displayName: "Olivia Org", password: "a-very-strong-password" }, client);
  const b = await register({ orgName: "Att", domain: "att.test", localPart: "adam", displayName: "Adam Att", password: "a-very-strong-password" }, client);
  await verifyDomains();
  org = { userId: a.user.id, mailboxId: a.mailbox.id, calId: (await ensureDefaultCalendar(a.user.id))[0]!.id };
  att = { userId: b.user.id, mailboxId: b.mailbox.id };
});

describe("moving a series and its cancelled dates", () => {
  it("a cancelled date that falls off the end of a moved series is dropped, not put on another meeting", () => {
    const rule = "FREQ=WEEKLY;UNTIL=20270628T090000Z";
    const prev = { startsAt: mon(7), rrule: rule, allDay: false, timezone: "UTC", exdates: [mon(28).toISOString()] };
    // A week later: the 28th's meeting moves to 5 July, past UNTIL; the 28th itself is now a regular date that stays.
    const r = remapExceptions(prev, { startsAt: mon(14), rrule: rule, allDay: false, timezone: "UTC" });
    expect(r.exdates).toEqual([]);
    expect(r.moved.size).toBe(0);
    // Only the rule changed (no move): a date still in the series stays cancelled where it is.
    expect(remapExceptions({ ...prev, rrule: "FREQ=WEEKLY", exdates: [mon(21).toISOString()] }, { startsAt: mon(7), rrule: "FREQ=WEEKLY;INTERVAL=2", allDay: false, timezone: "UTC" }).exdates)
      .toEqual([mon(21).toISOString()]);
  });

  it("never renames two changed dates onto one, nor onto a date that already has its own", async () => {
    const db = getDb();
    const uid = "rename-test@relaymail";
    const row = (rid: Date) => ({ calendarId: org.calId, uid: overrideUid(uid, rid), title: "x", startsAt: rid, endsAt: new Date(rid.getTime() + 3600_000) });
    await db.insert(schema.events).values([row(mon(7)), row(mon(14)), row(mon(28))]);
    await db.transaction((tx) => renameOverrides(tx, org.calId, uid, new Map([
      [mon(7).toISOString(), mon(21).toISOString()], [mon(14).toISOString(), mon(21).toISOString()], // both onto the 21st
      [mon(28).toISOString(), mon(14).toISOString()], // onto the 14th, which is itself moving away (allowed)
    ])));
    const uids = (await db.select({ uid: schema.events.uid }).from(schema.events).where(sql`${schema.events.uid} like ${`${uid}#%`}`)).map((r) => r.uid).sort();
    // The 7th moved to the 21st; the 14th couldn't (the 21st was taken), so the 28th couldn't move onto it either.
    expect(uids).toEqual([overrideUid(uid, mon(14)), overrideUid(uid, mon(21)), overrideUid(uid, mon(28))].sort());
  });
});

describe("invitation copies keep the organizer's dates and the person's own apart", () => {
  let seriesId: string, uid: string;
  const copy = async () => (await getDb().select().from(schema.events).where(eq(schema.events.uid, uid))).find((e) => e.organizer)!;

  it("a date the organizer restores shows again; the person's own decline stays", async () => {
    const e = await createEvent(org.userId, input({ title: "Weekly sync", rrule: "FREQ=WEEKLY", attendees: [{ email: "adam@att.test", status: "needs_action" }] }));
    seriesId = e.id; uid = e.uid;
    await drainJobs();
    const msg = (await inbox(att.mailboxId)).find((m) => m.subject?.includes("Weekly sync"));
    await rsvp(att.userId, att.mailboxId, msg!.id, "accepted");
    // The person's own decline of the 14th (what answering just that date does).
    await getDb().update(schema.events).set({ exdates: [mon(14).toISOString()] }).where(eq(schema.events.id, (await copy()).id));
    // The organizer cancels the 21st…
    await deleteEvent(org.userId, seriesId, mon(21).toISOString());
    await drainJobs();
    expect(new Set((await copy()).exdates)).toEqual(new Set([mon(14).toISOString(), mon(21).toISOString()]));
    expect((await copy()).organizerExdates).toEqual([mon(21).toISOString()]);
    // …and restores it with the next update.
    await getDb().update(schema.events).set({ exdates: [] }).where(eq(schema.events.id, seriesId));
    await updateEvent(org.userId, seriesId, input({ title: "Weekly sync (v2)", rrule: "FREQ=WEEKLY", attendees: [{ email: "adam@att.test", status: "needs_action" }] }));
    await drainJobs();
    const c = await copy();
    expect(c.title).toBe("Weekly sync (v2)");
    expect(c.exdates).toEqual([mon(14).toISOString()]);
    expect(c.organizerExdates).toEqual([]);
  });

  it("the person's changed dates follow a series the organizer moved", async () => {
    const c = await copy();
    // A changed date of theirs for the 28th (kept as its own event, the series skipping it).
    await getDb().insert(schema.events).values({ calendarId: c.calendarId, uid: overrideUid(uid, mon(28)), title: "Weekly sync (moved)", startsAt: mon(28, 15), endsAt: mon(28, 16), organizer: "olivia@org.test", sequence: c.sequence });
    await getDb().update(schema.events).set({ exdates: [...c.exdates, mon(28).toISOString()] }).where(eq(schema.events.id, c.id));
    // The organizer moves the series to Tuesdays.
    const tue = (d: number) => mon(d + 1);
    await updateEvent(org.userId, seriesId, input({ title: "Weekly sync (v2)", startsAt: tue(7), endsAt: new Date(tue(7).getTime() + 3600_000), rrule: "FREQ=WEEKLY", attendees: [{ email: "adam@att.test", status: "needs_action" }] }));
    await drainJobs();
    const after = await copy();
    expect(after.startsAt.toISOString()).toBe(tue(7).toISOString());
    expect(new Set(after.exdates)).toEqual(new Set([tue(14).toISOString(), tue(28).toISOString()]));
    const own = await getDb().select({ uid: schema.events.uid }).from(schema.events).where(and(eq(schema.events.calendarId, c.calendarId), sql`${schema.events.uid} like ${`${uid}#%`}`));
    expect(own.map((o) => o.uid)).toEqual([overrideUid(uid, tue(28))]);
  });

  it("a date the organizer changed on a device reaches guests as a changed date, not a cancelled one", async () => {
    const tue = (d: number, h = 9) => mon(d + 1, h);
    const org0 = (await getDb().query.events.findFirst({ where: eq(schema.events.id, seriesId) }))!;
    await getDb().insert(schema.events).values({ calendarId: org.calId, uid: overrideUid(uid, tue(22)), title: "Weekly sync (afternoon)", startsAt: tue(22, 14), endsAt: tue(22, 15), attendees: org0.attendees });
    await getDb().update(schema.events).set({ exdates: [tue(22).toISOString()] }).where(eq(schema.events.id, seriesId));
    await updateEvent(org.userId, seriesId, input({ title: "Weekly sync (v3)", startsAt: tue(7), endsAt: new Date(tue(7).getTime() + 3600_000), rrule: "FREQ=WEEKLY", attendees: [{ email: "adam@att.test", status: "needs_action" }] }));
    await drainJobs();
    const c = await copy();
    expect(c.title).toBe("Weekly sync (v3)");
    const changed = await getDb().query.events.findFirst({ where: and(eq(schema.events.calendarId, c.calendarId), eq(schema.events.uid, overrideUid(uid, tue(22)))) });
    expect(changed?.startsAt.toISOString()).toBe(tue(22, 14).toISOString());
    expect(c.exdates).toContain(tue(22).toISOString()); // the series skips it: the changed event stands for it
  });

  it("buildItip: changed dates go as VEVENTs with RECURRENCE-ID, only cancelled ones as EXDATE", () => {
    const base = { uid: "s@x", title: "S", description: "", location: "", startsAt: mon(7), endsAt: mon(7, 10), allDay: false, rrule: "FREQ=WEEKLY", sequence: 2, timeZone: "UTC",
      organizer: { email: "o@x.test" }, attendees: [{ email: "a@y.test", partstat: "NEEDS-ACTION" as const }] };
    const ics = buildItip("REQUEST", { ...base, exdates: [mon(14).toISOString(), mon(21).toISOString()] }, [{ ...base, rrule: null, recurrenceId: mon(21), startsAt: mon(21, 15), endsAt: mon(21, 16), title: "S later" }]);
    const parsed = parseItip(ics);
    expect(parsed.events).toHaveLength(2);
    const master = parsed.events.find((e) => !e.recurrenceId)!;
    expect(master.exdates).toEqual([mon(14).toISOString()]);
    const ov = parsed.events.find((e) => e.recurrenceId)!;
    expect(ov.recurrenceId!.toISOString()).toBe(mon(21).toISOString());
    expect(ov.startsAt.toISOString()).toBe(mon(21, 15).toISOString());
    expect(ov.uid).toBe("s@x");
  });
});

describe("deleting a calendar", () => {
  it("works out the cancellations first and sends them only when asked (after the delete)", async () => {
    const [cal] = await getDb().insert(schema.calendars).values({ userId: org.userId, name: "Projects" }).returning();
    await createEvent(org.userId, input({ calendarId: cal!.id, title: "Kickoff", startsAt: new Date(Date.now() + 5 * 86400_000), endsAt: new Date(Date.now() + 5 * 86400_000 + 3600_000), attendees: [{ email: "adam@att.test", status: "needs_action" }] }));
    await drainJobs();
    const cancels = async () => (await getDb().select().from(schema.jobs).where(eq(schema.jobs.queue, "calendar.invite"))).filter((j) => j.payload.method === "CANCEL" && (j.payload.snapshot as { title?: string })?.title === "Kickoff");
    const send = await calendarCancellations(org.userId, cal!.id);
    await getDb().delete(schema.calendars).where(eq(schema.calendars.id, cal!.id));
    expect(await cancels()).toHaveLength(0);
    await send();
    expect(await cancels()).toHaveLength(1);
  });
});

describe("shares and the owner's status", () => {
  it("a suspended owner's note no longer shows to colleagues; the owner keeps it", async () => {
    const orgId = (await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, org.userId) }))!.orgId;
    const [erin] = await getDb().insert(schema.users).values({ email: "erin@org.test", displayName: "Erin", passwordHash: await hashPassword("a-very-strong-password") }).returning();
    await getDb().insert(schema.orgMembers).values({ orgId, userId: erin!.id, role: "user" });
    await createMailbox(getDb(), { orgId, domainId: null, address: "erin@org.test", displayName: "Erin", quotaBytes: 1e9, ownerUserId: erin!.id });
    const [note] = await getDb().insert(schema.notes).values({ userId: erin!.id, title: "Erin's plan" }).returning();
    await shareNote(erin!.id, note!.id, "olivia@org.test", false);
    expect((await noteFor(org.userId, note!.id)).role).toBe("viewer");
    await getDb().update(schema.orgMembers).set({ status: "suspended" }).where(eq(schema.orgMembers.userId, erin!.id));
    await expect(noteFor(org.userId, note!.id)).rejects.toThrow(/not found/i);
    expect((await noteFor(erin!.id, note!.id)).role).toBe("owner");
  });
});

describe("saving a note checks the version in the same statement", () => {
  it("accepts the version it loaded (to the millisecond) and refuses a stale one", async () => {
    const routes = new Map<string, (c: unknown) => Promise<unknown>>();
    registerAppRoutes(((method: string, path: string, h: (c: unknown) => Promise<unknown>) => { routes.set(`${method} ${path}`, h); }) as never);
    const patch = routes.get("PATCH notes/:id")!;
    const [note] = await getDb().insert(schema.notes).values({ userId: org.userId, title: "Draft" }).returning();
    // Saved by the database clock (microseconds); the browser only knows milliseconds.
    await getDb().execute(sql`update notes set updated_at = now() - interval '1 second' + interval '123 microseconds' where id = ${note!.id}`);
    const loaded = (await getDb().query.notes.findFirst({ where: eq(schema.notes.id, note!.id) }))!.updatedAt.toISOString();
    const call = (body: unknown) => patch({ user: { userId: org.userId }, params: { id: note!.id }, body, query: new URLSearchParams() });
    const saved = await call({ title: "Draft 2", baseUpdatedAt: loaded }) as { updatedAt: Date };
    await expect(call({ title: "Draft 3", baseUpdatedAt: loaded })).rejects.toThrow(/changed somewhere else/);
    await call({ title: "Draft 3", baseUpdatedAt: saved.updatedAt.toISOString() });
    expect((await getDb().query.notes.findFirst({ where: eq(schema.notes.id, note!.id) }))!.title).toBe("Draft 3");
  });
});

describe("reading a list a page at a time", () => {
  it("starts over when the list moved between pages, and keeps each row once", async () => {
    const list = Array.from({ length: 7 }, (_, i) => ({ id: `n${i}` }));
    let calls = 0;
    vi.mocked(api).mockImplementation((async (path: string) => {
      calls++;
      const offset = Number(/offset=(\d+)/.exec(path)?.[1] ?? 0);
      // A new row arrives at the top just after the first page was read.
      if (calls === 2) list.unshift({ id: "new" });
      return list.slice(offset, offset + 3);
    }) as never);
    const r = await fetchPages<{ id: string }>("notes", 3, 10);
    expect(r.truncated).toBe(false);
    expect(r.items.map((x) => x.id)).toEqual(["new", "n0", "n1", "n2", "n3", "n4", "n5", "n6"]);
  });
});

describe("englishOf", () => {
  it("maps a translated sentence with details after a line break, not text that merely starts the same", () => {
    setLanguage("es");
    const q = t("Delete filter \"{name}\"?", { name: "Facturas" });
    expect(englishOf(`${q}\n\nMore`)).toBe("Delete filter \"Facturas\"?\n\nMore");
    expect(englishOf(`${q} y algo más`)).toBeUndefined();
    setLanguage("en");
  });
});
