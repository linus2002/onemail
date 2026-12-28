/**
 * Rooms and equipment: things people book with an event (a meeting room, a projector, a car). Admins keep
 * the list (Admin → Rooms and equipment); people pick them in the event editor. A resource can't be booked
 * twice at the same time: saving an event that would clash is refused (without saying whose booking it is), and repeating
 * events are checked over the next year. Bookings follow the event (moved with it, gone when it's deleted).
 */
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { expand, occurrenceZone, parseRRule } from "./recurrence";

export const resourceInput = z.object({
  name: z.string().trim().min(1, "Give it a name").max(100),
  kind: z.enum(["room", "equipment"]).default("room"),
  capacity: z.number().int().min(1).max(10_000).nullable().default(null),
  location: z.string().trim().max(200).default(""),
  description: z.string().trim().max(1000).default(""),
});

const R = schema.calendarResources, B = schema.resourceBookings;

export async function listResources(orgId: string, includeArchived = false) {
  return getDb().select().from(R).where(and(eq(R.orgId, orgId), includeArchived ? undefined : isNull(R.archivedAt))).orderBy(asc(R.kind), asc(R.name));
}

export async function createResource(ctx: { orgId: string; userId: string }, raw: unknown) {
  const v = resourceInput.parse(raw);
  const [row] = await getDb().insert(R).values({ ...v, orgId: ctx.orgId }).returning();
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.resource.create", targetType: "resource", targetId: row!.id, meta: { name: v.name } });
  return row!;
}

export async function updateResource(ctx: { orgId: string; userId: string }, id: string, raw: unknown) {
  const v = resourceInput.partial().parse(raw);
  const [row] = await getDb().update(R).set(v).where(and(eq(R.id, id), eq(R.orgId, ctx.orgId))).returning();
  if (!row) throw notFound("Resource");
  return row;
}

/** Archived: no new bookings, existing ones stay on people's events. */
export async function archiveResource(ctx: { orgId: string; userId: string }, id: string) {
  const [row] = await getDb().update(R).set({ archivedAt: new Date() }).where(and(eq(R.id, id), eq(R.orgId, ctx.orgId))).returning();
  if (!row) throw notFound("Resource");
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.resource.archive", targetType: "resource", targetId: id, meta: { name: row.name } });
}

type Timing = { startsAt: Date; endsAt: Date; rrule: string | null; exdates?: string[] | null; timezone?: string | null; allDay?: boolean | null };
const HORIZON_MS = 366 * 24 * 3600_000;

/** The times an event occupies, from `from` up to a year ahead (one interval for a single event). */
export function occupiedTimes(e: Timing, from = new Date(), to = new Date(from.getTime() + HORIZON_MS)): [number, number][] {
  const dur = e.endsAt.getTime() - e.startsAt.getTime();
  if (!e.rrule) return [[e.startsAt.getTime(), e.endsAt.getTime()]];
  let rule: ReturnType<typeof parseRRule>;
  try { rule = parseRRule(e.rrule); } catch { return [[e.startsAt.getTime(), e.endsAt.getTime()]]; }
  const starts = expand(e.startsAt, rule, new Date(from.getTime() - dur), to, dur, e.exdates ?? [], 1000, occurrenceZone(e));
  return starts.map((s) => [s.getTime(), s.getTime() + dur]);
}

const overlaps = (a: [number, number][], b: [number, number][]) => a.find(([s, e]) => b.some(([s2, e2]) => s < e2 && s2 < e));

/**
 * Books resources for an event (replacing its previous bookings). Refuses, before anything is saved, when a
 * resource is taken at one of the event's times. Only the organization's own resources, unarchived unless
 * the event already had it.
 */
export async function bookResources(tx: DBOrTx, orgId: string, event: Timing & { id: string }, resourceIds: string[]) {
  const ids = [...new Set(resourceIds)];
  // What the event already has: an archived room it booked before stays allowed (so the event can still be
  // saved, or the room removed); only newly added ones must be unarchived.
  const had = new Set((await tx.select({ id: B.resourceId }).from(B).where(eq(B.eventId, event.id))).map((b) => b.id));
  await tx.delete(B).where(eq(B.eventId, event.id));
  if (!ids.length) return [];
  const resources = await tx.select().from(R).where(and(eq(R.orgId, orgId), inArray(R.id, ids)));
  const usable = new Set(resources.filter((r) => !r.archivedAt || had.has(r.id)).map((r) => r.id));
  const missing = ids.filter((id) => !usable.has(id));
  if (missing.length) throw new AppError("invalid_input", "One of the rooms or equipment isn't available for booking any more");
  // Serialize bookings of these resources, so two people can't book the same slot at the same moment.
  for (const id of ids.sort()) await tx.execute(sqlLock(id));
  // Compared over the year from the event's first date (or today, if that has passed).
  const from = new Date(Math.max(Date.now(), event.startsAt.getTime()));
  const mine = occupiedTimes(event, from);
  const others = await tx.select({ resourceId: B.resourceId, e: schema.events }).from(B)
    .innerJoin(schema.events, eq(schema.events.id, B.eventId))
    // Bookings that could still clash: repeating ones, and single ones not over before the compared time (not years of history).
    .where(and(inArray(B.resourceId, ids), ne(B.eventId, event.id), or(isNotNull(schema.events.rrule), gt(schema.events.endsAt, new Date(Math.min(from.getTime(), event.startsAt.getTime()))))));
  for (const o of others) {
    // A single booking further out than the year compared: this series' dates around it are checked too, so an
    // endless weekly meeting can't take a room someone booked for one day two years from now.
    const far = !o.e.rrule && event.rrule && o.e.startsAt.getTime() > from.getTime() + HORIZON_MS;
    const clash = far
      ? overlaps(occupiedTimes(event, new Date(o.e.startsAt.getTime()), new Date(o.e.endsAt.getTime() + 1)), occupiedTimes(o.e, from))
      : overlaps(mine, occupiedTimes(o.e, from));
    if (clash) {
      // Only that it's taken, at this event's own time: not whose booking it is or what it's called.
      const name = resources.find((r) => r.id === o.resourceId)!.name;
      throw new AppError("conflict", `${name} is already booked at that time (${new Date(clash[0]).toISOString().slice(0, 16).replace("T", " ")} UTC). Choose another time or another room.`);
    }
  }
  await tx.insert(B).values(ids.map((resourceId) => ({ resourceId, eventId: event.id })));
  return ids;
}

const sqlLock = (id: string) => sql`select pg_advisory_xact_lock(hashtext(${`resource:${id}`}))`;

/** Which resources each event has booked. */
export async function bookingsFor(eventIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (!eventIds.length) return out;
  const rows = await getDb().select({ eventId: B.eventId, resourceId: B.resourceId }).from(B).where(inArray(B.eventId, eventIds));
  for (const r of rows) out.set(r.eventId, [...(out.get(r.eventId) ?? []), r.resourceId]);
  return out;
}

/** Busy times of the organization's resources between two dates (for the picker): no titles, only times. */
export async function resourceAvailability(orgId: string, from: Date, to: Date, exceptEventId?: string) {
  // Archived ones are left out, except those the event being edited already has (so they can be seen and removed).
  const kept = exceptEventId ? new Set((await bookingsFor([exceptEventId])).get(exceptEventId) ?? []) : new Set<string>();
  const resources = (await listResources(orgId, kept.size > 0)).filter((r) => !r.archivedAt || kept.has(r.id));
  if (!resources.length) return [];
  const rows = await getDb().select({ resourceId: B.resourceId, e: schema.events }).from(B)
    .innerJoin(schema.events, eq(schema.events.id, B.eventId))
    // Only bookings that can fall in the period: repeating ones, and single ones overlapping it.
    .where(and(inArray(B.resourceId, resources.map((r) => r.id)), exceptEventId ? ne(B.eventId, exceptEventId) : undefined,
      or(isNotNull(schema.events.rrule), and(gt(schema.events.endsAt, from), lt(schema.events.startsAt, to)))));
  return resources.map((r) => ({
    ...r,
    busy: rows.filter((x) => x.resourceId === r.id).flatMap((x) => occupiedTimes(x.e, from))
      .filter(([s, e]) => s < to.getTime() && e > from.getTime()).sort((a, b) => a[0] - b[0]).map(([s, e]) => ({ startsAt: new Date(s).toISOString(), endsAt: new Date(e).toISOString() })),
  }));
}
