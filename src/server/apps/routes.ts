/**
 * Productivity apps API: Calendar, ToDo, Notes, Contacts, Bookmarks.
 * Every row is owned by a user; every query is scoped by the session user's id.
 */
import * as bookingPages from "./booking-pages";
import { bookingsFor, resourceAvailability } from "./resources";
import { isValidTimeZone } from "../../lib/time";
import { NextResponse } from "next/server";
import { and, asc, desc, eq, gte, ilike, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { registerCalendarExtrasRoutes } from "./calendar-extras-routes";
import type { Attendee } from "../db/schema";
import { AppError, notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { sniffImage } from "../admin/branding";
import { requireMailbox } from "../auth/authz";
import { sanitizeEmailHtml, htmlToText } from "../mail/sanitize";
import { expand, occurrenceZone, overrideUid, parseRRule, safeRRule } from "./recurrence";
import { getPreferences, regionFor } from "../settings/preferences";
import { countIcsEvents, parseCsv, parseIcs, parseVcf, toCsv, toIcs, toVcf, type CardContact, type IcsEvent, parseLdif } from "./formats";
import type { RouteRegistrar } from "../api/router";
import { readFormLimited } from "../api/http";
import { scheduleTaskReminder, scheduleNoteReminder } from "./task-service";
import { createEvent, deleteEvent, getInvitation, rsvp, updateEvent, detachOccurrence, proposeTime, acceptProposal, declineProposal, calendarCancellations } from "./calendar-service";
import { messageToNote, messageToTask } from "./mail-to-app";
import { parseBookmarkHtml, segment, toBookmarkHtml } from "./bookmark-html";
import { bookmarkInput, registerBookmarkSharingRoutes, renameShares } from "./bookmark-sharing";
import { createFeed, feedResponse, removeFeed } from "./calendar-feed";
import { calendarSharesOf, freeBusy, setSharedVisible, shareCalendar, sharedWithMe, unshareCalendar } from "./calendar-sharing";
import { noteFor, noteShares, notesSharedWith, shareNote, unshareNote } from "./note-sharing";
import { MAX_APP_FILE_BYTES, addFile, deleteFile, deleteFilesOf, downloadFile, listFiles, type FileOwner } from "./app-files";
import { TASK_REPEATS, assigneeFor, notifyAssignee, spawnNext, taskFor, visibleTasks } from "./task-sharing";

const uuid = z.string().uuid();
const MAX_IMPORT = 5 * 1024 * 1024;
/** Rows per INSERT when importing (Postgres allows at most 65,535 parameters in one statement). */
const IMPORT_BATCH = 500;

/**
 * Imported events as rows: a changed occurrence (RECURRENCE-ID) leaves its series (an EXDATE on the series
 * in the same file) and is kept as its own event, instead of colliding with the series' UID.
 */
function importRows(events: IcsEvent[]): IcsEvent[] {
  const masters = new Map(events.filter((e) => !e.recurrenceId).map((e) => [e.uid, e]));
  return events.map((e) => {
    if (!e.recurrenceId) return e;
    const master = masters.get(e.uid);
    if (master?.rrule) master.exdates = [...new Set([...(master.exdates ?? []), e.recurrenceId.toISOString()])];
    return { ...e, uid: overrideUid(e.uid, e.recurrenceId), rrule: null };
  });
}
/** Page sizes of the address book, notes and bookmarks lists (the apps read page after page, see client/apps/paging.ts). */
const CONTACTS_PAGE = 2000, NOTES_PAGE = 500, BOOKMARKS_PAGE = 2000;
const pageOffset = (query: URLSearchParams) => Math.min(1_000_000, Math.max(0, Math.floor(Number(query.get("offset")) || 0)));
const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
const download = (body: string, type: string, name: string) =>
  new NextResponse(body, { headers: { "Content-Type": `${type}; charset=utf-8`, "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "private, no-store" } });

// ================================================================ calendar
const COLORS = ["#2563eb", "#16a34a", "#d92d20", "#9334e6", "#e8710a", "#0891b2"];

export async function ensureDefaultCalendar(userId: string) {
  const db = getDb();
  const existing = await db.select().from(schema.calendars).where(eq(schema.calendars.userId, userId)).orderBy(asc(schema.calendars.createdAt));
  if (existing.length) return existing;
  await db.insert(schema.calendars).values({ userId, name: "My Calendar", color: COLORS[0]!, isDefault: true });
  return db.select().from(schema.calendars).where(eq(schema.calendars.userId, userId));
}

async function ownCalendar(userId: string, id: string) {
  const c = await getDb().query.calendars.findFirst({ where: and(eq(schema.calendars.id, id), eq(schema.calendars.userId, userId)) });
  if (!c) throw notFound("Calendar");
  return c;
}

const rruleSchema = z.string().max(500).nullable().refine((v) => { if (!v) return true; try { parseRRule(v); return true; } catch { return false; } }, "Invalid recurrence rule");
const eventSchema = z.object({
  calendarId: uuid,
  title: z.string().trim().min(1, "Title is required").max(500),
  description: z.string().max(20000).default(""),
  location: z.string().max(500).default(""),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  allDay: z.boolean().default(false),
  timezone: z.string().max(64).refine(isValidTimeZone, "Unknown time zone").default("UTC"),
  rrule: rruleSchema.default(null),
  reminderMinutes: z.number().int().min(0).max(40320).nullable().default(null),
  showAs: z.enum(["busy", "free", "out_of_office"]).default("busy"),
  attendees: z.array(z.object({ email: z.string().email(), name: z.string().max(200).optional(), status: z.enum(["needs_action", "accepted", "declined", "tentative"]).default("needs_action") })).max(200).default([]),
  resourceIds: z.array(uuid).max(20).optional(),
  /** Files on the event (event-attachments.ts): uploads or files it already has. */
  attachmentIds: z.array(uuid).max(20).optional(),
}).refine((e) => e.endsAt >= e.startsAt, { message: "End must be after start", path: ["endsAt"] });

/**
 * What a calendar shared "free/busy only" shows of an event: when, and nothing else. Built field by field, so
 * nothing new on the event row (the device's text, guests' proposals, the UID…) can leak through.
 */
export function freeBusyView(e: typeof schema.events.$inferSelect) {
  return {
    id: e.id, calendarId: e.calendarId, uid: e.id, title: "Busy", description: "", location: "", allDay: e.allDay, timezone: e.timezone,
    rrule: null, exdates: [] as string[], reminderMinutes: null, showAs: e.showAs, attendees: [] as Attendee[], organizer: null, sequence: 0,
    proposals: [] as never[], resourceIds: [] as string[],
  };
}

/**
 * "Every n weeks on <days>" depends on the day weeks start (WKST, Monday by default in RFC 5545): with several days,
 * and also with one day when the series starts on another weekday. A rule from the web calendar names none, so it
 * keeps the week the person sees: their Settings choice, else Sunday (how the web calendar has always repeated them).
 */
async function withWeekStart<T extends { rrule: string | null }>(userId: string, input: T): Promise<T> {
  const r = input.rrule && !/(^|;)WKST=/i.test(input.rrule) ? safeRRule(input.rrule) : null;
  if (!r || r.freq !== "WEEKLY" || r.interval < 2 || !r.byDay?.length) return input;
  const ws = (await getPreferences(userId)).region.weekStart;
  return { ...input, rrule: `${input.rrule};WKST=${ws === "1" ? "MO" : ws === "6" ? "SA" : "SU"}` };
}

/** q: only events whose title, description or location contains it (never matched on free/busy-only calendars, whose text is hidden). */
export async function listOccurrences(userId: string, from: Date, to: Date, q?: string) {
  const db = getDb();
  const own = await ensureDefaultCalendar(userId);
  const shared = await sharedWithMe(userId);
  // Shared calendars: free/busy ones show "Busy" blocks only.
  const level = new Map<string, string>([...own.map((c) => [c.id, "owner"] as [string, string]), ...shared.map((s) => [s.calendar.id, s.permission] as [string, string])]);
  const cals = [...own.filter((c) => c.visible), ...shared.filter((s) => s.visible).map((s) => s.calendar)];
  const ids = q ? cals.filter((c) => level.get(c.id) !== "free_busy").map((c) => c.id) : cals.map((c) => c.id);
  if (!ids.length) return [];
  const rows = await db.select().from(schema.events).where(and(inArray(schema.events.calendarId, ids),
    or(sql`${schema.events.rrule} is not null`, and(lt(schema.events.startsAt, to), gte(schema.events.endsAt, from))),
    q ? or(ilike(schema.events.title, like(q)), ilike(schema.events.description, like(q)), ilike(schema.events.location, like(q))) : undefined));
  type Occurrence = { startsAt: string; endsAt: string; occurrence: string; color: string; seriesStartsAt: string; seriesEndsAt: string; access: string; resourceIds: string[] };
  const out: Array<(Omit<typeof rows[number], "startsAt" | "endsAt" | "davRaw"> | ReturnType<typeof freeBusyView>) & Occurrence> = [];
  const color = new Map(cals.map((c) => [c.id, c.color]));
  const booked = await bookingsFor(rows.map((r) => r.id));
  for (const e of rows) {
    // A device's own iCalendar text (up to 1 MB) is for CalDAV only: copied into every occurrence it could make the
    // answer hundreds of megabytes.
    const { davRaw: _raw, ...shown } = e;
    void _raw;
    const dur = e.endsAt.getTime() - e.startsAt.getTime();
    // A stored rule we can't read (say from an invitation): the event once, rather than failing the whole calendar.
    const rule = safeRRule(e.rrule);
    const starts = rule ? expand(e.startsAt, rule, from, to, dur, e.exdates, 500, occurrenceZone(e)) : [e.startsAt];
    const lvl = level.get(e.calendarId) ?? "owner";
    for (const s of starts) {
      const when = { startsAt: s.toISOString(), endsAt: new Date(s.getTime() + dur).toISOString(), occurrence: s.toISOString(), color: color.get(e.calendarId) ?? COLORS[0]!, seriesStartsAt: e.startsAt.toISOString(), seriesEndsAt: e.endsAt.toISOString(), access: lvl };
      out.push(lvl === "free_busy" ? { ...freeBusyView(e), ...when } : { ...shown, resourceIds: booked.get(e.id) ?? [], ...when });
    }
  }
  return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

// ================================================================ contacts helpers
const contactSchema = z.object({
  firstName: z.string().max(100).default(""),
  lastName: z.string().max(100).default(""),
  displayName: z.string().max(200).default(""),
  emails: z.array(z.string().trim().toLowerCase().email()).max(20).default([]),
  phones: z.array(z.string().trim().max(40)).max(20).default([]),
  company: z.string().max(200).nullable().default(null),
  jobTitle: z.string().max(200).nullable().default(null),
  address: z.string().max(1000).nullable().default(null),
  birthday: z.string().max(20).nullable().default(null),
  notes: z.string().max(10000).nullable().default(null),
  groups: z.array(z.string().trim().min(1).max(60)).max(50).default([]),
  favorite: z.boolean().default(false),
}).transform((c) => ({ ...c, displayName: c.displayName.trim() || `${c.firstName} ${c.lastName}`.trim() || c.emails[0] || "" }))
  .refine((c) => c.displayName, "Enter a name or an email address");

async function myContacts(userId: string) {
  return getDb().select().from(schema.contacts).where(and(eq(schema.contacts.ownerUserId, userId), isNull(schema.contacts.deletedAt)));
}
async function orgOf(userId: string) {
  const m = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) });
  if (!m) throw new AppError("forbidden", "No organization");
  return m.orgId;
}
const toCard = (c: typeof schema.contacts.$inferSelect): CardContact => ({
  firstName: c.firstName, lastName: c.lastName, displayName: c.displayName, emails: c.emails, phones: c.phones, company: c.company,
  jobTitle: c.jobTitle, address: c.address, birthday: c.birthday, notes: c.notes, groups: c.groups,
});

/** Duplicate groups: same email address or same normalized display name. */
export function findDuplicates<T extends { id: string; displayName: string; emails: string[] }>(list: T[]): T[][] {
  const parent = new Map(list.map((c) => [c.id, c.id]));
  const find = (x: string): string => (parent.get(x) === x ? x : find(parent.get(x)!));
  const union = (a: string, b: string) => parent.set(find(a), find(b));
  const seen = new Map<string, string>();
  for (const c of list) {
    for (const key of [...c.emails.map((e) => `e:${e}`), `n:${c.displayName.trim().toLowerCase().replace(/\s+/g, " ")}`]) {
      const prev = seen.get(key);
      if (prev) union(prev, c.id); else seen.set(key, c.id);
    }
  }
  const groups = new Map<string, T[]>();
  for (const c of list) groups.set(find(c.id), [...(groups.get(find(c.id)) ?? []), c]);
  return [...groups.values()].filter((g) => g.length > 1);
}

// ================================================================ registration
export function registerAppRoutes(route: RouteRegistrar) {
  const db = () => getDb();

  // ---------------- calendar
  registerCalendarExtrasRoutes(route); // files on events, room approvals
  route("GET", "calendars", async ({ user }) => [
    // The feed token's hash never leaves the server; only whether a link exists and what it shows.
    ...(await ensureDefaultCalendar(user.userId)).map(({ feedTokenHash, ...c }) => ({ ...c, access: "owner", feed: feedTokenHash ? { detail: c.feedDetail ?? "full" } : null })),
    ...(await sharedWithMe(user.userId)).map(({ calendar: { feedTokenHash: _f, feedDetail: _d, ...calendar }, ...s }) => ({ ...calendar, visible: s.visible, isDefault: false, access: s.permission, owner: { name: s.ownerName, email: s.ownerEmail }, group: "group" in s })),
  ]);
  route("GET", "calendars/:id/shares", async ({ user, params }) => calendarSharesOf(user.userId, uuid.parse(params.id)));
  route("POST", "calendars/:id/shares", async ({ user, params, body }) => shareCalendar(user.userId, uuid.parse(params.id), body));
  route("DELETE", "calendars/:id/shares/:userId", async ({ user, params }) => unshareCalendar(user.userId, uuid.parse(params.id), params.userId === "me" ? user.userId : uuid.parse(params.userId)));
  route("PATCH", "calendars/:id/shared-visibility", async ({ user, params, body }) => setSharedVisible(user.userId, uuid.parse(params.id), z.object({ visible: z.boolean() }).parse(body).visible));
  route("GET", "calendar/freebusy", async ({ user, query }) => {
    const from = z.coerce.date().parse(query.get("from")), to = z.coerce.date().parse(query.get("to"));
    if (to <= from || to.getTime() - from.getTime() > 62 * 86400_000) throw new AppError("invalid_input", "Range must be between 1 minute and 62 days");
    const emails = (query.get("emails") ?? "").split(",").map((e) => e.trim().toLowerCase()).filter((e) => z.string().email().safeParse(e).success);
    return freeBusy(user.userId, emails, from, to);
  });
  route("POST", "calendars", async ({ user, body }) => {
    const v = z.object({ name: z.string().trim().min(1).max(100), color: z.string().regex(/^#[0-9a-f]{6}$/i) }).parse(body);
    const [row] = await db().insert(schema.calendars).values({ userId: user.userId, ...v }).returning();
    return row;
  });
  route("PATCH", "calendars/:id", async ({ user, params, body }) => {
    await ownCalendar(user.userId, uuid.parse(params.id));
    const v = z.object({ name: z.string().trim().min(1).max(100).optional(), color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(), visible: z.boolean().optional() }).parse(body);
    await db().update(schema.calendars).set(v).where(eq(schema.calendars.id, params.id!));
    return { ok: true };
  });
  route("DELETE", "calendars/:id", async ({ user, params }) => {
    const c = await ownCalendar(user.userId, uuid.parse(params.id));
    if (c.isDefault) throw new AppError("invalid_input", "The default calendar cannot be deleted");
    // Guests of events organized in it hear they're cancelled, as when an event is deleted on its own.
    // Worked out while its events are there, sent only once the delete succeeded.
    const sendCancellations = await calendarCancellations(user.userId, c.id);
    await db().delete(schema.calendars).where(eq(schema.calendars.id, c.id));
    await sendCancellations();
    return { ok: true };
  });
  route("GET", "calendar/events", async ({ user, query }) => {
    const from = z.coerce.date().parse(query.get("from")), to = z.coerce.date().parse(query.get("to"));
    if (to.getTime() - from.getTime() > 400 * 86400_000 || to <= from) throw new AppError("invalid_input", "Range must be between 1 and 400 days");
    const q = query.get("q")?.trim().slice(0, 200) || undefined;
    return listOccurrences(user.userId, from, to, q);
  });
  route("POST", "calendar/events", async ({ user, body }) => createEvent(user.userId, await withWeekStart(user.userId, eventSchema.parse(body))));
  // Booking pages (apps/booking-pages.ts): the person's public scheduling links.
  route("GET", "calendar/booking-pages", async ({ user }) => bookingPages.listPages(user.userId));
  route("POST", "calendar/booking-pages", async ({ user, body }) => bookingPages.savePage(user.userId, body));
  route("PATCH", "calendar/booking-pages/:id", async ({ user, params, body }) => bookingPages.savePage(user.userId, body, uuid.parse(params.id)));
  route("DELETE", "calendar/booking-pages/:id", async ({ user, params }) => { await bookingPages.deletePage(user.userId, uuid.parse(params.id)); return { ok: true }; });
  // Rooms and equipment for the event editor, with their busy times (no titles) around the chosen day.
  route("GET", "calendar/resources", async ({ user, query }) => {
    const m = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.userId), columns: { orgId: true } });
    if (!m) return [];
    const from = new Date(query.get("from") ?? Date.now()), to = new Date(query.get("to") ?? Date.now() + 86400_000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to.getTime() - from.getTime() > 32 * 86400_000) throw new AppError("invalid_input", "Choose a shorter period");
    const except = query.get("except");
    return resourceAvailability(m.orgId, from, to, except && uuid.safeParse(except).success ? except : undefined);
  });
  route("PUT", "calendar/events/:id", async ({ user, params, body, query }) => {
    // ?occurrence=<start>: change only that date of a repeating event.
    const occurrence = query.get("occurrence");
    if (occurrence && !Number.isNaN(Date.parse(occurrence))) { await detachOccurrence(user.userId, uuid.parse(params.id), occurrence, eventSchema.parse(body)); return { ok: true }; }
    await updateEvent(user.userId, uuid.parse(params.id), await withWeekStart(user.userId, eventSchema.parse(body))); return { ok: true };
  });
  route("DELETE", "calendar/events/:id", async ({ user, params, query }) => {
    const occurrence = query.get("occurrence");
    if (occurrence && Number.isNaN(Date.parse(occurrence))) throw new AppError("invalid_input", "Invalid date");
    await deleteEvent(user.userId, uuid.parse(params.id), occurrence); return { ok: true };
  });

  // ---------------- invitations (iTIP) and notifications
  route("GET", "mailboxes/:mb/messages/:id/invitation", async ({ user, params }) => {
    const mb = await requireMailbox(user.userId, params.mb!, "read");
    return getInvitation(user.userId, mb.mailboxId, uuid.parse(params.id));
  });
  route("POST", "mailboxes/:mb/messages/:id/rsvp", async ({ user, params, body }) => {
    const mb = await requireMailbox(user.userId, params.mb!, "send");
    const { status } = z.object({ status: z.enum(["accepted", "tentative", "declined"]) }).parse(body);
    return rsvp(user.userId, mb.mailboxId, uuid.parse(params.id), status);
  });
  route("POST", "mailboxes/:mb/messages/:id/propose", async ({ user, params, body }) => {
    const mb = await requireMailbox(user.userId, params.mb!, "send");
    const v = z.object({ startsAt: z.coerce.date(), endsAt: z.coerce.date(), comment: z.string().max(1000).optional() }).parse(body);
    return proposeTime(user.userId, mb.mailboxId, uuid.parse(params.id), v);
  });
  route("POST", "calendar/events/:id/proposals/:decision", async ({ user, params, body }) => {
    const { email } = z.object({ email: z.string().email() }).parse(body);
    if (params.decision === "accept") return acceptProposal(user.userId, uuid.parse(params.id), email);
    if (params.decision === "decline") return declineProposal(user.userId, uuid.parse(params.id), email);
    throw notFound("Action");
  });
  // Notification centre: newest first, 30 at a time (?before=<iso> for older ones, ?unread=1 for unread only).
  route("GET", "notifications", async ({ user, query }) => {
    // A date that doesn't parse is a 400 (invalid_input), not a database error.
    const before = query.get("before") ? z.coerce.date().parse(query.get("before")) : undefined;
    const N = schema.notifications;
    return db().select().from(N).where(and(eq(N.userId, user.userId), before ? lt(N.createdAt, before) : undefined, query.get("unread") === "1" ? isNull(N.readAt) : undefined))
      .orderBy(desc(N.createdAt)).limit(30);
  });
  route("POST", "notifications/:id/read", async ({ user, params }) => {
    await db().update(schema.notifications).set({ readAt: new Date() }).where(and(eq(schema.notifications.id, uuid.parse(params.id)), eq(schema.notifications.userId, user.userId), isNull(schema.notifications.readAt)));
    return { ok: true };
  });
  route("DELETE", "notifications/:id", async ({ user, params }) => {
    await db().delete(schema.notifications).where(and(eq(schema.notifications.id, uuid.parse(params.id)), eq(schema.notifications.userId, user.userId)));
    return { ok: true };
  });
  route("DELETE", "notifications", async ({ user }) => {
    await db().delete(schema.notifications).where(eq(schema.notifications.userId, user.userId));
    return { ok: true };
  });
  route("POST", "notifications/read", async ({ user }) => {
    await db().update(schema.notifications).set({ readAt: new Date() }).where(and(eq(schema.notifications.userId, user.userId), isNull(schema.notifications.readAt)));
    return { ok: true };
  });
  route("POST", "calendars/:id/feed", async ({ user, params, body }) => createFeed(user.userId, uuid.parse(params.id), z.object({ detail: z.enum(["full", "busy"]).default("full") }).parse(body ?? {}).detail));
  route("DELETE", "calendars/:id/feed", async ({ user, params }) => removeFeed(user.userId, uuid.parse(params.id)));
  route("GET", "calendar-feed/:file", async ({ params }) => feedResponse(params.file ?? ""), { public: true, raw: true });
  route("GET", "calendars/:id/export", async ({ user, params }) => {
    const c = await ownCalendar(user.userId, uuid.parse(params.id));
    const rows = await db().select().from(schema.events).where(eq(schema.events.calendarId, c.id));
    return download(toIcs(rows, c.name), "text/calendar", `${c.name.replace(/[^\w.-]+/g, "_")}.ics`);
  });
  route("POST", "calendars/:id/import", async ({ user, params, body }) => {
    const c = await ownCalendar(user.userId, uuid.parse(params.id));
    const { text } = z.object({ text: z.string().max(MAX_IMPORT) }).parse(body);
    // Floating times (no zone in the file) are the importing person's local time.
    const region = (await regionFor(user.userId)).timeZone;
    const all = parseIcs(text, region);
    const parsed = all.filter((e) => { if (!e.rrule) return true; try { parseRRule(e.rrule); return true; } catch { return false; } });
    if (!parsed.length) throw new AppError("invalid_input", "No events found in this file");
    // All-day dates carry no zone: they're the importer's days (busy times and reminders follow their local midnight).
    const rows = importRows(parsed).map(({ recurrenceId: _r, timeZone, ...e }) => ({ ...e, exdates: e.exdates ?? [], timezone: timeZone ?? region, calendarId: c.id }));
    // In batches: one INSERT of thousands of rows would pass Postgres's 65,535-parameter limit.
    // Counted as saved: an event already in the calendar (same UID) or with a rule that can't be read is skipped.
    const imported = await db().transaction(async (tx) => {
      let n = 0;
      for (let i = 0; i < rows.length; i += IMPORT_BATCH) n += (await tx.insert(schema.events).values(rows.slice(i, i + IMPORT_BATCH)).onConflictDoNothing().returning({ id: schema.events.id })).length;
      return n;
    });
    return { imported, skipped: Math.max(0, countIcsEvents(text) - imported) };
  });

  // ---------------- ToDo
  // PATCH uses taskFields.partial() (no defaults) so unspecified fields are left untouched.
  const taskFields = z.object({
    title: z.string().trim().min(1, "Title is required").max(500),
    notes: z.string().max(20000),
    list: z.string().trim().min(1).max(60),
    priority: z.enum(["high", "medium", "low", "none"]),
    status: z.enum(["open", "in_progress", "completed"]),
    dueAt: z.coerce.date().nullable(),
    reminderAt: z.coerce.date().nullable(),
    reminderVia: z.enum(["both", "notification", "email"]),
    parentId: uuid.nullable(),
    repeat: z.enum(TASK_REPEATS).nullable(),
    /** Email of a colleague to assign it to; "" or null unassigns. */
    assignee: z.string().trim().toLowerCase().max(320).nullable(),
  });
  const taskSchema = taskFields.extend({
    notes: taskFields.shape.notes.default(""), list: taskFields.shape.list.default("Personal"), priority: taskFields.shape.priority.default("none"),
    status: taskFields.shape.status.default("open"), dueAt: taskFields.shape.dueAt.default(null), reminderAt: taskFields.shape.reminderAt.default(null), reminderVia: taskFields.shape.reminderVia.default("both"), parentId: taskFields.shape.parentId.default(null),
    repeat: taskFields.shape.repeat.default(null), assignee: taskFields.shape.assignee.default(null),
  });
  route("GET", "tasks", async ({ user, query }) => {
    const q = query.get("q")?.trim().slice(0, 200);
    const rows = await db().select().from(schema.tasks).where(and(visibleTasks(user.userId), q ? or(ilike(schema.tasks.title, like(q)), ilike(schema.tasks.notes, like(q)), ilike(schema.tasks.list, like(q))) : undefined))
      .orderBy(asc(schema.tasks.status), sql`${schema.tasks.dueAt} asc nulls last`, desc(schema.tasks.createdAt));
    const ids = [...new Set(rows.flatMap((r) => [r.userId, r.assigneeUserId]).filter((x): x is string => Boolean(x)))];
    const people = ids.length ? await db().select({ id: schema.users.id, name: schema.users.displayName, email: schema.users.email }).from(schema.users).where(inArray(schema.users.id, ids)) : [];
    const who = (id: string | null) => (id ? people.find((p) => p.id === id) ?? null : null);
    return rows.map((r) => ({ ...r, mine: r.userId === user.userId, owner: who(r.userId), assignee: who(r.assigneeUserId) }));
  });
  route("POST", "tasks", async ({ user, body }) => {
    const { assignee, ...v } = taskSchema.parse(body);
    if (v.parentId) {
      const parent = await db().query.tasks.findFirst({ where: and(eq(schema.tasks.id, v.parentId), eq(schema.tasks.userId, user.userId)) });
      if (!parent) throw notFound("Parent task");
      v.list = parent.list;
    }
    const assigneeUserId = v.parentId ? null : await assigneeFor(user.userId, assignee);
    const [row] = await db().insert(schema.tasks).values({ ...v, assigneeUserId, userId: user.userId, completedAt: v.status === "completed" ? new Date() : null }).returning();
    await scheduleTaskReminder(row!);
    await notifyAssignee(row!, user.userId);
    return row;
  });
  route("PATCH", "tasks/:id", async ({ user, params, body }) => {
    const { assignee, ...v } = taskFields.omit({ parentId: true }).partial().parse(body);
    const { task, role } = await taskFor(user.userId, uuid.parse(params.id));
    // The assignee may only move it through its statuses; everything else is the creator's.
    if (role === "assignee" && (Object.keys(v).some((k) => k !== "status") || assignee !== undefined)) throw new AppError("forbidden", "Only the person who created this task can change it");
    const patch: Partial<typeof schema.tasks.$inferInsert> = { ...v, updatedAt: new Date() };
    if (v.status) patch.completedAt = v.status === "completed" ? new Date() : null;
    if (assignee !== undefined) patch.assigneeUserId = task.parentId ? null : await assigneeFor(user.userId, assignee);
    const [row] = await db().update(schema.tasks).set(patch).where(eq(schema.tasks.id, task.id)).returning();
    if (v.list) await db().update(schema.tasks).set({ list: v.list }).where(and(eq(schema.tasks.parentId, task.id), eq(schema.tasks.userId, task.userId)));
    await scheduleTaskReminder(row!);
    if (patch.assigneeUserId && patch.assigneeUserId !== task.assigneeUserId) await notifyAssignee(row!, user.userId);
    // Completing a repeating task lines up the next one.
    const next = v.status === "completed" && task.status !== "completed" ? await spawnNext(row!) : null;
    return { ...row!, next };
  });
  route("DELETE", "tasks/:id", async ({ user, params }) => {
    const id = uuid.parse(params.id);
    const gone = await db().delete(schema.tasks).where(and(eq(schema.tasks.userId, user.userId), or(eq(schema.tasks.id, id), eq(schema.tasks.parentId, id)))).returning({ id: schema.tasks.id });
    await deleteFilesOf("task", gone.map((t) => t.id));
    return { ok: true };
  });

  // ---------------- Notes
  const noteFields = z.object({ title: z.string().max(500), html: z.string().max(1_000_000), color: z.enum(["default", "yellow", "green", "blue", "pink", "purple"]), pinned: z.boolean(), notebook: z.string().trim().min(1).max(60), remindAt: z.coerce.date().nullable() });
  const noteSchema = noteFields.extend({ title: noteFields.shape.title.default(""), html: noteFields.shape.html.default(""), color: noteFields.shape.color.default("default"), pinned: noteFields.shape.pinned.default(false), notebook: noteFields.shape.notebook.default("Notes"), remindAt: noteFields.shape.remindAt.default(null) });
  const cleanNote = (v: Partial<z.infer<typeof noteFields>>) => {
    if (v.html === undefined) return v;
    const html = sanitizeEmailHtml(v.html, { allowRemoteImages: true }).html;
    return { ...v, html, text: htmlToText(html).slice(0, 200_000) };
  };
  route("GET", "notes", async ({ user, query }) => {
    const q = query.get("q")?.trim();
    // A page at a time (?offset=); notes shared with the person come with the first page.
    const offset = pageOffset(query);
    const mine = await db().select().from(schema.notes).where(and(eq(schema.notes.userId, user.userId), q ? or(ilike(schema.notes.title, like(q)), ilike(schema.notes.text, like(q))) : undefined))
      .orderBy(desc(schema.notes.pinned), desc(schema.notes.updatedAt), asc(schema.notes.id)).limit(NOTES_PAGE).offset(offset);
    const ql = q?.toLowerCase();
    const shared = offset ? [] : (await notesSharedWith(user.userId)).filter((n) => !ql || n.title.toLowerCase().includes(ql) || n.text.toLowerCase().includes(ql));
    return [...mine.map((n) => ({ ...n, role: "owner" as const })), ...shared.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())];
  });
  route("POST", "notes", async ({ user, body }) => {
    const [row] = await db().insert(schema.notes).values({ userId: user.userId, ...(cleanNote(noteSchema.parse(body)) as z.infer<typeof noteSchema>) }).returning();
    await scheduleNoteReminder(row!);
    return row;
  });
  // One note as it is now (the editor reloads it after someone else changed it).
  route("GET", "notes/:id", async ({ user, params }) => {
    const { note, role } = await noteFor(user.userId, uuid.parse(params.id));
    return role === "owner" ? { ...note, role } : { ...note, remindAt: null, pinned: false, role };
  });
  route("PATCH", "notes/:id", async ({ user, params, body }) => {
    const { note, role } = await noteFor(user.userId, uuid.parse(params.id));
    const v = noteFields.partial().parse(body);
    if (role === "viewer") throw new AppError("forbidden", "You can view this note but not change it");
    // Optional guard: a copy loaded before someone else's change doesn't overwrite it.
    const base = z.object({ baseUpdatedAt: z.string().datetime().optional() }).parse(body).baseUpdatedAt;
    if (base && note.updatedAt.getTime() > Date.parse(base)) throw new AppError("conflict", "This note was changed somewhere else");
    // Editors change the content; colour, pin, notebook and reminder stay the owner's.
    const patch = role === "owner" ? v : { ...(v.title !== undefined ? { title: v.title } : {}), ...(v.html !== undefined ? { html: v.html } : {}) };
    // The check and the write are one statement: a change saved in between (another tab, a colleague) makes this one
    // update nothing, and the person gets the conflict rather than overwriting it.
    const res = await db().update(schema.notes).set({ ...cleanNote(patch), updatedAt: new Date() })
      .where(and(eq(schema.notes.id, note.id), base ? sql`date_trunc('milliseconds', ${schema.notes.updatedAt}) <= ${new Date(Date.parse(base)).toISOString()}::timestamptz` : undefined)).returning();
    if (!res.length) throw base ? new AppError("conflict", "This note was changed somewhere else") : notFound("Note");
    if (role === "owner") await scheduleNoteReminder(res[0]!);
    return { ...res[0]!, role };
  });
  route("GET", "notes/:id/shares", ({ user, params }) => noteShares(user.userId, uuid.parse(params.id)));
  route("POST", "notes/:id/shares", async ({ user, params, body }) => {
    const v = z.object({ email: z.string().trim().toLowerCase().email().max(320), canEdit: z.boolean().default(false) }).parse(body);
    return shareNote(user.userId, uuid.parse(params.id), v.email, v.canEdit);
  });
  route("DELETE", "notes/:id/shares/:userId", async ({ user, params }) => {
    const target = params.userId === "me" ? user.userId : uuid.parse(params.userId);
    await unshareNote(user.userId, uuid.parse(params.id), target);
    return { ok: true };
  });
  /** Rename a notebook (moves its notes); renaming onto an existing notebook merges them. */
  route("POST", "notes/notebooks/rename", async ({ user, body }) => {
    const v = z.object({ from: z.string().trim().min(1).max(60), to: z.string().trim().min(1).max(60) }).parse(body);
    await db().update(schema.notes).set({ notebook: v.to }).where(and(eq(schema.notes.userId, user.userId), eq(schema.notes.notebook, v.from)));
    return { ok: true };
  });
  route("DELETE", "notes/:id", async ({ user, params }) => {
    const gone = await db().delete(schema.notes).where(and(eq(schema.notes.id, uuid.parse(params.id)), eq(schema.notes.userId, user.userId))).returning({ id: schema.notes.id });
    await deleteFilesOf("note", gone.map((n) => n.id));
    return { ok: true };
  });

  // ---------------- files on notes and tasks
  const fileKind = (k: string | undefined) => (k === "notes" ? "note" : k === "streams/posts" ? "post" : "task") as FileOwner;
  for (const k of ["notes", "tasks", "streams/posts"] as const) {
    route("GET", `${k}/:id/files`, ({ user, params }) => listFiles(user.userId, fileKind(k), uuid.parse(params.id)));
    route("POST", `${k}/:id/files`, async ({ user, params, req }) => {
      // Room for the multipart framing around the file itself.
      const file = (await readFormLimited(req, MAX_APP_FILE_BYTES + 64 * 1024, `Files are limited to ${MAX_APP_FILE_BYTES / 1024 / 1024} MB`)).get("file");
      if (!(file instanceof File)) throw new AppError("invalid_input", "No file uploaded");
      if (file.size > MAX_APP_FILE_BYTES) throw new AppError("quota_exceeded", `Files are limited to ${MAX_APP_FILE_BYTES / 1024 / 1024} MB`);
      return addFile(user, fileKind(k), uuid.parse(params.id), { name: file.name, type: file.type, data: Buffer.from(await file.arrayBuffer()) });
    });
    route("GET", `${k}/:id/files/:fileId`, ({ user, params, query }) => downloadFile(user.userId, fileKind(k), uuid.parse(params.id), uuid.parse(params.fileId), query.get("download") === "1"), { raw: true });
    route("DELETE", `${k}/:id/files/:fileId`, async ({ user, params }) => { await deleteFile(user.userId, fileKind(k), uuid.parse(params.id), uuid.parse(params.fileId)); return { ok: true }; });
  }

  // ---------------- email → task / note
  route("POST", "mailboxes/:mb/messages/:id/to-task", async ({ user, params }) => {
    const mb = await requireMailbox(user.userId, params.mb!, "read");
    const msg = await db().query.messages.findFirst({ where: and(eq(schema.messages.id, uuid.parse(params.id)), eq(schema.messages.mailboxId, mb.mailboxId)) });
    if (!msg) throw notFound("Message");
    return messageToTask(user.userId, msg);
  });
  route("POST", "mailboxes/:mb/messages/:id/to-note", async ({ user, params }) => {
    const mb = await requireMailbox(user.userId, params.mb!, "read");
    const msg = await db().query.messages.findFirst({ where: and(eq(schema.messages.id, uuid.parse(params.id)), eq(schema.messages.mailboxId, mb.mailboxId)) });
    if (!msg) throw notFound("Message");
    return messageToNote(user.userId, msg);
  });

  // ---------------- Contacts
  route("GET", "contacts", async ({ user, query }) => {
    const q = query.get("q")?.trim();
    // ?trash=1 lists the Trash instead of the address book.
    const conds: SQL[] = [eq(schema.contacts.ownerUserId, user.userId), query.get("trash") === "1" ? sql`${schema.contacts.deletedAt} is not null` : isNull(schema.contacts.deletedAt)];
    if (q) conds.push(sql`(${schema.contacts.displayName} ilike ${like(q)} or ${schema.contacts.company} ilike ${like(q)} or ${schema.contacts.emails}::text ilike ${like(q)})`);
    const group = query.get("group");
    if (group) conds.push(sql`${schema.contacts.groups} ? ${group}`);
    if (query.get("favorite") === "1") conds.push(eq(schema.contacts.favorite, true));
    // A page at a time (?offset=): the address book reads on until a page comes back short.
    return db().select().from(schema.contacts).where(and(...conds)).orderBy(asc(sql`lower(${schema.contacts.displayName})`), asc(schema.contacts.id))
      .limit(CONTACTS_PAGE).offset(pageOffset(query));
  });
  route("POST", "contacts", async ({ user, body }) => {
    const [row] = await db().insert(schema.contacts).values({ ...contactSchema.parse(body), orgId: await orgOf(user.userId), ownerUserId: user.userId }).returning();
    return row;
  });
  route("PUT", "contacts/:id", async ({ user, params, body }) => {
    const res = await db().update(schema.contacts).set({ ...contactSchema.parse(body), updatedAt: new Date() })
      .where(and(eq(schema.contacts.id, uuid.parse(params.id)), eq(schema.contacts.ownerUserId, user.userId), isNull(schema.contacts.deletedAt))).returning();
    if (!res.length) throw notFound("Contact");
    return res[0];
  });
  route("PATCH", "contacts/:id/favorite", async ({ user, params, body }) => {
    const { favorite } = z.object({ favorite: z.boolean() }).parse(body);
    await db().update(schema.contacts).set({ favorite }).where(and(eq(schema.contacts.id, uuid.parse(params.id)), eq(schema.contacts.ownerUserId, user.userId), isNull(schema.contacts.deletedAt)));
    return { ok: true };
  });
  route("POST", "contacts/delete", async ({ user, body }) => {
    const { ids } = z.object({ ids: z.array(uuid).min(1).max(2000) }).parse(body);
    // To Trash; restorable for 30 days.
    await db().update(schema.contacts).set({ deletedAt: new Date() }).where(and(eq(schema.contacts.ownerUserId, user.userId), inArray(schema.contacts.id, ids), isNull(schema.contacts.deletedAt)));
    return { ok: true };
  });
  /** Organization directory: active people, groups and shared mailboxes of my organization (read-only). */
  route("GET", "contacts/directory", async ({ user }) => {
    const orgId = await orgOf(user.userId);
    const people = await db().select({ id: schema.users.id, name: schema.users.displayName, email: schema.mailboxes.address })
      .from(schema.orgMembers).innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
      .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.userId, schema.users.id), eq(schema.mailboxAccess.permission, "owner")))
      .innerJoin(schema.mailboxes, and(eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId), eq(schema.mailboxes.kind, "user"), isNull(schema.mailboxes.disabledAt)))
      .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.status, "active")));
    const groups = await db().select({ id: schema.mailGroups.id, name: schema.mailGroups.name, email: schema.mailGroups.address }).from(schema.mailGroups).where(eq(schema.mailGroups.orgId, orgId));
    const shared = await db().select({ id: schema.mailboxes.id, name: schema.mailboxes.displayName, email: schema.mailboxes.address }).from(schema.mailboxes)
      .where(and(eq(schema.mailboxes.orgId, orgId), eq(schema.mailboxes.kind, "shared"), isNull(schema.mailboxes.disabledAt)));
    const sort = <T extends { name: string }>(l: T[]) => l.sort((a, b) => a.name.localeCompare(b.name));
    return { people: sort(people), groups: sort(groups), shared: sort(shared) };
  });
  route("POST", "contacts/restore", async ({ user, body }) => {
    const { ids } = z.object({ ids: z.array(uuid).min(1).max(2000) }).parse(body);
    await db().update(schema.contacts).set({ deletedAt: null }).where(and(eq(schema.contacts.ownerUserId, user.userId), inArray(schema.contacts.id, ids)));
    return { ok: true };
  });
  /** Deletes contacts in Trash for good: the given ones, or all of them. */
  route("POST", "contacts/purge", async ({ user, body }) => {
    const { ids } = z.object({ ids: z.array(uuid).max(2000).optional() }).parse(body ?? {});
    await db().delete(schema.contacts).where(and(eq(schema.contacts.ownerUserId, user.userId), sql`${schema.contacts.deletedAt} is not null`, ids ? inArray(schema.contacts.id, ids) : undefined));
    return { ok: true };
  });
  route("PUT", "contacts/:id/photo", async ({ user, params, req }) => {
    const file = (await readFormLimited(req, 600 * 1024, "A contact photo can be at most 512 KB")).get("file");
    if (!(file instanceof File)) throw new AppError("invalid_input", "No file uploaded");
    const buf = Buffer.from(await file.arrayBuffer());
    if (buf.length > 512 * 1024) throw new AppError("invalid_input", "A contact photo can be at most 512 KB");
    const type = sniffImage(buf);
    if (!type) throw new AppError("invalid_input", "Use a PNG, JPEG or WebP image");
    const { key } = await blobStore().put(buf);
    const res = await db().update(schema.contacts).set({ photoKey: key, photoType: type, updatedAt: new Date() })
      .where(and(eq(schema.contacts.id, uuid.parse(params.id)), eq(schema.contacts.ownerUserId, user.userId), isNull(schema.contacts.deletedAt))).returning({ id: schema.contacts.id });
    if (!res.length) throw notFound("Contact");
    return { ok: true, photoVersion: key.slice(0, 12) };
  });
  route("DELETE", "contacts/:id/photo", async ({ user, params }) => {
    await db().update(schema.contacts).set({ photoKey: null, photoType: null }).where(and(eq(schema.contacts.id, uuid.parse(params.id)), eq(schema.contacts.ownerUserId, user.userId)));
    return { ok: true };
  });
  route("GET", "contacts/:id/photo", async ({ user, params }) => {
    const c = await db().query.contacts.findFirst({ where: and(eq(schema.contacts.id, uuid.parse(params.id)), eq(schema.contacts.ownerUserId, user.userId)) });
    if (!c?.photoKey || !c.photoType) throw notFound("Photo");
    return new NextResponse(new Uint8Array(await blobStore().get(c.photoKey)), { headers: { "Content-Type": c.photoType, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=86400", "Content-Security-Policy": "default-src 'none'" } });
  }, { raw: true });
  route("GET", "contacts/export", async ({ user, query }) => {
    const cards = (await myContacts(user.userId)).map(toCard);
    return query.get("format") === "csv" ? download(toCsv(cards), "text/csv", "contacts.csv") : download(toVcf(cards), "text/vcard", "contacts.vcf");
  });
  route("POST", "contacts/import", async ({ user, body }) => {
    const { text, format } = z.object({ text: z.string().max(MAX_IMPORT), format: z.enum(["vcf", "csv", "ldif"]) }).parse(body);
    const parsed = (format === "csv" ? parseCsv(text) : format === "ldif" ? parseLdif(text) : parseVcf(text)).slice(0, 5000);
    const valid = parsed.map((c) => contactSchema.safeParse({ ...c, emails: c.emails.filter((e) => z.string().email().safeParse(e).success) })).filter((r) => r.success).map((r) => r.data);
    if (!valid.length) throw new AppError("invalid_input", "No contacts found in this file");
    const orgId = await orgOf(user.userId);
    const rows = valid.map((c) => ({ ...c, orgId, ownerUserId: user.userId }));
    // In batches, in one transaction: thousands of contacts in one INSERT pass Postgres's 65,535-parameter limit.
    await db().transaction(async (tx) => {
      for (let i = 0; i < rows.length; i += IMPORT_BATCH) await tx.insert(schema.contacts).values(rows.slice(i, i + IMPORT_BATCH));
    });
    return { imported: valid.length, skipped: parsed.length - valid.length };
  });
  route("GET", "contacts/duplicates", async ({ user }) => findDuplicates(await myContacts(user.userId)));
  route("POST", "contacts/merge", async ({ user, body }) => {
    const { keepId, mergeIds } = z.object({ keepId: uuid, mergeIds: z.array(uuid).min(1).max(50) }).parse(body);
    const all = await db().select().from(schema.contacts).where(and(eq(schema.contacts.ownerUserId, user.userId), inArray(schema.contacts.id, [keepId, ...mergeIds]), isNull(schema.contacts.deletedAt)));
    const keep = all.find((c) => c.id === keepId);
    if (!keep || all.length !== mergeIds.length + 1) throw notFound("Contacts");
    const others = all.filter((c) => c.id !== keepId);
    const uniq = (xs: string[]) => [...new Set(xs)];
    await db().transaction(async (tx) => {
      await tx.update(schema.contacts).set({
        emails: uniq([...keep.emails, ...others.flatMap((o) => o.emails)]).slice(0, 20),
        phones: uniq([...keep.phones, ...others.flatMap((o) => o.phones)]).slice(0, 20),
        groups: uniq([...keep.groups, ...others.flatMap((o) => o.groups)]),
        company: keep.company ?? others.find((o) => o.company)?.company ?? null,
        jobTitle: keep.jobTitle ?? others.find((o) => o.jobTitle)?.jobTitle ?? null,
        address: keep.address ?? others.find((o) => o.address)?.address ?? null,
        birthday: keep.birthday ?? others.find((o) => o.birthday)?.birthday ?? null,
        notes: [keep.notes, ...others.map((o) => o.notes)].filter(Boolean).join("\n\n") || null,
        favorite: keep.favorite || others.some((o) => o.favorite), updatedAt: new Date(),
      }).where(eq(schema.contacts.id, keepId));
      // The merged ones go to Trash (as a deleted contact does), so a wrong merge can be undone by restoring them.
      await tx.update(schema.contacts).set({ deletedAt: new Date() }).where(and(eq(schema.contacts.ownerUserId, user.userId), inArray(schema.contacts.id, mergeIds)));
    });
    return { ok: true };
  });

  // ---------------- Bookmarks
  const bookmarkSchema = bookmarkInput;
  registerBookmarkSharingRoutes(route);
  route("GET", "bookmarks", async ({ user, query }) => {
    const q = query.get("q")?.trim();
    return db().select().from(schema.bookmarks).where(and(eq(schema.bookmarks.userId, user.userId),
      q ? sql`(${schema.bookmarks.title} ilike ${like(q)} or ${schema.bookmarks.url} ilike ${like(q)} or ${schema.bookmarks.description} ilike ${like(q)} or ${schema.bookmarks.tags}::text ilike ${like(q)})` : undefined))
      .orderBy(desc(schema.bookmarks.createdAt), asc(schema.bookmarks.id)).limit(BOOKMARKS_PAGE).offset(pageOffset(query)); // a page at a time (?offset=)
  });
  route("POST", "bookmarks", async ({ user, body }) => {
    const [row] = await db().insert(schema.bookmarks).values({ userId: user.userId, ...bookmarkSchema.parse(body) }).returning();
    return row;
  });
  route("PUT", "bookmarks/:id", async ({ user, params, body }) => {
    const res = await db().update(schema.bookmarks).set(bookmarkSchema.parse(body)).where(and(eq(schema.bookmarks.id, uuid.parse(params.id)), eq(schema.bookmarks.userId, user.userId))).returning();
    if (!res.length) throw notFound("Bookmark");
    return res[0];
  });
  route("DELETE", "bookmarks/:id", async ({ user, params }) => {
    await db().delete(schema.bookmarks).where(and(eq(schema.bookmarks.id, uuid.parse(params.id)), eq(schema.bookmarks.userId, user.userId)));
    return { ok: true };
  });
  /** Rename or move a collection (and everything inside it): "Work" -> "Clients/Work". */
  route("POST", "bookmarks/collections/rename", async ({ user, body }) => {
    const v = z.object({ from: z.string().trim().min(1).max(200), to: z.string().trim().min(1).max(200) }).parse(body);
    const norm = (c: string) => c.split("/").map(segment).filter(Boolean).join("/");
    const from = norm(v.from), to = norm(v.to);
    if (!from || !to) throw new AppError("invalid_input", "Give a collection name");
    if (to === from || to.startsWith(`${from}/`)) throw new AppError("invalid_input", "A collection can't move inside itself");
    const esc = from.replace(/[\\%_]/g, (c) => "\\" + c);
    await db().update(schema.bookmarks).set({ collection: sql`${to} || substr(${schema.bookmarks.collection}, ${from.length + 1})` })
      .where(and(eq(schema.bookmarks.userId, user.userId), or(eq(schema.bookmarks.collection, from), sql`${schema.bookmarks.collection} like ${esc + "/%"}`)));
    await renameShares(user.userId, from, to);
    return { ok: true };
  });
  route("GET", "bookmarks/export", async ({ user }) => {
    const rows = await db().select().from(schema.bookmarks).where(eq(schema.bookmarks.userId, user.userId)).orderBy(asc(schema.bookmarks.collection), desc(schema.bookmarks.createdAt));
    return new NextResponse(toBookmarkHtml(rows), { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Disposition": 'attachment; filename="bookmarks.html"', "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  }, { raw: true });
  route("POST", "bookmarks/import", async ({ user, body }) => {
    const { html } = z.object({ html: z.string().max(10_000_000) }).parse(body);
    const parsed = parseBookmarkHtml(html);
    if (!parsed.length) throw new AppError("invalid_input", "No http(s) bookmarks found in this file");
    const existing = new Set((await db().select({ url: schema.bookmarks.url }).from(schema.bookmarks).where(eq(schema.bookmarks.userId, user.userId))).map((r) => r.url));
    const fresh = parsed.filter((b) => !existing.has(b.url) && (existing.add(b.url), true));
    for (let i = 0; i < fresh.length; i += 500) await db().insert(schema.bookmarks).values(fresh.slice(i, i + 500).map((b) => ({ ...b, userId: user.userId })));
    return { imported: fresh.length, skipped: parsed.length - fresh.length };
  });

}
