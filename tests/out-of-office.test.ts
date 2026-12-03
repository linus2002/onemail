import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { outOfOfficeNow } from "@/server/apps/calendar-service";
import { getDb, schema } from "@/server/db";

let mailboxId: string, userId: string, calendarId: string;
let replies: string[] = [];
let n = 0;
const H = 3600_000;
const deliver = (from: string) => ingestRaw(Buffer.from(`From: ${from}\r\nTo: ann@ooo.test\r\nSubject: Question ${++n}\r\nMessage-ID: <o${n}@far>\r\n\r\nhi\r\n`),
  { mailFrom: from, rcptTo: ["ann@ooo.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
const addEvent = (v: Partial<typeof schema.events.$inferInsert>) => getDb().insert(schema.events).values({ calendarId, uid: `${crypto.randomUUID()}@t`, title: "Offsite", startsAt: new Date(Date.now() - H), endsAt: new Date(Date.now() + H), ...v }).returning();

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { replies.push(...env.to); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Ooo", domain: "ooo.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  calendarId = (await getDb().insert(schema.calendars).values({ userId, name: "Work", isDefault: true }).returning())[0]!.id;
  // Automatic replies are OFF by date; only the calendar can turn them on.
  await getDb().insert(schema.vacationResponders).values({ mailboxId, enabled: false, subject: "Away", body: "I'm out of the office", calendarLinked: true });
});
beforeEach(async () => { replies = []; await getDb().delete(schema.events); await getDb().delete(schema.vacationLog); });

describe("out of office from the calendar", () => {
  it("finds a current out-of-office event, ignoring busy and free ones and past ones", async () => {
    await addEvent({ showAs: "busy" });
    await addEvent({ showAs: "out_of_office", startsAt: new Date(Date.now() - 5 * H), endsAt: new Date(Date.now() - 4 * H) });
    expect(await outOfOfficeNow(userId)).toBeNull();
    const [e] = await addEvent({ showAs: "out_of_office" });
    expect((await outOfOfficeNow(userId))?.startsAt.getTime()).toBe(e!.startsAt.getTime());
  });

  it("finds today's occurrence of a repeating out-of-office event", async () => {
    // Started 10 days ago, repeats daily, each lasting 2 hours around the current time of day.
    await addEvent({ showAs: "out_of_office", rrule: "FREQ=DAILY", startsAt: new Date(Date.now() - 10 * 24 * H - H), endsAt: new Date(Date.now() - 10 * 24 * H + H) });
    const occ = await outOfOfficeNow(userId);
    expect(occ).not.toBeNull();
    expect(Math.abs(occ!.startsAt.getTime() - (Date.now() - H))).toBeLessThan(60_000);
  });

  it("replies only while the event is on, once per sender per event", async () => {
    await deliver("client@far.example");
    await drainJobs();
    expect(replies).toEqual([]); // no out-of-office event yet
    await addEvent({ showAs: "out_of_office" });
    await deliver("client@far.example");
    await deliver("client@far.example");
    await drainJobs();
    expect(replies).toEqual(["client@far.example"]);
  });

  it("does nothing when the calendar option is off, or the event is in someone else's calendar", async () => {
    await getDb().update(schema.vacationResponders).set({ calendarLinked: false }).where(eq(schema.vacationResponders.mailboxId, mailboxId));
    await addEvent({ showAs: "out_of_office" });
    await deliver("a@far.example");
    await drainJobs();
    expect(replies).toEqual([]);
    await getDb().update(schema.vacationResponders).set({ calendarLinked: true }).where(eq(schema.vacationResponders.mailboxId, mailboxId));
    await getDb().delete(schema.events);
    const other = await register({ orgName: "Other", domain: "other-ooo.test", localPart: "bo", displayName: "Bo", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    const theirs = (await getDb().insert(schema.calendars).values({ userId: other.user.id, name: "Bo's" }).returning())[0]!.id;
    await getDb().insert(schema.calendarShares).values({ calendarId: theirs, userId, permission: "view" });
    await getDb().insert(schema.events).values({ calendarId: theirs, uid: "x@t", title: "Bo away", startsAt: new Date(Date.now() - H), endsAt: new Date(Date.now() + H), showAs: "out_of_office" });
    await deliver("b@far.example");
    await drainJobs();
    expect(replies).toEqual([]);
  });
});
