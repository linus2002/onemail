/**
 * Calendar sharing and free/busy.
 *  - The owner shares a calendar with people of the same organization: free_busy (busy
 *    times only), view (all details) or edit (add, change, delete events — but only the
 *    owner invites guests, so invitations always come from the owner).
 *  - Free/busy lookup: busy intervals of colleagues for the event editor (times only).
 */
import { and, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { busySpan, expand, occurrenceZone, safeRRule } from "./recurrence";
import { groupCalendarLevel, groupCalendarsFor, setGroupCalendarHidden } from "./group-calendar";
import { shareStillValid } from "./share-scope";

export type CalendarLevel = "owner" | "edit" | "view" | "free_busy";
const S = schema.calendarShares;
const RANK: Record<CalendarLevel, number> = { free_busy: 0, view: 1, edit: 2, owner: 3 };

export async function calendarAccess(userId: string, calendarId: string): Promise<{ calendar: typeof schema.calendars.$inferSelect; level: CalendarLevel }> {
  const db = getDb();
  const calendar = await db.query.calendars.findFirst({ where: eq(schema.calendars.id, calendarId) });
  if (!calendar) throw notFound("Calendar");
  if (calendar.groupId) {
    const level = await groupCalendarLevel(userId, calendar.id);
    if (!level) throw notFound("Calendar");
    return { calendar, level };
  }
  if (calendar.userId === userId) return { calendar, level: "owner" };
  // Only while they're still colleagues (share-scope.ts).
  const share = calendar.userId ? await db.query.calendarShares.findFirst({ where: and(eq(S.calendarId, calendarId), eq(S.userId, userId), shareStillValid(calendar.userId, userId)) }) : undefined;
  if (!share) throw notFound("Calendar");
  return { calendar, level: share.permission as CalendarLevel };
}

/** Owner or editor; anything less is refused (and unknown calendars look the same as foreign ones). */
export async function writableCalendar(userId: string, calendarId: string) {
  const a = await calendarAccess(userId, calendarId);
  if (RANK[a.level] < RANK.edit) throw new AppError("forbidden", "You can only view this calendar");
  return a;
}

async function orgOf(userId: string) {
  return (await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) }))?.orgId ?? null;
}

export const shareSchema = z.object({ email: z.string().trim().toLowerCase().email(), permission: z.enum(["free_busy", "view", "edit"]) });

export async function shareCalendar(ownerId: string, calendarId: string, raw: unknown) {
  const v = shareSchema.parse(raw);
  const { level } = await calendarAccess(ownerId, calendarId);
  if (level !== "owner") throw new AppError("forbidden", "Only the owner can share this calendar");
  const db = getDb();
  const target = await db.query.users.findFirst({ where: eq(schema.users.email, v.email) });
  const ownerOrg = await orgOf(ownerId);
  const sameOrg = Boolean(target && ownerOrg && (await orgOf(target.id)) === ownerOrg); // no organization is never "the same"
  if (!target || !sameOrg) throw new AppError("invalid_input", "Calendars can be shared with people in your organization");
  if (target.id === ownerId) throw new AppError("invalid_input", "That's your own calendar");
  await db.insert(S).values({ calendarId, userId: target.id, permission: v.permission }).onConflictDoUpdate({ target: [S.calendarId, S.userId], set: { permission: v.permission } });
  return { ok: true };
}

export async function unshareCalendar(actorId: string, calendarId: string, userId: string) {
  const { level } = await calendarAccess(actorId, calendarId);
  // The owner removes anyone; a recipient can remove themselves.
  if (level !== "owner" && actorId !== userId) throw new AppError("forbidden", "Only the owner can change sharing");
  await getDb().delete(S).where(and(eq(S.calendarId, calendarId), eq(S.userId, userId)));
  return { ok: true };
}

export async function calendarSharesOf(ownerId: string, calendarId: string) {
  const { level } = await calendarAccess(ownerId, calendarId);
  if (level !== "owner") throw new AppError("forbidden", "Only the owner can see who it's shared with");
  return getDb().select({ userId: S.userId, permission: S.permission, displayName: schema.users.displayName, email: schema.users.email })
    .from(S).innerJoin(schema.users, eq(schema.users.id, S.userId)).where(eq(S.calendarId, calendarId));
}

/** Calendars others shared with me, and my groups' calendars, for the calendar list. */
export async function sharedWithMe(userId: string) {
  const shared = await getDb().select({ calendar: schema.calendars, permission: S.permission, visible: S.visible, ownerName: schema.users.displayName, ownerEmail: schema.users.email })
    .from(S).innerJoin(schema.calendars, eq(schema.calendars.id, S.calendarId)).innerJoin(schema.users, eq(schema.users.id, schema.calendars.userId))
    .where(and(eq(S.userId, userId), shareStillValid(schema.calendars.userId, S.userId)));
  return [...shared, ...(await groupCalendarsFor(userId)).map((g) => ({ ...g, group: true }))];
}

export async function setSharedVisible(userId: string, calendarId: string, visible: boolean) {
  const cal = await getDb().query.calendars.findFirst({ where: eq(schema.calendars.id, calendarId), columns: { groupId: true } });
  if (cal?.groupId) return setGroupCalendarHidden(userId, calendarId, !visible);
  const res = await getDb().update(S).set({ visible }).where(and(eq(S.calendarId, calendarId), eq(S.userId, userId))).returning();
  if (!res.length) throw notFound("Calendar");
  return { ok: true };
}

/**
 * Busy times of colleagues (same organization) between from and to, from all their calendars.
 * Only intervals: no titles or places. Cancelled-for-me occurrences (exdates) don't count.
 */
export async function freeBusy(viewerId: string, emails: string[], from: Date, to: Date) {
  const db = getDb();
  const org = await orgOf(viewerId);
  const people = emails.length ? await db.select({ id: schema.users.id, email: schema.users.email }).from(schema.users).where(inArray(schema.users.email, emails.slice(0, 20))) : [];
  const out: Record<string, { start: string; end: string }[] | null> = {};
  for (const e of emails.slice(0, 20)) out[e] = null; // null = not someone we can look up (outside the organization)
  if (!org || !people.length) return out;
  // Everyone's organization, calendars and events in three queries, whatever the number of people.
  const inOrg = new Set((await db.select({ userId: schema.orgMembers.userId }).from(schema.orgMembers)
    .where(and(eq(schema.orgMembers.orgId, org), inArray(schema.orgMembers.userId, people.map((p) => p.id))))).map((m) => m.userId));
  const colleagues = people.filter((p) => inOrg.has(p.id));
  if (!colleagues.length) return out;
  const cals = await db.select({ id: schema.calendars.id, userId: schema.calendars.userId }).from(schema.calendars).where(inArray(schema.calendars.userId, colleagues.map((p) => p.id)));
  const ownerOf = new Map(cals.map((c) => [c.id, c.userId]));
  // A day wider than asked: an all-day event's UTC dates can lie up to a day from the local day it covers (busySpan trims).
  const rows = cals.length ? await db.select().from(schema.events).where(and(inArray(schema.events.calendarId, cals.map((c) => c.id)),
    or(sql`${schema.events.rrule} is not null`, and(lt(schema.events.startsAt, new Date(to.getTime() + 86_400_000)), gte(schema.events.endsAt, new Date(from.getTime() - 86_400_000)))))) : [];
  for (const p of colleagues) {
    const busy: { start: string; end: string }[] = [];
    for (const ev of rows) {
      if (ownerOf.get(ev.calendarId) !== p.id) continue;
      // Invitations they declined don't make them busy.
      if (ev.organizer && ev.attendees.find((a) => a.email.toLowerCase() === p.email.toLowerCase())?.status === "declined") continue;
      // Shown as free (transparent) doesn't make them busy, as on booking pages.
      if (ev.showAs === "free") continue;
      const dur = ev.endsAt.getTime() - ev.startsAt.getTime();
      // All-day dates cover the person's local day (busySpan), up to a day either side of their UTC dates.
      const pad = ev.allDay ? 86_400_000 : 0;
      // A rule we can't read: the event once (one bad invitation mustn't fail everyone's lookup).
      const rule = safeRRule(ev.rrule);
      const starts = rule ? expand(ev.startsAt, rule, new Date(from.getTime() - pad), new Date(to.getTime() + pad), dur, ev.exdates, 500, occurrenceZone(ev)) : [ev.startsAt];
      for (const s of starts) {
        const [a, b] = busySpan(ev, s, dur);
        if (a < to.getTime() && b > from.getTime()) busy.push({ start: new Date(a).toISOString(), end: new Date(b).toISOString() });
      }
    }
    out[p.email] = busy.sort((a, b) => a.start.localeCompare(b.start));
  }
  return out;
}
