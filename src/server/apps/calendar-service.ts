/**
 * Calendar scheduling engine: event writes, reminders and iTIP invitations.
 *
 * Reminders: one delayed job per upcoming occurrence (versioned by the event's time, rule and reminder,
 * see reminderVersion, so moves/deletes make stale jobs no-ops). Firing creates an in-app notification
 * (real-time via NOTIFY/SSE) and a reminder email, then arms the next occurrence.
 *
 * Invitations (RFC 5546 iTIP over email, interoperable with other providers):
 *  - organizer saves an event with attendees → METHOD:REQUEST to every attendee
 *  - removed attendees / deleted event → METHOD:CANCEL
 *  - attendee answers from the email → copy saved in their calendar + METHOD:REPLY
 *  - incoming REPLY/CANCEL/updated REQUEST are applied automatically (job calendar.itip),
 *    only when the sender is the matching attendee/organizer.
 */
import { createHash } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema, type Tx } from "../db";
import type { Attendee } from "../db/schema";
import { AppError, notFound } from "../platform/errors";
import { enqueue, type JobHandler } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { blobStore } from "../platform/storage";
import { env } from "../env";
import { composeMime, sendSystemMessage } from "../mail/system-send";
import { ingestRaw } from "../mail/ingest";
import { acceptedRRule, allDayUtc, expand, isOverrideOf, occurrenceZone, overrideUid, parseRRule, safeRRule, sameClock, sameRecurrence, seriesOfOverride } from "./recurrence";
import { buildItip, parseItip, type ItipEvent, type ItipMethod, type PartStat } from "./formats";
import { formatForUser, regionFor } from "../settings/preferences";
import { writableCalendar } from "./calendar-sharing";
import { bookResources } from "./resources";
import { assertAttachable, filesOfEvent, invitationFiles, setEventFiles } from "./event-attachments";
import { requireMailbox } from "../auth/authz";
import { fromWall, isValidTimeZone, wallOf } from "../../lib/time";

type EventRow = typeof schema.events.$inferSelect;
export interface EventInput {
  calendarId: string; title: string; description: string; location: string; startsAt: Date; endsAt: Date; allDay: boolean;
  timezone: string; rrule: string | null; reminderMinutes: number | null; attendees: Attendee[];
  /** busy (default) | free | out_of_office */
  showAs?: "busy" | "free" | "out_of_office";
  /** Rooms and equipment booked with it (apps/resources.ts); undefined leaves bookings as they are. */
  resourceIds?: string[];
  /** Files on the event (apps/event-attachments.ts): uploads or files it already has; undefined leaves them as they are. */
  attachmentIds?: string[];
}

const STATUS_TO_PARTSTAT: Record<Attendee["status"], PartStat> = { needs_action: "NEEDS-ACTION", accepted: "ACCEPTED", declined: "DECLINED", tentative: "TENTATIVE" };
const PARTSTAT_TO_STATUS: Record<PartStat, Attendee["status"]> = { "NEEDS-ACTION": "needs_action", ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentative" };

/** An event the user may change: in their own calendar, or one shared with them for editing. */
async function ownEvent(userId: string, id: string) {
  const e = await getDb().query.events.findFirst({ where: eq(schema.events.id, id) });
  if (!e) throw notFound("Event");
  const { calendar, level } = await writableCalendar(userId, e.calendarId);
  return { event: e, calendar, level };
}
async function orgOf(userId: string): Promise<string> {
  const m = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId), columns: { orgId: true } });
  if (!m) throw new AppError("forbidden", "Not a member of an organization");
  return m.orgId;
}
const guestsNeedOwner = () => new AppError("forbidden", "Only the calendar's owner can invite guests to its events");

/** The user's primary mailbox (organizer identity for invitations, reminder destination). */
export async function primaryMailbox(userId: string) {
  const rows = await getDb().select({ id: schema.mailboxes.id, address: schema.mailboxes.address, displayName: schema.mailboxes.displayName })
    .from(schema.mailboxAccess).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner"))).orderBy(schema.mailboxes.createdAt).limit(1);
  return rows[0] ?? null;
}

/** An invitation's start and end as stored (all-day: UTC midnights, see allDayUtc). */
const allDayDates = (e: ItipEvent) => { const t = allDayUtc(e, e.timeZone); return { startsAt: t.startsAt, endsAt: t.endsAt }; };

const mergeExdates = (...lists: (string[] | undefined)[]) => [...new Set(lists.flatMap((l) => l ?? []))].slice(0, 1000);

/**
 * An invitation copy's cancelled dates once the organizer sends the series again: the organizer's own, exactly as
 * sent now (a date they restored shows again), plus the person's own ones (dates they declined, dates kept as changed
 * events: whatever wasn't in the organizer's last list), moved along when the series moved. `moved` maps the person's
 * dates that moved, for renameOverrides.
 */
export function copyExdates(copy: (Timing & { exdates: string[]; organizerExdates?: string[] | null }) | undefined, next: Timing, organizer: string[] | undefined) {
  if (!next.rrule) return { exdates: [] as string[], organizerExdates: [] as string[], moved: new Map<string, string>() };
  const theirs = new Set(copy?.organizerExdates ?? []);
  const personal = copy ? copy.exdates.filter((x) => !theirs.has(x)) : [];
  const r = copy && personal.length ? remapExceptions({ ...copy, exdates: personal }, next) : { exdates: [] as string[], moved: new Map<string, string>() };
  return { exdates: mergeExdates(organizer, r.exdates), organizerExdates: mergeExdates(organizer), moved: r.moved };
}

const dedupeAttendees =(list: Attendee[], organizer?: string) =>
  [...new Map(list.filter((a) => a.email.toLowerCase() !== organizer?.toLowerCase()).map((a) => [a.email.toLowerCase(), { ...a, email: a.email.toLowerCase() }])).values()];

function toItip(e: EventRow, organizer: { email: string; name?: string } | null, recurrenceId: Date | null = null): ItipEvent {
  return {
    uid: e.uid, title: e.title, description: e.description, location: e.location, startsAt: e.startsAt, endsAt: e.endsAt, allDay: e.allDay, rrule: e.rrule, recurrenceId, timeZone: e.timezone, exdates: e.exdates ?? [],
    sequence: e.sequence, organizer, attendees: e.attendees.map((a) => ({ email: a.email, name: a.name, partstat: STATUS_TO_PARTSTAT[a.status] })),
  };
}

// ================================================================ event writes
/**
 * A new event is made in three steps, so callers that already hold a transaction (booking pages) can do the
 * write on that same connection: prepareEvent (checks and lookups, outside any transaction), insertEvent
 * (inside one), announceEvent (reminder and invitations, after it committed).
 */
export type PreparedEvent = { input: EventInput; attendees: Attendee[]; orgId: string | null };

/** `relatedEventId`: an event whose files the new one may take too (a date detached from its series). */
export async function prepareEvent(userId: string, given: EventInput, relatedEventId?: string): Promise<PreparedEvent> {
  const input = allDayUtc(given, given.timezone);
  const { level } = await writableCalendar(userId, input.calendarId);
  if (level !== "owner" && input.attendees.length) throw guestsNeedOwner();
  await assertAttachable(userId, input.attachmentIds, relatedEventId);
  const me = await primaryMailbox(userId);
  const attendees = dedupeAttendees(input.attendees.map((a) => ({ ...a, status: "needs_action" as const })), me?.address);
  return { input, attendees, orgId: input.resourceIds?.length ? await orgOf(userId) : null };
}

/** Saves the event and its room bookings with `tx` only: a clash refuses both. */
export async function insertEvent(tx: Tx, p: PreparedEvent) {
  const { resourceIds, attachmentIds, ...fields } = p.input;
  const [r] = await tx.insert(schema.events).values({ ...fields, attendees: p.attendees, uid: `${crypto.randomUUID()}@relaymail` }).returning();
  if (resourceIds?.length) await bookResources(tx, p.orgId!, r!, resourceIds);
  if (attachmentIds?.length) await setEventFiles(tx, r!.id, attachmentIds);
  return r!;
}

/** After the event is committed: its reminder, and invitations to its guests. */
export async function announceEvent(row: EventRow) {
  await scheduleReminder(row);
  if (row.attendees.length) await enqueue("calendar.invite", { eventId: row.id, method: "REQUEST", to: row.attendees.map((a) => a.email) });
}

export async function createEvent(userId: string, input: EventInput) {
  const p = await prepareEvent(userId, input);
  const row = await getDb().transaction((tx) => insertEvent(tx, p));
  await announceEvent(row);
  return row;
}

/**
 * Change one date of a repeating event: that occurrence leaves the series (guests get a
 * cancellation for that date) and becomes its own event with the changes (guests get an
 * invitation for it). Works with any calendar app the guests use. Both happen in one
 * transaction, and guests hear about it only once it's saved: a room clash changes nothing.
 */
export async function detachOccurrence(userId: string, id: string, occurrence: string, input: EventInput) {
  const { event, level } = await ownEvent(userId, id);
  if (!event.rrule) throw new AppError("invalid_input", "This event doesn't repeat");
  if (event.organizer) throw new AppError("forbidden", "Only the organizer can change this event");
  if (level !== "owner" && event.attendees.length) throw guestsNeedOwner();
  const occ = new Date(occurrence);
  if (Number.isNaN(occ.getTime())) throw new AppError("invalid_input", "Unknown date");
  const p = await prepareEvent(userId, { ...input, rrule: null }, id);
  const sequence = event.sequence + 1;
  const row = await getDb().transaction(async (tx) => {
    // The date leaves the series first, so the series' own room booking for it doesn't count as a clash.
    await tx.update(schema.events).set({ exdates: [...event.exdates, occ.toISOString()], sequence }).where(eq(schema.events.id, id));
    return insertEvent(tx, p);
  });
  await cancelOccurrenceForGuests(userId, event, occ, sequence);
  await announceEvent(row);
  return row;
}

/** Guests hear about one date only (RECURRENCE-ID); the rest of the series stays. */
async function cancelOccurrenceForGuests(userId: string, event: EventRow, occ: Date, sequence: number) {
  if (event.organizer || !event.attendees.length) return;
  const dur = event.endsAt.getTime() - event.startsAt.getTime();
  await enqueue("calendar.invite", { method: "CANCEL", to: event.attendees.map((a) => a.email), ownerId: userId, recurrenceId: occ.toISOString(),
    snapshot: snapshot({ ...event, sequence, startsAt: occ, endsAt: new Date(occ.getTime() + dur) }) });
}

/**
 * A changed date (an override event) was edited or deleted outside CalDAV: its series' stored device text, which
 * still holds the old version of that date (and hides the override from CalDAV, dav/server.ts), is no longer what
 * we serve. Touching the series bumps its version, so devices get Bishnoi's text of the series (skipping that
 * date) and the override as an item of its own, with the change.
 */
async function staleSeriesText(e: Pick<EventRow, "uid" | "calendarId">) {
  const series = seriesOfOverride(e.uid);
  if (!series) return;
  await getDb().update(schema.events).set({ updatedAt: new Date() }).where(and(eq(schema.events.calendarId, e.calendarId), eq(schema.events.uid, series),
    sql`${schema.events.davRaw} is not null and ${schema.events.davRawVersion} = ${schema.events.davVersion}`));
}

export async function updateEvent(userId: string, id: string, given: EventInput) {
  const input = allDayUtc(given, given.timezone);
  const { event, level } = await ownEvent(userId, id);
  const target = await writableCalendar(userId, input.calendarId);
  if ((level !== "owner" || target.level !== "owner") && (event.attendees.length || input.attendees.length)) throw guestsNeedOwner();
  const db = getDb();
  if (event.organizer) {
    // Invitation copy: the organizer owns the details; the attendee may only move it, change their reminder, or how it shows (e.g. out of office).
    const [row] = await db.update(schema.events).set({ calendarId: input.calendarId, reminderMinutes: input.reminderMinutes, ...(input.showAs ? { showAs: input.showAs } : {}), updatedAt: new Date() }).where(eq(schema.events.id, id)).returning();
    await scheduleReminder(row!);
    return row!;
  }
  const me = await primaryMailbox(userId);
  const prev = new Map(event.attendees.map((a) => [a.email.toLowerCase(), a]));
  const attendees = dedupeAttendees(input.attendees, me?.address).map((a) => ({ ...a, status: prev.get(a.email)?.status ?? "needs_action" }));
  const removed = event.attendees.filter((a) => !attendees.some((x) => x.email === a.email.toLowerCase())).map((a) => a.email);
  const added = attendees.filter((a) => !prev.has(a.email)).map((a) => a.email);
  // Guests hear only about changes that matter to them (iTIP): time, repeat rule, title, place or description.
  // A reminder, colour, calendar or "show as" change is personal: no new SEQUENCE, no mail to everyone.
  // New or removed files are news for the guests too (the invitation carries them).
  await assertAttachable(userId, input.attachmentIds, id);
  const filesBefore = input.attachmentIds ? (await filesOfEvent(id)).map((f) => f.id).sort() : null;
  const filesChanged = Boolean(filesBefore && JSON.stringify(filesBefore) !== JSON.stringify([...new Set(input.attachmentIds)].sort()));
  const changed = meaningfulChange(event, input) || filesChanged;
  const { resourceIds, attachmentIds, ...fields } = input;
  // Cancelled and changed dates follow the series when it moves (and go when they're no longer one of its dates).
  const carried = remapExceptions(event, fields);
  const row = await db.transaction(async (tx) => {
    const [r] = await tx.update(schema.events).set({ ...fields, exdates: carried.exdates, attendees, sequence: changed || removed.length ? event.sequence + 1 : event.sequence, updatedAt: new Date() }).where(eq(schema.events.id, id)).returning();
    await renameOverrides(tx, event.calendarId, event.uid, carried.moved);
    // Bookings move with the event; a new time that clashes refuses the change.
    const keep = resourceIds ?? (await tx.select({ id: schema.resourceBookings.resourceId }).from(schema.resourceBookings).where(eq(schema.resourceBookings.eventId, id))).map((b) => b.id);
    if (keep.length || resourceIds) await bookResources(tx, await orgOf(userId), r!, keep);
    if (attachmentIds) await setEventFiles(tx, id, attachmentIds);
    return r!;
  });
  await scheduleReminder(row!);
  await staleSeriesText(event);
  const to = changed ? attendees.map((a) => a.email) : added;
  if (to.length) await enqueue("calendar.invite", { eventId: id, method: "REQUEST", to });
  if (removed.length) await enqueue("calendar.invite", { method: "CANCEL", to: removed, snapshot: snapshot(row!), ownerId: userId });
  return row!;
}

/**
 * Changed dates kept as their own events (uid#recurrence-id, from a device or an organizer's invitation) now stand
 * for the moved date (`moved`, from remapExceptions). In two steps, so a date moving onto another one's old place
 * (a move by exactly a week) never meets it. A rename onto a date that already has its own changed event (one that
 * isn't moving away itself) is skipped, as is a second one onto the same date: never two events with one uid.
 */
export async function renameOverrides(tx: Tx, calendarId: string, uid: string, moved: Map<string, string>) {
  if (!moved.size) return;
  const all = [...moved].map(([from, to]) => ({ from: overrideUid(uid, new Date(from)), to: overrideUid(uid, new Date(to)) }));
  const existing = new Set((await tx.select({ uid: schema.events.uid }).from(schema.events)
    .where(and(eq(schema.events.calendarId, calendarId), inArray(schema.events.uid, [...all.map((r) => r.from), ...all.map((r) => r.to)])))).map((r) => r.uid));
  // A skipped rename leaves its event where it is, which may block another one onto that date: settled until none changes.
  let picked = all.filter((r) => existing.has(r.from));
  for (;;) {
    const moving = new Set(picked.map((r) => r.from));
    const seen = new Set<string>();
    const next = picked.filter((r) => {
      if ((existing.has(r.to) && !moving.has(r.to)) || seen.has(r.to)) return false;
      seen.add(r.to);
      return true;
    });
    if (next.length === picked.length) break;
    picked = next;
  }
  const renames = picked.map((r) => ({ ...r, tmp: `${crypto.randomUUID()}#moving` }));
  for (const step of [["from", "tmp"], ["tmp", "to"]] as const) {
    for (const r of renames) await tx.update(schema.events).set({ uid: r[step[1]], updatedAt: new Date() }).where(and(eq(schema.events.calendarId, calendarId), eq(schema.events.uid, r[step[0]])));
  }
}

type Timing = Pick<EventRow, "startsAt" | "rrule" | "allDay"> & { timezone?: string | null };
/** Whether `t` is one of the dates of a series (repeated in `zone`). */
function isOccurrence(series: Timing, t: Date): boolean {
  const rule = safeRRule(series.rrule);
  if (!rule) return false;
  try { return expand(series.startsAt, rule, new Date(t.getTime() - 1), new Date(t.getTime() + 1), 0, [], 1, occurrenceZone(series)).some((d) => d.getTime() === t.getTime()); }
  catch { return false; }
}

/**
 * A series' cancelled dates (EXDATE: exact instants) after it is moved or its rule changes. When the first date moves,
 * every date moves by the same wall-clock step in the event's zone (10:00 → 11:00 stays 11:00 across a daylight-saving
 * change), so a cancelled date moves with it; one that is no longer a date of the series (the rule changed) is dropped
 * rather than left to hide nothing, or to hide a date it never meant. `moved` maps each kept date that changed.
 */
export function remapExceptions(prev: Timing & { exdates: string[] }, next: Timing): { exdates: string[]; moved: Map<string, string> } {
  const moved = new Map<string, string>();
  if (!next.rrule || !prev.exdates.length) return { exdates: next.rrule ? prev.exdates : [], moved };
  const fromZone = occurrenceZone(prev), toZone = occurrenceZone(next);
  const wallMs = (d: Date, z: string) => { const w = wallOf(d, z); return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s); };
  const step = wallMs(next.startsAt, toZone) - wallMs(prev.startsAt, fromZone);
  const same = step === 0 && fromZone === toZone && prev.rrule === next.rrule;
  const out: string[] = [];
  for (const x of prev.exdates) {
    const d = new Date(x);
    if (Number.isNaN(d.getTime())) continue;
    if (same) { out.push(x); continue; }
    const w = new Date(wallMs(d, fromZone) + step);
    const shifted = fromWall(toZone, w.getUTCFullYear(), w.getUTCMonth() + 1, w.getUTCDate(), w.getUTCHours(), w.getUTCMinutes(), w.getUTCSeconds());
    // Unmoved dates (only the rule or zone changed) may stay where they are; once the series moved, the old instant
    // is some other meeting's date (e.g. the next week's), which the person never cancelled: dropped instead.
    const keep = isOccurrence(next, shifted) ? shifted : step === 0 && isOccurrence(next, d) ? d : null;
    if (!keep) continue;
    const k = keep.toISOString();
    // Two cancelled dates landing on the same one keep a single entry, and only the first carries its changed date along.
    if (out.includes(k)) continue;
    out.push(k);
    if (keep.getTime() !== d.getTime()) moved.set(d.toISOString(), k);
  }
  return { exdates: out, moved };
}

/** Whether an edit changes what guests were invited to (so it needs a new SEQUENCE and an updated invitation). */
export function meaningfulChange(e: Pick<EventRow, "title" | "description" | "location" | "startsAt" | "endsAt" | "allDay" | "rrule" | "timezone">, input: Pick<EventInput, "title" | "description" | "location" | "startsAt" | "endsAt" | "allDay" | "rrule" | "timezone">): boolean {
  return e.title !== input.title || e.description !== input.description || e.location !== input.location
    || e.startsAt.getTime() !== input.startsAt.getTime() || e.endsAt.getTime() !== input.endsAt.getTime() || e.allDay !== input.allDay
    // The same dates written another way (a phone sends "FREQ=WEEKLY" back as "FREQ=WEEKLY;BYDAY=TU") is no change.
    || !sameRecurrence(e.rrule, input.rrule, input.startsAt, occurrenceZone(input))
    // The zone decides where a repeating event's later dates fall (a zone keeping the same clock, e.g. Paris for
    // Berlin, doesn't move any; all-day dates don't depend on it). Checked over the coming year, not the past.
    || (Boolean(input.rrule) && !input.allDay && e.timezone !== input.timezone
      && !sameClock(e.timezone, input.timezone, new Date(Math.max(Date.now(), input.startsAt.getTime()))));
}

const snapshot = (e: EventRow) => ({ ...e, startsAt: e.startsAt.toISOString(), endsAt: e.endsAt.toISOString(), createdAt: e.createdAt.toISOString(), updatedAt: e.updatedAt.toISOString() });

export async function deleteEvent(userId: string, id: string, occurrence: string | null) {
  const { event, level } = await ownEvent(userId, id);
  if (level !== "owner" && !event.organizer && event.attendees.length) throw guestsNeedOwner();
  const db = getDb();
  if (occurrence && event.rrule) {
    const occ = new Date(occurrence);
    const sequence = event.sequence + 1;
    await db.update(schema.events).set({ exdates: [...event.exdates, occ.toISOString()], sequence }).where(eq(schema.events.id, id));
    await cancelOccurrenceForGuests(userId, event, occ, sequence);
    return;
  }
  await db.delete(schema.events).where(eq(schema.events.id, id));
  await staleSeriesText(event);
  if (!event.organizer && event.attendees.length) {
    await enqueue("calendar.invite", { method: "CANCEL", to: event.attendees.map((a) => a.email), snapshot: snapshot({ ...event, sequence: event.sequence + 1 }), ownerId: userId });
  }
}

/**
 * A calendar is about to be deleted: guests of the events its owner organized there are told they're cancelled, as
 * when each is deleted on its own. Only events still to come (a series with a date ahead); past ones stay quiet.
 */
export async function cancelCalendarInvitations(userId: string, calendarId: string, now = new Date()) {
  await (await calendarCancellations(userId, calendarId, now))();
}

/**
 * The cancellations for a calendar about to be deleted (see cancelCalendarInvitations), worked out while its events
 * are still there; the returned function sends them. Call it once the delete has succeeded, so a delete that fails
 * tells nobody their meeting is off.
 */
export async function calendarCancellations(userId: string, calendarId: string, now = new Date()): Promise<() => Promise<void>> {
  const rows = await getDb().select().from(schema.events).where(and(eq(schema.events.calendarId, calendarId), sql`${schema.events.organizer} is null`, sql`jsonb_array_length(${schema.events.attendees}) > 0`));
  const jobs: Record<string, unknown>[] = [];
  for (const e of rows) {
    const rule = safeRRule(e.rrule);
    const ahead = rule ? expand(e.startsAt, rule, now, new Date(8.64e15), e.endsAt.getTime() - e.startsAt.getTime(), e.exdates, 1, occurrenceZone(e)).length > 0 : e.endsAt > now;
    if (!ahead) continue;
    jobs.push({ method: "CANCEL", to: e.attendees.map((a) => a.email), snapshot: snapshot({ ...e, sequence: e.sequence + 1 }), ownerId: userId });
  }
  return async () => { for (const j of jobs) await enqueue("calendar.invite", j); };
}

// ================================================================ reminders
export function nextReminderOccurrence(e: Pick<EventRow, "startsAt" | "endsAt" | "rrule" | "exdates" | "reminderMinutes"> & { timezone?: string; allDay?: boolean | null }, after: Date): Date | null {
  if (e.reminderMinutes === null) return null;
  const lead = e.reminderMinutes * 60_000;
  const earliestStart = new Date(after.getTime() + lead);
  // An all-day date (a UTC midnight) starts at local midnight in the event's zone (as scheduleReminder fires it),
  // up to a day after or before its UTC midnight: compared at that instant.
  const realStart = (occ: Date) => reminderStart(e, occ).getTime();
  if (!e.rrule) return realStart(e.startsAt) > earliestStart.getTime() - 30_000 ? e.startsAt : null;
  const from = e.allDay ? new Date(earliestStart.getTime() - 86400_000) : earliestStart;
  const rule = safeRRule(e.rrule);
  if (!rule) return realStart(e.startsAt) > earliestStart.getTime() - 30_000 ? e.startsAt : null; // unreadable rule: the first date only
  const occ = expand(e.startsAt, rule, from, new Date(from.getTime() + 800 * 86400_000), 0, e.exdates, e.allDay ? 4 : 1, occurrenceZone(e));
  return occ.find((o) => !e.allDay || realStart(o) > earliestStart.getTime()) ?? null;
}

/** When an occurrence starts: a timed one as it is; an all-day date at midnight of that date in the event's zone, where its owner is. */
function reminderStart(e: { allDay?: boolean | null; timezone?: string | null }, occ: Date): Date {
  if (!e.allDay) return occ;
  const zone = e.timezone && isValidTimeZone(e.timezone) ? e.timezone : "UTC";
  return fromWall(zone, occ.getUTCFullYear(), occ.getUTCMonth() + 1, occ.getUTCDate());
}

/**
 * What a pending reminder depends on: when the event happens and how long before it reminds. A reminder job carries
 * it and does nothing once it no longer matches (the time or rule changed, and that change armed a new reminder).
 * Other changes (a title, guests' answers, a date cancelled, the device text refreshed) leave it valid, so a write
 * that touches the event without re-arming the reminder can't silently stop it. Cancelled dates are checked when
 * the job runs (it skips to the next date).
 */
export function reminderVersion(e: Pick<EventRow, "startsAt" | "endsAt" | "rrule" | "reminderMinutes" | "allDay" | "timezone">): string {
  const key = [e.startsAt.toISOString(), e.endsAt.toISOString(), e.rrule ?? "", e.reminderMinutes ?? "", e.allDay ? 1 : 0, e.timezone ?? ""].join("|");
  return `v2:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

export async function scheduleReminder(e: EventRow, after = new Date()) {
  const occ = nextReminderOccurrence(e, after);
  if (!occ) return;
  const startsAt = reminderStart(e, occ);
  const runAt = new Date(Math.max(Date.now(), startsAt.getTime() - e.reminderMinutes! * 60_000));
  const version = reminderVersion(e);
  await enqueue("calendar.reminder", { eventId: e.id, occurrence: occ.toISOString(), version },
    { runAt, dedupeKey: `rem:${e.id}:${occ.toISOString()}:${version}`, maxAttempts: 5 });
}

const fmtWhen = (start: Date, end: Date, allDay: boolean, tz: string) => {
  // All-day dates are UTC midnights: read in UTC (in a zone west of it they'd show the day before).
  const o: Intl.DateTimeFormatOptions = allDay ? { dateStyle: "full", timeZone: "UTC" } : { dateStyle: "full", timeStyle: "short", timeZone: tz };
  try {
    return allDay ? new Intl.DateTimeFormat("en", o).format(start)
      : `${new Intl.DateTimeFormat("en", o).format(start)} – ${new Intl.DateTimeFormat("en", { timeStyle: "short", timeZone: tz }).format(end)} (${tz})`;
  } catch {
    return start.toUTCString();
  }
};

export const reminderJob: JobHandler = async (p) => {
  const db = getDb();
  const e = await db.query.events.findFirst({ where: eq(schema.events.id, String(p.eventId)) });
  // Deleted, or its time / rule / reminder changed since scheduling (that change armed a new one). Jobs queued before
  // versions were content-based carry the row's updated_at.
  if (!e || e.reminderMinutes === null || (p.version !== reminderVersion(e) && p.version !== e.updatedAt.toISOString())) return;
  const occurrence = new Date(String(p.occurrence));
  if (e.exdates.includes(occurrence.toISOString())) { await scheduleReminder(e, occurrence); return; }
  const cal = await db.query.calendars.findFirst({ where: eq(schema.calendars.id, e.calendarId) });
  if (!cal?.userId) return; // gone, or a group calendar (reminders are personal)
  const end = new Date(occurrence.getTime() + (e.endsAt.getTime() - e.startsAt.getTime()));
  const when = fmtWhen(occurrence, end, e.allDay, e.timezone);
  await db.insert(schema.notifications).values({ userId: cal.userId, kind: "calendar.reminder", title: `Reminder: ${e.title}`, body: `${when}${e.location ? ` · ${e.location}` : ""}`, link: `calendar:${e.id}` });
  await publish({ type: "notification", userId: cal.userId, title: `Reminder: ${e.title}` });
  const mb = await primaryMailbox(cal.userId);
  if (mb) {
    const host = env().SMTP_HOSTNAME;
    const raw = await composeMime({
      from: `"Calendar" <calendar@${host}>`, to: mb.address, subject: `Reminder: ${e.title} @ ${when}`,
      text: [`${e.title}`, `When: ${when}`, e.location ? `Where: ${e.location}` : "", e.description ? `\n${e.description}` : ""].filter(Boolean).join("\n"),
      headers: { "Auto-Submitted": "auto-generated" },
    });
    await ingestRaw(raw, { mailFrom: `calendar@${host}`, rcptTo: [mb.address] }, { trustedLocal: true });
  }
  if (e.rrule) await scheduleReminder(e, new Date(reminderStart(e, occurrence).getTime() - e.reminderMinutes * 60_000 + 1000));
};

// ================================================================ outgoing invitations
export const inviteJob: JobHandler = async (p) => {
  const db = getDb();
  const method = String(p.method) as ItipMethod;
  const to = (p.to as string[]) ?? [];
  if (!to.length) return;
  let event: EventRow | undefined;
  let ownerId: string | undefined;
  if (p.eventId) {
    event = await db.query.events.findFirst({ where: eq(schema.events.id, String(p.eventId)) });
    if (!event) return;
    ownerId = (await db.query.calendars.findFirst({ where: eq(schema.calendars.id, event.calendarId) }))?.userId ?? undefined;
  } else if (p.snapshot) {
    const s = p.snapshot as Record<string, unknown>;
    event = { ...(s as unknown as EventRow), startsAt: new Date(String(s.startsAt)), endsAt: new Date(String(s.endsAt)), createdAt: new Date(String(s.createdAt)), updatedAt: new Date(String(s.updatedAt)) };
    ownerId = String(p.ownerId);
  }
  if (!event || !ownerId) return;
  const mb = await primaryMailbox(ownerId);
  if (!mb) return;
  const organizer = { email: mb.address, name: mb.displayName };
  const recurrenceId = p.recurrenceId ? new Date(String(p.recurrenceId)) : null;
  // A series' changed dates (kept as uid#date events, e.g. moved on a phone) go along as such, not as cancelled dates.
  const changedDates = method === "REQUEST" && event.rrule && !recurrenceId
    ? (await db.select().from(schema.events).where(and(eq(schema.events.calendarId, event.calendarId), isOverrideOf(event.uid), sql`${schema.events.organizer} is null`)))
      .flatMap((o) => { const rid = new Date(o.uid.slice(event!.uid.length + 1)); return Number.isNaN(rid.getTime()) ? [] : [toItip({ ...o, sequence: event!.sequence }, organizer, rid)]; })
    : [];
  // Files on the event (event-attachments.ts): links for calendar apps, and the files themselves while they fit.
  const files = method === "REQUEST" && p.eventId ? await invitationFiles(event.id) : { mail: [], links: [], omitted: [] };
  const ics = buildItip(method, { ...toItip(event, organizer, recurrenceId), attach: files.links }, changedDates);
  const when = fmtWhen(event.startsAt, event.endsAt, event.allDay, event.timezone);
  const prefix = method === "CANCEL" ? "Cancelled" : method === "DECLINECOUNTER" ? "Time kept" : event.sequence > 0 ? "Updated invitation" : "Invitation";
  const subject = `${prefix}: ${event.title} @ ${when}`;
  const raw = await composeMime({
    from: { name: mb.displayName, address: mb.address }, to, subject,
    text: [
      method === "CANCEL" ? `${mb.displayName} has cancelled this event.` : method === "DECLINECOUNTER" ? `${mb.displayName} kept the original time for this event.` : `${mb.displayName} has invited you to an event.`, "",
      event.title, `When: ${when}`, event.location ? `Where: ${event.location}` : "", `Organizer: ${mb.displayName} <${mb.address}>`,
      `Guests: ${event.attendees.map((a) => a.email).join(", ")}`, event.description ? `\n${event.description}` : "",
      files.mail.length ? `\nFiles: ${files.mail.map((f) => f.filename).join(", ")}` : "",
      files.omitted.length ? `\nFiles (too large to attach; open them from the event in your calendar): ${files.omitted.join(", ")}` : "",
    ].filter((l) => l !== "").join("\n"),
    icalEvent: { method, filename: "invite.ics", content: ics },
    ...(files.mail.length ? { attachments: files.mail } : {}),
    headers: { "Auto-Submitted": "auto-generated" },
  });
  await sendSystemMessage(mb.id, raw, mb.address, to, { subject, snippet: method === "CANCEL" ? "Event cancelled" : "Event invitation" });
};

// ================================================================ incoming invitations
async function messageItip(mailboxId: string, messageId: string) {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(schema.messages.id, messageId), eq(schema.messages.mailboxId, mailboxId)) });
  if (!msg) throw notFound("Message");
  const atts = await db.select().from(schema.attachments).where(eq(schema.attachments.messageId, messageId));
  const ics = atts.find((a) => /^(text\/calendar|application\/ics)/i.test(a.contentType) || /\.ics$/i.test(a.filename));
  if (!ics) return { msg, itip: null };
  const parsed = parseItip((await blobStore().get(ics.blobKey)).toString("utf8"));
  // A message may carry a series and changed dates of it (RECURRENCE-ID): the series (master) leads.
  const event = parsed.events.find((e) => !e.recurrenceId) ?? parsed.events[0];
  return { msg, itip: event ? { method: parsed.method, event, events: parsed.events.filter((e) => e.uid === event.uid) } : null };
}

/** Changed dates of a repeating event the person keeps as their own events (see saveOverride), any or one. */
async function userOverrides(userId: string, uid: string, recurrenceId?: Date) {
  const cals = await getDb().select({ id: schema.calendars.id }).from(schema.calendars).where(eq(schema.calendars.userId, userId));
  if (!cals.length) return [];
  return getDb().select().from(schema.events).where(and(inArray(schema.events.calendarId, cals.map((c) => c.id)),
    recurrenceId ? eq(schema.events.uid, overrideUid(uid, recurrenceId)) : isOverrideOf(uid)));
}

/**
 * Attendee side: the organizer changed one date of a repeating event (a VEVENT with RECURRENCE-ID and no RRULE).
 * That date leaves the person's copy of the series (EXDATE) and the changed occurrence is kept as its own event
 * (uid: overrideUid), the way detachOccurrence does it on the organizer's side; the rest of the series stays.
 * Unless `force` (the person answering), an update older than what they have is ignored. Returns the saved event.
 */
async function saveOverride(calendarId: string, seriesId: string | null, ov: ItipEvent, attendees: Attendee[], force = false): Promise<EventRow | null> {
  const rid = ov.recurrenceId!;
  const ridIso = rid.toISOString();
  const uid = overrideUid(ov.uid, rid);
  // All-day dates carry no zone: they're the calendar owner's days.
  const allDayZone = ov.allDay && !ov.timeZone ? await calendarOwnerZone(calendarId) : null;
  const saved = await getDb().transaction(async (tx) => {
    const series = seriesId ? await tx.query.events.findFirst({ where: eq(schema.events.id, seriesId) }) : undefined;
    const existing = await tx.query.events.findFirst({ where: and(eq(schema.events.calendarId, calendarId), eq(schema.events.uid, uid)) });
    if (!force && (existing ? ov.sequence <= existing.sequence : series && series.exdates.includes(ridIso) && ov.sequence <= series.sequence)) return null;
    let seriesRow: EventRow | undefined;
    if (series?.rrule && !series.exdates.includes(ridIso)) {
      [seriesRow] = await tx.update(schema.events).set({ exdates: [...series.exdates, ridIso], updatedAt: new Date() }).where(eq(schema.events.id, series.id)).returning();
    }
    const fields = {
      title: ov.title, description: ov.description, location: ov.location, ...allDayDates(ov), allDay: ov.allDay, rrule: null,
      timezone: ov.timeZone ?? allDayZone ?? series?.timezone ?? "UTC", attendees, organizer: ov.organizer!.email, sequence: ov.sequence, updatedAt: new Date(),
    };
    const [row] = existing
      ? await tx.update(schema.events).set(fields).where(eq(schema.events.id, existing.id)).returning()
      : await tx.insert(schema.events).values({ ...fields, uid, calendarId, reminderMinutes: series ? series.reminderMinutes : 15, showAs: series?.showAs ?? "busy" }).returning();
    return { row: row!, seriesRow };
  });
  if (!saved) return null;
  if (saved.seriesRow) await scheduleReminder(saved.seriesRow);
  await scheduleReminder(saved.row);
  return saved.row;
}

/** The person's zone (their region setting). */
async function userZone(userId: string | null | undefined) {
  const z = (await regionFor(userId)).timeZone;
  return z && isValidTimeZone(z) ? z : "UTC";
}
/** The zone of whoever owns an address here (their region setting), else `fallback` when it's a zone, else UTC. */
async function addressZone(address: string, fallback?: string | null) {
  const [owner] = await getDb().select({ userId: schema.mailboxAccess.userId }).from(schema.mailboxes)
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.mailboxId, schema.mailboxes.id), eq(schema.mailboxAccess.permission, "owner")))
    .where(eq(schema.mailboxes.address, address.toLowerCase())).limit(1);
  if (owner) return userZone(owner.userId);
  return fallback && isValidTimeZone(fallback) ? fallback : "UTC";
}
async function calendarOwnerZone(calendarId: string) {
  const cal = await getDb().query.calendars.findFirst({ where: eq(schema.calendars.id, calendarId), columns: { userId: true } });
  return userZone(cal?.userId);
}

async function myAddresses(mailboxId: string) {
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  const aliases = await db.select({ a: schema.mailboxAliases.address }).from(schema.mailboxAliases).where(eq(schema.mailboxAliases.mailboxId, mailboxId));
  return [mb?.address ?? "", ...aliases.map((x) => x.a)].map((a) => a.toLowerCase()).filter(Boolean);
}

async function userEventsByUid(userId: string, uid: string) {
  const cals = await getDb().select({ id: schema.calendars.id }).from(schema.calendars).where(eq(schema.calendars.userId, userId));
  if (!cals.length) return [];
  return getDb().select().from(schema.events).where(and(eq(schema.events.uid, uid), inArray(schema.events.calendarId, cals.map((c) => c.id))));
}

export async function getInvitation(userId: string, mailboxId: string, messageId: string) {
  const { itip } = await messageItip(mailboxId, messageId);
  if (!itip) return null;
  const mine = await myAddresses(mailboxId);
  const existing = itip.event.recurrenceId ? (await userOverrides(userId, itip.event.uid, itip.event.recurrenceId))[0] : (await userEventsByUid(userId, itip.event.uid))[0];
  const meInInvite = itip.event.attendees.find((a) => mine.includes(a.email));
  const myStatus = existing?.organizer ? existing.attendees.find((a) => mine.includes(a.email.toLowerCase()))?.status ?? null
    : meInInvite ? PARTSTAT_TO_STATUS[meInInvite.partstat] : null;
  const isOrganizer = Boolean(itip.event.organizer && mine.includes(itip.event.organizer.email));
  return {
    method: itip.method, uid: itip.event.uid, title: itip.event.title, description: itip.event.description, location: itip.event.location,
    startsAt: itip.event.startsAt.toISOString(), endsAt: itip.event.endsAt.toISOString(), allDay: itip.event.allDay, rrule: itip.event.rrule,
    organizer: itip.event.organizer, attendees: itip.event.attendees, myStatus, inCalendar: Boolean(existing && existing.organizer), isOrganizer,
    outdated: Boolean(existing && existing.sequence > itip.event.sequence),
  };
}

export async function rsvp(userId: string, mailboxId: string, messageId: string, status: "accepted" | "tentative" | "declined") {
  // The invitation must be in a mailbox this person can send from (callers check too; this keeps it safe for any new caller).
  await requireMailbox(userId, mailboxId, "send");
  const { itip } = await messageItip(mailboxId, messageId);
  if (!itip || itip.method !== "REQUEST") throw new AppError("invalid_input", "This message is not an open invitation");
  const ev = itip.event;
  if (!ev.organizer) throw new AppError("invalid_input", "The invitation has no organizer");
  const mine = await myAddresses(mailboxId);
  if (mine.includes(ev.organizer.email)) throw new AppError("invalid_input", "You are the organizer of this event");
  const myEmail = ev.attendees.find((a) => mine.includes(a.email))?.email ?? mine[0]!;
  const attendees: Attendee[] = ev.attendees.map((a) => ({ email: a.email, name: a.name, status: a.email === myEmail ? status : PARTSTAT_TO_STATUS[a.partstat] }));
  if (!attendees.some((a) => a.email === myEmail)) attendees.push({ email: myEmail, status });

  const db = getDb();
  const existing = (await userEventsByUid(userId, ev.uid)).find((e) => e.organizer);
  if (ev.recurrenceId) {
    // An invitation to one changed date of a repeating event: only that date is answered; the series stays.
    const series = existing?.rrule ? existing : null;
    const own = (await userOverrides(userId, ev.uid, ev.recurrenceId)).filter((e) => e.organizer);
    if (status === "declined") {
      for (const o of own) await db.delete(schema.events).where(eq(schema.events.id, o.id));
      if (series && !series.exdates.includes(ev.recurrenceId.toISOString())) {
        await db.update(schema.events).set({ exdates: [...series.exdates, ev.recurrenceId.toISOString()], updatedAt: new Date() }).where(eq(schema.events.id, series.id));
      }
    } else {
      await saveOverride(series?.calendarId ?? own[0]?.calendarId ?? await defaultCalendarId(userId), series?.id ?? null, ev, attendees, true);
    }
  } else if (status === "declined") {
    if (existing) await db.delete(schema.events).where(eq(schema.events.id, existing.id));
    for (const o of (await userOverrides(userId, ev.uid)).filter((e) => e.organizer)) await db.delete(schema.events).where(eq(schema.events.id, o.id));
  } else {
    const rrule = acceptedRRule(ev.rrule);
    // All-day dates carry no zone: they're this person's days (busy times and reminders follow their local midnight).
    const timezone = ev.timeZone ?? (ev.allDay ? await userZone(userId) : existing?.timezone) ?? "UTC";
    // The organizer's cancelled dates, and those this person declined on their own (moved along if the series moved).
    const dates = copyExdates(existing, { ...allDayDates(ev), rrule, allDay: ev.allDay, timezone: ev.timeZone ?? existing?.timezone ?? timezone }, ev.exdates);
    const fields = {
      title: ev.title, description: ev.description, location: ev.location, ...allDayDates(ev), allDay: ev.allDay, rrule,
      exdates: dates.exdates, organizerExdates: dates.organizerExdates,
      timezone, attendees, organizer: ev.organizer.email, sequence: ev.sequence, updatedAt: new Date(),
    };
    const calendarId = existing?.calendarId ?? await defaultCalendarId(userId);
    const row = await db.transaction(async (tx) => {
      const [r] = existing
        ? await tx.update(schema.events).set(fields).where(eq(schema.events.id, existing.id)).returning()
        : await tx.insert(schema.events).values({ ...fields, uid: ev.uid, calendarId, reminderMinutes: 15 }).returning();
      // The person's changed dates of the series follow it when it moved, as on the organizer's side.
      if (existing) await renameOverrides(tx, existing.calendarId, ev.uid, dates.moved);
      return r;
    });
    await scheduleReminder(row!);
    // Changed dates sent along with the series (RECURRENCE-ID) are kept as their own events.
    if (row!.rrule) {
      for (const ov of itip.events.filter((x) => x.recurrenceId && x.organizer)) {
        await saveOverride(row!.calendarId, row!.id, ov, ov.attendees.map((a) => ({ email: a.email, name: a.name, status: a.email === myEmail ? status : PARTSTAT_TO_STATUS[a.partstat] })), true);
      }
    }
  }
  const me = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  const reply = buildItip("REPLY", { ...ev, attendees: [{ email: myEmail, name: me?.displayName, partstat: STATUS_TO_PARTSTAT[status] }] });
  const verb = { accepted: "Accepted", tentative: "Tentatively accepted", declined: "Declined" }[status];
  const raw = await composeMime({
    from: { name: me?.displayName ?? myEmail, address: myEmail }, to: ev.organizer.email, subject: `${verb}: ${ev.title}`,
    text: `${me?.displayName ?? myEmail} has ${verb.toLowerCase()} this invitation.`, icalEvent: { method: "REPLY", filename: "reply.ics", content: reply },
    headers: { "Auto-Submitted": "auto-replied" },
  });
  await sendSystemMessage(mailboxId, raw, myEmail, [ev.organizer.email], { subject: `${verb}: ${ev.title}`, snippet: "Invitation reply" });
  await db.update(schema.messages).set({ isAnswered: true }).where(eq(schema.messages.id, messageId));
  return { status };
}

/**
 * Answers an invitation from the event in the person's calendar (CalDAV: a phone changed their response),
 * rather than from the invitation email: their response is saved and a REPLY goes to the organizer.
 * Declining removes it from their calendar, as on the web.
 */
export async function respondFromEvent(userId: string, eventId: string, status: "accepted" | "tentative" | "declined") {
  const db = getDb();
  // Only the person's own copy: the id may come from a device (Exchange ActiveSync MeetingResponse), so an
  // event in someone else's calendar is "not found" rather than answered (or, declining, deleted).
  const [own] = await db.select({ e: schema.events }).from(schema.events)
    .innerJoin(schema.calendars, eq(schema.calendars.id, schema.events.calendarId))
    .where(and(eq(schema.events.id, eventId), eq(schema.calendars.userId, userId))).limit(1);
  if (!own) throw notFound("Event");
  const e = own.e;
  if (!e.organizer) throw new AppError("invalid_input", "This event isn't an invitation");
  const me = await primaryMailbox(userId);
  if (!me) throw new AppError("invalid_input", "No mailbox to answer from");
  const mine = await myAddresses(me.id);
  if (mine.includes(e.organizer.toLowerCase())) throw new AppError("invalid_input", "You are the organizer of this event");
  const myEmail = e.attendees.find((a) => mine.includes(a.email.toLowerCase()))?.email ?? me.address;
  const attendees = e.attendees.some((a) => a.email === myEmail) ? e.attendees.map((a) => (a.email === myEmail ? { ...a, status } : a)) : [...e.attendees, { email: myEmail, status }];
  if (status === "declined") await db.delete(schema.events).where(eq(schema.events.id, e.id));
  else await db.update(schema.events).set({ attendees, updatedAt: new Date() }).where(eq(schema.events.id, e.id));
  const reply = buildItip("REPLY", { ...toItip(e, { email: e.organizer }), attendees: [{ email: myEmail, name: me.displayName, partstat: STATUS_TO_PARTSTAT[status] }] });
  const verb = { accepted: "Accepted", tentative: "Tentatively accepted", declined: "Declined" }[status];
  const raw = await composeMime({
    from: { name: me.displayName, address: myEmail }, to: e.organizer, subject: `${verb}: ${e.title}`,
    text: `${me.displayName} has ${verb.toLowerCase()} this invitation.`, icalEvent: { method: "REPLY", filename: "reply.ics", content: reply },
    headers: { "Auto-Submitted": "auto-replied" },
  });
  await sendSystemMessage(me.id, raw, myEmail, [e.organizer], { subject: `${verb}: ${e.title}`, snippet: "Invitation reply" });
  return { status };
}

/** Guest: suggest another time for an invitation (iTIP COUNTER to the organizer). */
export async function proposeTime(userId: string, mailboxId: string, messageId: string, input: { startsAt: Date; endsAt: Date; comment?: string }) {
  if (input.endsAt <= input.startsAt) throw new AppError("invalid_input", "The end must be after the start");
  const { itip } = await messageItip(mailboxId, messageId);
  if (!itip || itip.method !== "REQUEST" || !itip.event.organizer) throw new AppError("invalid_input", "This message is not an open invitation");
  const ev = itip.event;
  const mine = await myAddresses(mailboxId);
  if (mine.includes(ev.organizer!.email)) throw new AppError("invalid_input", "You are the organizer of this event");
  const myEmail = ev.attendees.find((a) => mine.includes(a.email))?.email ?? mine[0]!;
  const me = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  const comment = input.comment?.trim().slice(0, 1000) || undefined;
  const ics = buildItip("COUNTER", { ...ev, startsAt: input.startsAt, endsAt: input.endsAt, rrule: null, comment, attendees: [{ email: myEmail, name: me?.displayName, partstat: "TENTATIVE" }] });
  // In the organizer's time (theirs when they're on this server, else the zone the invitation was written in), named.
  const when = fmtWhen(input.startsAt, input.endsAt, ev.allDay, await addressZone(ev.organizer!.email, ev.timeZone));
  const raw = await composeMime({
    from: { name: me?.displayName ?? myEmail, address: myEmail }, to: ev.organizer!.email, subject: `New time proposed: ${ev.title}`,
    text: [`${me?.displayName ?? myEmail} proposes a new time for "${ev.title}": ${when}.`, comment ? `\n${comment}` : ""].filter(Boolean).join("\n"),
    icalEvent: { method: "COUNTER", filename: "counter.ics", content: ics },
  });
  await sendSystemMessage(mailboxId, raw, myEmail, [ev.organizer!.email], { subject: `New time proposed: ${ev.title}`, snippet: "Proposed new time" });
  return { ok: true };
}

/** Organizer: take a guest's proposed time — the event moves and everyone gets the update. */
export async function acceptProposal(userId: string, eventId: string, email: string) {
  const { event, level } = await ownEvent(userId, eventId);
  if (level !== "owner" || event.organizer) throw new AppError("forbidden", "Only the organizer can change this event");
  const p = event.proposals.find((x) => x.email.toLowerCase() === email.toLowerCase());
  if (!p) throw notFound("Proposal");
  const startsAt = new Date(p.startsAt), endsAt = new Date(p.endsAt);
  await updateEvent(userId, eventId, {
    calendarId: event.calendarId, title: event.title, description: event.description, location: event.location, startsAt, endsAt, allDay: event.allDay,
    timezone: event.timezone, rrule: event.rrule, reminderMinutes: event.reminderMinutes, attendees: event.attendees,
  });
  await getDb().update(schema.events).set({ proposals: [] }).where(eq(schema.events.id, eventId));
  return { ok: true };
}

/** Organizer: say no to a proposal (iTIP DECLINECOUNTER to that guest). */
export async function declineProposal(userId: string, eventId: string, email: string) {
  const { event, level } = await ownEvent(userId, eventId);
  if (level !== "owner" || event.organizer) throw new AppError("forbidden", "Only the organizer can change this event");
  const p = event.proposals.find((x) => x.email.toLowerCase() === email.toLowerCase());
  if (!p) throw notFound("Proposal");
  await getDb().update(schema.events).set({ proposals: event.proposals.filter((x) => x !== p) }).where(eq(schema.events.id, eventId));
  await enqueue("calendar.invite", { eventId, method: "DECLINECOUNTER", to: [p.email] });
  return { ok: true };
}

async function defaultCalendarId(userId: string) {
  const db = getDb();
  const cal = await db.query.calendars.findFirst({ where: and(eq(schema.calendars.userId, userId), eq(schema.calendars.isDefault, true)) });
  if (cal) return cal.id;
  const [row] = await db.insert(schema.calendars).values({ userId, name: "My Calendar", isDefault: true }).returning();
  return row!.id;
}

/** Applies incoming REPLY / CANCEL / updated REQUEST messages (enqueued by ingest for mail with calendar parts). */
export const itipJob: JobHandler = async (p) => {
  const db = getDb();
  const mailboxId = String(p.mailboxId);
  const { msg, itip } = await messageItip(mailboxId, String(p.messageId));
  if (!itip || !msg.fromAddress) return;
  const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
  if (!owner) return;
  const sender = msg.fromAddress.toLowerCase();
  const events = await userEventsByUid(owner.userId, itip.event.uid);

  if (itip.method === "COUNTER") {
    // Organizer side: a guest proposes a new time (only a guest of the event, from their own address).
    const guest = itip.event.attendees.find((a) => a.email === sender);
    for (const e of events.filter((x) => !x.organizer && x.attendees.some((a) => a.email.toLowerCase() === sender))) {
      const proposal = { email: sender, name: guest?.name, startsAt: itip.event.startsAt.toISOString(), endsAt: itip.event.endsAt.toISOString(), comment: itip.event.comment, receivedAt: new Date().toISOString() };
      await db.update(schema.events).set({ proposals: [...e.proposals.filter((x) => x.email.toLowerCase() !== sender), proposal] }).where(eq(schema.events.id, e.id));
      const title = `${guest?.name ?? sender} proposed a new time for "${e.title}"`;
      await db.insert(schema.notifications).values({ userId: owner.userId, kind: "calendar.counter", title, link: `calendar:${e.id}` });
      await publish({ type: "notification", userId: owner.userId, title });
    }
    return;
  }
  if (itip.method === "DECLINECOUNTER") {
    const copy = events.find((x) => x.organizer?.toLowerCase() === sender);
    if (copy) {
      const title = `The organizer kept the time for "${copy.title}"`;
      await db.insert(schema.notifications).values({ userId: owner.userId, kind: "calendar.counter", title, link: `calendar:${copy.id}` });
      await publish({ type: "notification", userId: owner.userId, title });
    }
    return;
  }
  if (itip.method === "REPLY") {
    // Organizer side: only the attendee themself may change their status.
    const answer = itip.event.attendees.find((a) => a.email === sender);
    if (!answer) return;
    for (const e of events.filter((x) => !x.organizer)) {
      const attendees = e.attendees.map((a) => (a.email.toLowerCase() === sender ? { ...a, status: PARTSTAT_TO_STATUS[answer.partstat] } : a));
      if (!attendees.some((a) => a.email.toLowerCase() === sender)) continue;
      await db.update(schema.events).set({ attendees }).where(eq(schema.events.id, e.id));
      const verb = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentatively accepted", "NEEDS-ACTION": "has not responded to" }[answer.partstat];
      await db.insert(schema.notifications).values({ userId: owner.userId, kind: "calendar.reply", title: `${answer.name ?? sender} ${verb} "${e.title}"`, link: `calendar:${e.id}` });
      await publish({ type: "notification", userId: owner.userId, title: `${answer.name ?? sender} ${verb} "${e.title}"` });
    }
    return;
  }
  // Attendee side: only the organizer may cancel or update their event.
  const copies = events.filter((e) => e.organizer?.toLowerCase() === sender && itip.event.organizer?.email === sender);
  // Changed dates of a repeating event the person keeps as their own events, from this organizer only.
  let overrides = (await userOverrides(owner.userId, itip.event.uid)).filter((e) => e.organizer?.toLowerCase() === sender);
  if (itip.method === "CANCEL") {
    // A CANCEL may name single dates (RECURRENCE-ID) or, without one, the whole event.
    const whole = itip.events.some((x) => !x.recurrenceId);
    const rids = itip.events.flatMap((x) => (x.recurrenceId ? [x.recurrenceId] : []));
    const seq = Math.max(...itip.events.map((x) => x.sequence));
    let hit = false;
    for (const e of copies) {
      hit = true;
      // Single dates of a repeating event: hide those occurrences; otherwise the whole event goes.
      // Those are the organizer's cancelled dates (organizerExdates): a later update without them shows them again.
      if (!whole && rids.length && e.rrule) {
        const gone = rids.map((r) => r.toISOString());
        await db.update(schema.events).set({ exdates: mergeExdates(e.exdates, gone), organizerExdates: mergeExdates(e.organizerExdates, gone), sequence: Math.max(e.sequence, seq), updatedAt: new Date() }).where(eq(schema.events.id, e.id));
      }
      else await db.delete(schema.events).where(eq(schema.events.id, e.id));
    }
    const ridKeys = new Set(rids.map((r) => overrideUid(itip.event.uid, r)));
    for (const o of overrides.filter((x) => whole || ridKeys.has(x.uid))) { hit = true; await db.delete(schema.events).where(eq(schema.events.id, o.id)); }
    const rid = whole ? null : rids[0];
    if (hit) await publish({ type: "notification", userId: owner.userId, title: rid ? `Cancelled: ${itip.event.title} on ${await formatForUser(owner.userId, rid, "date")}` : `Cancelled: ${itip.event.title}` });
    return;
  }
  if (itip.method === "REQUEST") {
    const mine = await myAddresses(mailboxId);
    const withMyStatus = (ev: ItipEvent, prev: Attendee[] | undefined) => {
      const myStatus = prev?.find((a) => mine.includes(a.email.toLowerCase()))?.status ?? "needs_action";
      return ev.attendees.map((a) => ({ email: a.email, name: a.name, status: mine.includes(a.email) ? myStatus : PARTSTAT_TO_STATUS[a.partstat] }));
    };
    // The series itself (no RECURRENCE-ID): replace the person's copy.
    const master = itip.event.recurrenceId ? null : itip.event;
    if (master) {
      for (const e of copies.filter((x) => master.sequence > x.sequence)) {
        const rrule = acceptedRRule(master.rrule), timezone = master.timeZone ?? e.timezone;
        // The organizer's cancelled dates as sent now, and the person's own (moved along if the series moved).
        const dates = copyExdates(e, { ...allDayDates(master), rrule, allDay: master.allDay, timezone }, master.exdates);
        const row = await db.transaction(async (tx) => {
          const [r] = await tx.update(schema.events).set({
            title: master.title, description: master.description, location: master.location, ...allDayDates(master),
            allDay: master.allDay, rrule, timezone, sequence: master.sequence, updatedAt: new Date(),
            exdates: dates.exdates, organizerExdates: dates.organizerExdates,
            attendees: withMyStatus(master, e.attendees),
          }).where(eq(schema.events.id, e.id)).returning();
          // The person's changed dates (uid#date) follow the moved series, as updateEvent does for the organizer.
          await renameOverrides(tx, e.calendarId, e.uid, dates.moved);
          return r;
        });
        await scheduleReminder(row!);
      }
      // Changed dates may have just been renamed: read them again for the dates sent along below.
      if (copies.length) overrides = (await userOverrides(owner.userId, itip.event.uid)).filter((e) => e.organizer?.toLowerCase() === sender);
    }
    // One changed date (RECURRENCE-ID, no RRULE): never replaces the series; that date becomes its own event.
    for (const ov of itip.events.filter((x) => x.recurrenceId && x.organizer?.email === sender)) {
      const own = overrides.filter((o) => o.uid === overrideUid(ov.uid, ov.recurrenceId!));
      const series = copies.filter((e) => e.rrule);
      if (series.length) {
        for (const e of series) await saveOverride(e.calendarId, e.id, ov, withMyStatus(ov, own.find((o) => o.calendarId === e.calendarId)?.attendees ?? e.attendees));
      } else {
        // Only that date is in their calendar (they answered just it): update it.
        for (const o of own) await saveOverride(o.calendarId, null, ov, withMyStatus(ov, o.attendees));
      }
    }
  }
};

// ================================================================ out of office
/**
 * The out-of-office event happening now in one of the user's own calendars (invitation copies included,
 * calendars shared with them excluded), as the occurrence's start and end; null when there is none.
 * Repeating events count by occurrence.
 */
export async function outOfOfficeNow(userId: string, now = new Date()): Promise<{ startsAt: Date; endsAt: Date; title: string } | null> {
  const rows = await getDb().select({ e: schema.events }).from(schema.events)
    .innerJoin(schema.calendars, eq(schema.calendars.id, schema.events.calendarId))
    .where(and(eq(schema.calendars.userId, userId), eq(schema.events.showAs, "out_of_office"), sql`(${schema.events.rrule} is not null or (${schema.events.startsAt} <= ${now} and ${schema.events.endsAt} > ${now}))`));
  let best: { startsAt: Date; endsAt: Date; title: string } | null = null;
  for (const { e } of rows) {
    const dur = e.endsAt.getTime() - e.startsAt.getTime();
    let start: Date | null = null;
    if (!e.rrule) start = e.startsAt;
    else {
      try {
        const occ = expand(e.startsAt, parseRRule(e.rrule), new Date(now.getTime() - dur), new Date(now.getTime() + 1), dur, e.exdates, 50, occurrenceZone(e));
        start = occ.filter((o) => o.getTime() <= now.getTime() && o.getTime() + dur > now.getTime()).at(-1) ?? null;
      } catch { start = null; }
    }
    if (!start || start.getTime() > now.getTime() || start.getTime() + dur <= now.getTime()) continue;
    const end = new Date(start.getTime() + dur);
    // When several overlap, the one that ends last decides (the person is away until then).
    if (!best || end > best.endsAt) best = { startsAt: start, endsAt: end, title: e.title };
  }
  return best;
}
