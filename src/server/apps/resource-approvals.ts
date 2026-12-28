/**
 * Rooms and equipment that need approval (resources.ts books them as "pending"): the approvers an administrator
 * chose see the requests in Calendar → Room approvals and approve or decline each one, with an optional note.
 * The organizer is told the outcome; a declined booking frees the time for others. A booking covers every date
 * of its event, so a repeating event is approved (or declined) as a series.
 *
 * Only approvers of the resource, in its own organization, can decide; every decision is audit-logged. Notification
 * texts are fixed English (client/apps/server-messages.ts PATTERNS translates them when shown).
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { publish } from "../platform/realtime";

const R = schema.calendarResources, B = schema.resourceBookings, E = schema.events;

export const APPROVAL_BODY = "Approve or decline it in Calendar → Room approvals.";
export const APPROVED_BODY = "It's booked for every date of the event.";
export const DECLINED_BODY = "The time is free again. Choose another room or time.";
export const ALREADY_DECIDED = "This request was already approved or declined";
export const NOT_APPROVER = "You aren't an approver for this room";
export const requestTitle = (resource: string, title: string) => `Booking request for ${resource}: ${title}`;
export const approvedTitle = (resource: string, title: string) => `${resource} was approved for ${title}`;
export const declinedTitle = (resource: string, title: string) => `${resource} was declined for ${title}`;

const short = (s: string) => s.trim().slice(0, 120) || "(no title)";

/** In the booking's transaction: each resource's approvers hear about a new request. */
export async function notifyApprovers(tx: DBOrTx, resources: { id: string; name: string; approverUserIds: string[] }[], event: { id: string; title?: string }) {
  const title = (event.title ?? (await tx.select({ title: E.title }).from(E).where(eq(E.id, event.id)))[0]?.title) ?? "";
  for (const r of resources) {
    if (!r.approverUserIds.length) continue;
    const text = requestTitle(r.name, short(title));
    await tx.insert(schema.notifications).values(r.approverUserIds.map((userId) => ({ userId, kind: "calendar.approval_request", title: text, body: APPROVAL_BODY, link: "calendar:" })));
    for (const userId of r.approverUserIds) await publish({ type: "notification", userId, title: text }, tx).catch(() => undefined);
  }
}

async function orgOf(userId: string) {
  const m = await getDb().query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.status, "active")), columns: { orgId: true } });
  return m?.orgId ?? null;
}

/** Requests waiting for this person, as an approver of rooms in their organization. */
export async function listApprovals(userId: string) {
  const orgId = await orgOf(userId);
  if (!orgId) return { approver: false, requests: [] };
  const db = getDb();
  const mine = await db.select({ id: R.id, name: R.name }).from(R).where(and(eq(R.orgId, orgId), sql`${R.approverUserIds} ? ${userId}`));
  if (!mine.length) return { approver: false, requests: [] };
  const rows = await db.select({ b: B, e: E, ownerName: schema.users.displayName, ownerEmail: schema.users.email }).from(B)
    .innerJoin(E, eq(E.id, B.eventId)).innerJoin(schema.calendars, eq(schema.calendars.id, E.calendarId)).leftJoin(schema.users, eq(schema.users.id, schema.calendars.userId))
    .where(and(inArray(B.resourceId, mine.map((r) => r.id)), eq(B.status, "pending"))).orderBy(asc(E.startsAt)).limit(500);
  const name = new Map(mine.map((r) => [r.id, r.name]));
  return {
    approver: true,
    requests: rows.map(({ b, e, ownerName, ownerEmail }) => ({
      resourceId: b.resourceId, resourceName: name.get(b.resourceId) ?? "", eventId: e.id, title: e.title, startsAt: e.startsAt.toISOString(), endsAt: e.endsAt.toISOString(),
      allDay: e.allDay, rrule: e.rrule, timezone: e.timezone, organizer: { name: ownerName ?? "", email: ownerEmail ?? "" }, requestedAt: b.createdAt.toISOString(),
    })),
  };
}

export const decisionSchema = z.object({ decision: z.enum(["approve", "decline"]), note: z.string().trim().max(500).default("") });

/** An approver approves or declines one pending booking (the whole event, every date of a series). */
export async function decideBooking(userId: string, resourceId: string, eventId: string, raw: unknown) {
  const v = decisionSchema.parse(raw);
  const orgId = await orgOf(userId);
  const db = getDb();
  const resource = orgId ? await db.query.calendarResources.findFirst({ where: and(eq(R.id, resourceId), eq(R.orgId, orgId)) }) : undefined;
  if (!resource) throw notFound("Resource");
  if (!resource.approverUserIds.includes(userId)) throw new AppError("forbidden", NOT_APPROVER);
  const status = v.decision === "approve" ? "confirmed" as const : "declined" as const;
  const decided = await db.transaction(async (tx) => {
    // The same lock as booking (resources.ts), so a decision and a change of the event don't cross.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`resource:${resourceId}`}))`);
    const [row] = await tx.update(B).set({ status, decidedByUserId: userId, decidedAt: new Date(), note: v.note })
      .where(and(eq(B.resourceId, resourceId), eq(B.eventId, eventId), eq(B.status, "pending"))).returning();
    if (!row) {
      const exists = await tx.select({ s: B.status }).from(B).where(and(eq(B.resourceId, resourceId), eq(B.eventId, eventId)));
      throw exists.length ? new AppError("conflict", ALREADY_DECIDED) : notFound("Booking");
    }
    const [ev] = await tx.select({ id: E.id, title: E.title, owner: schema.calendars.userId }).from(E).innerJoin(schema.calendars, eq(schema.calendars.id, E.calendarId)).where(eq(E.id, eventId));
    // The organizer (the calendar's owner) hears the outcome; the note, when there is one, says why.
    if (ev?.owner && ev.owner !== userId) {
      const title = (status === "confirmed" ? approvedTitle : declinedTitle)(resource.name, short(ev.title));
      await tx.insert(schema.notifications).values({ userId: ev.owner, kind: "calendar.approval_result", title, body: v.note || (status === "confirmed" ? APPROVED_BODY : DECLINED_BODY), link: `calendar:${ev.id}` });
      await publish({ type: "notification", userId: ev.owner, title }, tx).catch(() => undefined);
    }
    await audit({ orgId: orgId!, actorUserId: userId, action: status === "confirmed" ? "calendar.resource.approve" : "calendar.resource.decline", targetType: "resource", targetId: resourceId,
      meta: { name: resource.name, eventId, title: ev?.title.slice(0, 200), note: v.note || undefined } }, tx);
    return row;
  });
  return { status: decided.status };
}

/** The bookings of an event the person can see, with their approval state (event details). */
export async function bookingStates(eventId: string) {
  return getDb().select({ resourceId: B.resourceId, name: R.name, kind: R.kind, status: B.status, note: B.note, decidedAt: B.decidedAt }).from(B)
    .innerJoin(R, eq(R.id, B.resourceId)).where(eq(B.eventId, eventId)).orderBy(asc(R.name));
}
