/**
 * Productivity apps API: Calendar, ToDo, Notes, Contacts, Bookmarks.
 * Every row is owned by a user; every query is scoped by the session user's id.
 */
import { isValidTimeZone } from "../../lib/time";
import { NextResponse } from "next/server";
import { and, asc, desc, eq, gte, ilike, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { requireMailbox } from "../auth/authz";
import { sanitizeEmailHtml, htmlToText } from "../mail/sanitize";
import { expand, parseRRule } from "./recurrence";
import { parseCsv, parseIcs, parseVcf, toCsv, toIcs, toVcf, type CardContact } from "./formats";
import type { RouteRegistrar } from "../api/router";
import { scheduleTaskReminder } from "./task-service";
import { createEvent, deleteEvent, getInvitation, rsvp, updateEvent } from "./calendar-service";

const uuid = z.string().uuid();
const MAX_IMPORT = 5 * 1024 * 1024;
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
  attendees: z.array(z.object({ email: z.string().email(), name: z.string().max(200).optional(), status: z.enum(["needs_action", "accepted", "declined", "tentative"]).default("needs_action") })).max(200).default([]),
}).refine((e) => e.endsAt >= e.startsAt, { message: "End must be after start", path: ["endsAt"] });

export async function listOccurrences(userId: string, from: Date, to: Date) {
  const db = getDb();
  const cals = await ensureDefaultCalendar(userId);
  const ids = cals.filter((c) => c.visible).map((c) => c.id);
  if (!ids.length) return [];
  const rows = await db.select().from(schema.events).where(and(inArray(schema.events.calendarId, ids),
    or(sql`${schema.events.rrule} is not null`, and(lt(schema.events.startsAt, to), gte(schema.events.endsAt, from)))));
  const out: Array<Omit<typeof rows[number], "startsAt" | "endsAt"> & { startsAt: string; endsAt: string; occurrence: string; color: string; seriesStartsAt: string; seriesEndsAt: string }> = [];
  const color = new Map(cals.map((c) => [c.id, c.color]));
  for (const e of rows) {
    const dur = e.endsAt.getTime() - e.startsAt.getTime();
    const starts = e.rrule ? expand(e.startsAt, parseRRule(e.rrule), from, to, dur, e.exdates, 500, e.timezone) : [e.startsAt];
    for (const s of starts) {
      out.push({ ...e, startsAt: s.toISOString(), endsAt: new Date(s.getTime() + dur).toISOString(), occurrence: s.toISOString(), color: color.get(e.calendarId) ?? COLORS[0]!, seriesStartsAt: e.startsAt.toISOString(), seriesEndsAt: e.endsAt.toISOString() });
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
  return getDb().select().from(schema.contacts).where(eq(schema.contacts.ownerUserId, userId));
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
  route("GET", "calendars", async ({ user }) => ensureDefaultCalendar(user.userId));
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
    await db().delete(schema.calendars).where(eq(schema.calendars.id, c.id));
    return { ok: true };
  });
  route("GET", "calendar/events", async ({ user, query }) => {
    const from = z.coerce.date().parse(query.get("from")), to = z.coerce.date().parse(query.get("to"));
    if (to.getTime() - from.getTime() > 400 * 86400_000 || to <= from) throw new AppError("invalid_input", "Range must be between 1 and 400 days");
    return listOccurrences(user.userId, from, to);
  });
  route("POST", "calendar/events", async ({ user, body }) => createEvent(user.userId, eventSchema.parse(body)));
  route("PUT", "calendar/events/:id", async ({ user, params, body }) => { await updateEvent(user.userId, uuid.parse(params.id), eventSchema.parse(body)); return { ok: true }; });
  route("DELETE", "calendar/events/:id", async ({ user, params, query }) => { await deleteEvent(user.userId, uuid.parse(params.id), query.get("occurrence")); return { ok: true }; });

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
  route("GET", "notifications", async ({ user }) => db().select().from(schema.notifications).where(eq(schema.notifications.userId, user.userId)).orderBy(desc(schema.notifications.createdAt)).limit(30));
  route("POST", "notifications/read", async ({ user }) => {
    await db().update(schema.notifications).set({ readAt: new Date() }).where(and(eq(schema.notifications.userId, user.userId), isNull(schema.notifications.readAt)));
    return { ok: true };
  });
  route("GET", "calendars/:id/export", async ({ user, params }) => {
    const c = await ownCalendar(user.userId, uuid.parse(params.id));
    const rows = await db().select().from(schema.events).where(eq(schema.events.calendarId, c.id));
    return download(toIcs(rows, c.name), "text/calendar", `${c.name.replace(/[^\w.-]+/g, "_")}.ics`);
  });
  route("POST", "calendars/:id/import", async ({ user, params, body }) => {
    const c = await ownCalendar(user.userId, uuid.parse(params.id));
    const { text } = z.object({ text: z.string().max(MAX_IMPORT) }).parse(body);
    const parsed = parseIcs(text).filter((e) => { if (!e.rrule) return true; try { parseRRule(e.rrule); return true; } catch { return false; } });
    if (!parsed.length) throw new AppError("invalid_input", "No events found in this file");
    await db().insert(schema.events).values(parsed.map((e) => ({ ...e, calendarId: c.id }))).onConflictDoNothing();
    return { imported: parsed.length };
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
  });
  const taskSchema = taskFields.extend({
    notes: taskFields.shape.notes.default(""), list: taskFields.shape.list.default("Personal"), priority: taskFields.shape.priority.default("none"),
    status: taskFields.shape.status.default("open"), dueAt: taskFields.shape.dueAt.default(null), reminderAt: taskFields.shape.reminderAt.default(null), reminderVia: taskFields.shape.reminderVia.default("both"), parentId: taskFields.shape.parentId.default(null),
  });
  route("GET", "tasks", async ({ user }) => db().select().from(schema.tasks).where(eq(schema.tasks.userId, user.userId))
    .orderBy(asc(schema.tasks.status), sql`${schema.tasks.dueAt} asc nulls last`, desc(schema.tasks.createdAt)));
  route("POST", "tasks", async ({ user, body }) => {
    const v = taskSchema.parse(body);
    if (v.parentId) {
      const parent = await db().query.tasks.findFirst({ where: and(eq(schema.tasks.id, v.parentId), eq(schema.tasks.userId, user.userId)) });
      if (!parent) throw notFound("Parent task");
      v.list = parent.list;
    }
    const [row] = await db().insert(schema.tasks).values({ ...v, userId: user.userId, completedAt: v.status === "completed" ? new Date() : null }).returning();
    await scheduleTaskReminder(row!);
    return row;
  });
  route("PATCH", "tasks/:id", async ({ user, params, body }) => {
    const v = taskFields.omit({ parentId: true }).partial().parse(body);
    const patch: Partial<typeof schema.tasks.$inferInsert> = { ...v, updatedAt: new Date() };
    if (v.status) patch.completedAt = v.status === "completed" ? new Date() : null;
    const res = await db().update(schema.tasks).set(patch).where(and(eq(schema.tasks.id, uuid.parse(params.id)), eq(schema.tasks.userId, user.userId))).returning();
    if (!res.length) throw notFound("Task");
    if (v.list) await db().update(schema.tasks).set({ list: v.list }).where(and(eq(schema.tasks.parentId, params.id!), eq(schema.tasks.userId, user.userId)));
    await scheduleTaskReminder(res[0]!);
    return res[0];
  });
  route("DELETE", "tasks/:id", async ({ user, params }) => {
    const id = uuid.parse(params.id);
    await db().delete(schema.tasks).where(and(eq(schema.tasks.userId, user.userId), or(eq(schema.tasks.id, id), eq(schema.tasks.parentId, id))));
    return { ok: true };
  });

  // ---------------- Notes
  const noteFields = z.object({ title: z.string().max(500), html: z.string().max(1_000_000), color: z.enum(["default", "yellow", "green", "blue", "pink", "purple"]), pinned: z.boolean() });
  const noteSchema = noteFields.extend({ title: noteFields.shape.title.default(""), html: noteFields.shape.html.default(""), color: noteFields.shape.color.default("default"), pinned: noteFields.shape.pinned.default(false) });
  const cleanNote = (v: Partial<z.infer<typeof noteFields>>) => {
    if (v.html === undefined) return v;
    const html = sanitizeEmailHtml(v.html, { allowRemoteImages: true }).html;
    return { ...v, html, text: htmlToText(html).slice(0, 200_000) };
  };
  route("GET", "notes", async ({ user, query }) => {
    const q = query.get("q")?.trim();
    return db().select().from(schema.notes).where(and(eq(schema.notes.userId, user.userId), q ? or(ilike(schema.notes.title, like(q)), ilike(schema.notes.text, like(q))) : undefined))
      .orderBy(desc(schema.notes.pinned), desc(schema.notes.updatedAt)).limit(500);
  });
  route("POST", "notes", async ({ user, body }) => {
    const [row] = await db().insert(schema.notes).values({ userId: user.userId, ...(cleanNote(noteSchema.parse(body)) as z.infer<typeof noteSchema>) }).returning();
    return row;
  });
  route("PATCH", "notes/:id", async ({ user, params, body }) => {
    const res = await db().update(schema.notes).set({ ...cleanNote(noteFields.partial().parse(body)), updatedAt: new Date() })
      .where(and(eq(schema.notes.id, uuid.parse(params.id)), eq(schema.notes.userId, user.userId))).returning();
    if (!res.length) throw notFound("Note");
    return res[0];
  });
  route("DELETE", "notes/:id", async ({ user, params }) => {
    await db().delete(schema.notes).where(and(eq(schema.notes.id, uuid.parse(params.id)), eq(schema.notes.userId, user.userId)));
    return { ok: true };
  });

  // ---------------- email → task / note
  route("POST", "mailboxes/:mb/messages/:id/to-task", async ({ user, params }) => {
    const mb = await requireMailbox(user.userId, params.mb!, "read");
    const msg = await db().query.messages.findFirst({ where: and(eq(schema.messages.id, uuid.parse(params.id)), eq(schema.messages.mailboxId, mb.mailboxId)) });
    if (!msg) throw notFound("Message");
    const [row] = await db().insert(schema.tasks).values({
      userId: user.userId, title: msg.subject || "(no subject)", sourceMessageId: msg.id,
      notes: `From: ${msg.fromName ?? ""} <${msg.fromAddress ?? ""}>\n\n${(msg.textBody ?? "").slice(0, 5000)}`,
    }).returning();
    return row;
  });
  route("POST", "mailboxes/:mb/messages/:id/to-note", async ({ user, params }) => {
    const mb = await requireMailbox(user.userId, params.mb!, "read");
    const msg = await db().query.messages.findFirst({ where: and(eq(schema.messages.id, uuid.parse(params.id)), eq(schema.messages.mailboxId, mb.mailboxId)) });
    if (!msg) throw notFound("Message");
    const html = msg.htmlBody ?? `<p>${(msg.textBody ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>`;
    const [row] = await db().insert(schema.notes).values({ userId: user.userId, title: msg.subject || "(no subject)", sourceMessageId: msg.id, ...(cleanNote({ html }) as { html: string; text: string }) }).returning();
    return row;
  });

  // ---------------- Contacts
  route("GET", "contacts", async ({ user, query }) => {
    const q = query.get("q")?.trim();
    const conds: SQL[] = [eq(schema.contacts.ownerUserId, user.userId)];
    if (q) conds.push(sql`(${schema.contacts.displayName} ilike ${like(q)} or ${schema.contacts.company} ilike ${like(q)} or ${schema.contacts.emails}::text ilike ${like(q)})`);
    const group = query.get("group");
    if (group) conds.push(sql`${schema.contacts.groups} ? ${group}`);
    if (query.get("favorite") === "1") conds.push(eq(schema.contacts.favorite, true));
    return db().select().from(schema.contacts).where(and(...conds)).orderBy(asc(sql`lower(${schema.contacts.displayName})`)).limit(2000);
  });
  route("POST", "contacts", async ({ user, body }) => {
    const [row] = await db().insert(schema.contacts).values({ ...contactSchema.parse(body), orgId: await orgOf(user.userId), ownerUserId: user.userId }).returning();
    return row;
  });
  route("PUT", "contacts/:id", async ({ user, params, body }) => {
    const res = await db().update(schema.contacts).set({ ...contactSchema.parse(body), updatedAt: new Date() })
      .where(and(eq(schema.contacts.id, uuid.parse(params.id)), eq(schema.contacts.ownerUserId, user.userId))).returning();
    if (!res.length) throw notFound("Contact");
    return res[0];
  });
  route("PATCH", "contacts/:id/favorite", async ({ user, params, body }) => {
    const { favorite } = z.object({ favorite: z.boolean() }).parse(body);
    await db().update(schema.contacts).set({ favorite }).where(and(eq(schema.contacts.id, uuid.parse(params.id)), eq(schema.contacts.ownerUserId, user.userId)));
    return { ok: true };
  });
  route("POST", "contacts/delete", async ({ user, body }) => {
    const { ids } = z.object({ ids: z.array(uuid).min(1).max(2000) }).parse(body);
    await db().delete(schema.contacts).where(and(eq(schema.contacts.ownerUserId, user.userId), inArray(schema.contacts.id, ids)));
    return { ok: true };
  });
  route("GET", "contacts/export", async ({ user, query }) => {
    const cards = (await myContacts(user.userId)).map(toCard);
    return query.get("format") === "csv" ? download(toCsv(cards), "text/csv", "contacts.csv") : download(toVcf(cards), "text/vcard", "contacts.vcf");
  });
  route("POST", "contacts/import", async ({ user, body }) => {
    const { text, format } = z.object({ text: z.string().max(MAX_IMPORT), format: z.enum(["vcf", "csv"]) }).parse(body);
    const parsed = (format === "csv" ? parseCsv(text) : parseVcf(text)).slice(0, 5000);
    const valid = parsed.map((c) => contactSchema.safeParse({ ...c, emails: c.emails.filter((e) => z.string().email().safeParse(e).success) })).filter((r) => r.success).map((r) => r.data);
    if (!valid.length) throw new AppError("invalid_input", "No contacts found in this file");
    const orgId = await orgOf(user.userId);
    await db().insert(schema.contacts).values(valid.map((c) => ({ ...c, orgId, ownerUserId: user.userId })));
    return { imported: valid.length, skipped: parsed.length - valid.length };
  });
  route("GET", "contacts/duplicates", async ({ user }) => findDuplicates(await myContacts(user.userId)));
  route("POST", "contacts/merge", async ({ user, body }) => {
    const { keepId, mergeIds } = z.object({ keepId: uuid, mergeIds: z.array(uuid).min(1).max(50) }).parse(body);
    const all = await db().select().from(schema.contacts).where(and(eq(schema.contacts.ownerUserId, user.userId), inArray(schema.contacts.id, [keepId, ...mergeIds])));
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
      await tx.delete(schema.contacts).where(inArray(schema.contacts.id, mergeIds));
    });
    return { ok: true };
  });

  // ---------------- Bookmarks
  const bookmarkSchema = z.object({
    url: z.string().trim().max(2000).url().refine((u) => /^https?:\/\//i.test(u), "Only http and https links are allowed"),
    title: z.string().trim().max(500).default(""),
    description: z.string().max(5000).default(""),
    collection: z.string().trim().min(1).max(60).default("Unsorted"),
    tags: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
    favorite: z.boolean().default(false),
  }).transform((b) => ({ ...b, title: b.title || new URL(b.url).hostname }));
  route("GET", "bookmarks", async ({ user, query }) => {
    const q = query.get("q")?.trim();
    return db().select().from(schema.bookmarks).where(and(eq(schema.bookmarks.userId, user.userId),
      q ? sql`(${schema.bookmarks.title} ilike ${like(q)} or ${schema.bookmarks.url} ilike ${like(q)} or ${schema.bookmarks.description} ilike ${like(q)} or ${schema.bookmarks.tags}::text ilike ${like(q)})` : undefined))
      .orderBy(desc(schema.bookmarks.createdAt)).limit(2000);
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

}
