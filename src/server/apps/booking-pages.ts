/**
 * Booking pages: a public link (/book/<slug>) where anyone picks a free time with you, like a scheduling link.
 * You set the meeting length, a gap between meetings, your weekly hours (in your time zone), how much notice
 * you need and how far ahead people may book. Free times are your hours minus everything that makes you busy
 * (your own calendars, repeating events included; events shown as "free" and declined invitations don't
 * count). A booking puts the event in your calendar with the visitor as guest (they get an invitation) and
 * tells you. Two people can't take the same time: the check and the booking happen under one lock.
 */
import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { fromWall, isValidTimeZone, wallOf } from "../../lib/time";
import { expand, parseRRule } from "./recurrence";
import { createEvent } from "./calendar-service";
import { publish } from "../platform/realtime";

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
export const bookingPageInput = z.object({
  title: z.string().trim().min(1, "Give the page a title").max(120),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])$/, "Use 3–50 lowercase letters, numbers and dashes"),
  description: z.string().trim().max(2000).default(""),
  durationMinutes: z.number().int().min(5).max(480).default(30),
  bufferMinutes: z.number().int().min(0).max(240).default(0),
  /** Weekday (0 = Sunday) → windows in the page's time zone. */
  hours: z.record(z.string().regex(/^[0-6]$/), z.array(z.object({ start: hhmm, end: hhmm }).refine((w) => w.start < w.end, "Each window must end after it starts")).max(4))
    .default({ "1": [{ start: "09:00", end: "17:00" }], "2": [{ start: "09:00", end: "17:00" }], "3": [{ start: "09:00", end: "17:00" }], "4": [{ start: "09:00", end: "17:00" }], "5": [{ start: "09:00", end: "17:00" }] }),
  timezone: z.string().refine(isValidTimeZone, "Unknown time zone").default("UTC"),
  minNoticeHours: z.number().int().min(0).max(24 * 30).default(4),
  maxDaysAhead: z.number().int().min(1).max(180).default(30),
  location: z.string().trim().max(500).default(""),
  calendarId: z.string().uuid().nullable().default(null),
  active: z.boolean().default(true),
});
export type BookingPageInput = z.input<typeof bookingPageInput>;

const P = schema.bookingPages;

export async function listPages(userId: string) {
  return getDb().select().from(P).where(eq(P.userId, userId)).orderBy(desc(P.createdAt));
}

async function ownCalendarId(userId: string, wanted: string | null) {
  const cals = await getDb().select().from(schema.calendars).where(eq(schema.calendars.userId, userId));
  const c = (wanted && cals.find((x) => x.id === wanted)) || cals.find((x) => x.isDefault) || cals[0];
  if (!c) throw new AppError("invalid_input", "Create a calendar first");
  return c.id;
}

export async function savePage(userId: string, raw: unknown, id?: string) {
  const v = bookingPageInput.parse(raw);
  const calendarId = await ownCalendarId(userId, v.calendarId);
  try {
    if (id) {
      const [row] = await getDb().update(P).set({ ...v, calendarId }).where(and(eq(P.id, id), eq(P.userId, userId))).returning();
      if (!row) throw notFound("Booking page");
      return row;
    }
    const [row] = await getDb().insert(P).values({ ...v, calendarId, userId }).returning();
    return row!;
  } catch (e) {
    if (String((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "23505") throw new AppError("conflict", "That link is taken: choose another");
    throw e;
  }
}

export async function deletePage(userId: string, id: string) {
  await getDb().delete(P).where(and(eq(P.id, id), eq(P.userId, userId)));
}

/** When the person is busy between two dates (their own calendars). */
async function busyTimes(userId: string, from: Date, to: Date): Promise<[number, number][]> {
  const db = getDb();
  const me = await db.query.users.findFirst({ where: eq(schema.users.id, userId), columns: { email: true } });
  const cals = await db.select({ id: schema.calendars.id }).from(schema.calendars).where(eq(schema.calendars.userId, userId));
  if (!cals.length) return [];
  const rows = await db.select().from(schema.events).where(and(inArray(schema.events.calendarId, cals.map((c) => c.id)),
    or(sql`${schema.events.rrule} is not null`, and(lt(schema.events.startsAt, to), gte(schema.events.endsAt, from)))));
  const out: [number, number][] = [];
  for (const ev of rows) {
    if (ev.showAs === "free") continue;
    if (ev.organizer && ev.attendees.find((a) => a.email.toLowerCase() === me?.email.toLowerCase())?.status === "declined") continue;
    const dur = ev.endsAt.getTime() - ev.startsAt.getTime();
    let starts: Date[];
    try { starts = ev.rrule ? expand(ev.startsAt, parseRRule(ev.rrule), from, to, dur, ev.exdates, 1000, ev.timezone) : [ev.startsAt]; } catch { starts = [ev.startsAt]; }
    for (const s of starts) if (s < to && s.getTime() + dur > from.getTime()) out.push([s.getTime(), s.getTime() + dur]);
  }
  return out;
}

type Page = typeof P.$inferSelect;

/** Free start times between two dates (at most the page's window), each the meeting's length. */
export async function freeSlots(page: Page, from: Date, to: Date, now = new Date()): Promise<Date[]> {
  const earliest = now.getTime() + page.minNoticeHours * 3600_000;
  const latest = now.getTime() + page.maxDaysAhead * 86400_000;
  const start = Math.max(from.getTime(), earliest), end = Math.min(to.getTime(), latest);
  if (start >= end) return [];
  const len = page.durationMinutes * 60_000, buf = page.bufferMinutes * 60_000;
  const busy = await busyTimes(page.userId, new Date(start - len - buf), new Date(end + len + buf));
  const step = Math.min(len, 30 * 60_000) >= 15 * 60_000 ? Math.min(len, 30 * 60_000) : 15 * 60_000;
  const out: Date[] = [];
  // Walk the days in the page's zone; each day's windows become candidate starts.
  let day = wallOf(new Date(start), page.timezone);
  for (let i = 0; i < 200; i++) {
    const midnight = fromWall(page.timezone, day.y, day.mo, day.d);
    if (midnight.getTime() > end) break;
    for (const w of (page.hours as Record<string, { start: string; end: string }[]>)[String(day.dow)] ?? []) {
      const [sh, sm] = w.start.split(":").map(Number) as [number, number];
      const [eh, em] = w.end.split(":").map(Number) as [number, number];
      const ws = fromWall(page.timezone, day.y, day.mo, day.d, sh, sm).getTime();
      const we = fromWall(page.timezone, day.y, day.mo, day.d, eh, em).getTime();
      for (let s = ws; s + len <= we; s += step) {
        if (s < start || s + len > end) continue;
        if (busy.some(([b0, b1]) => s - buf < b1 && s + len + buf > b0)) continue;
        out.push(new Date(s));
        if (out.length >= 500) return out;
      }
    }
    const next = new Date(fromWall(page.timezone, day.y, day.mo, day.d, 12).getTime() + 86400_000);
    day = wallOf(next, page.timezone);
  }
  return out;
}

/** What a visitor sees: the page and its free times for the coming days. */
export async function publicPage(slug: string, from: Date, days = 14) {
  const page = await getDb().query.bookingPages.findFirst({ where: and(eq(P.slug, slug.toLowerCase()), eq(P.active, true)) });
  if (!page) throw notFound("Booking page");
  const owner = await getDb().query.users.findFirst({ where: eq(schema.users.id, page.userId), columns: { displayName: true, status: true } });
  if (owner?.status !== "active") throw notFound("Booking page");
  const slots = await freeSlots(page, from, new Date(from.getTime() + Math.min(days, 31) * 86400_000));
  return { title: page.title, description: page.description, owner: owner.displayName, durationMinutes: page.durationMinutes, timezone: page.timezone, location: page.location, slots: slots.map((d) => d.toISOString()) };
}

export const bookingRequest = z.object({
  startsAt: z.coerce.date(),
  name: z.string().trim().min(1, "Enter your name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
  note: z.string().trim().max(2000).default(""),
});

/** A visitor books a time: checked again under a lock, then the event goes into the owner's calendar. */
export async function book(slug: string, raw: unknown) {
  const v = bookingRequest.parse(raw);
  const db = getDb();
  const page = await db.query.bookingPages.findFirst({ where: and(eq(P.slug, slug.toLowerCase()), eq(P.active, true)) });
  if (!page) throw notFound("Booking page");
  const owner = await db.query.users.findFirst({ where: eq(schema.users.id, page.userId), columns: { status: true, email: true } });
  if (owner?.status !== "active") throw notFound("Booking page");
  const len = page.durationMinutes * 60_000;
  return db.transaction(async (tx) => {
    // One booking at a time per person, so the free-time check below can't race another visitor.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`booking:${page.userId}`}))`);
    const free = await freeSlots(page, new Date(v.startsAt.getTime() - 1), new Date(v.startsAt.getTime() + len + 1));
    if (!free.some((d) => d.getTime() === v.startsAt.getTime())) throw new AppError("conflict", "That time was just taken or isn't available any more. Choose another.");
    const ev = await createEvent(page.userId, {
      calendarId: page.calendarId ?? await ownCalendarId(page.userId, null),
      title: `${page.title}: ${v.name}`, description: [v.note, `Booked through ${page.title} by ${v.name} <${v.email}>.`].filter(Boolean).join("\n\n"),
      location: page.location, startsAt: v.startsAt, endsAt: new Date(v.startsAt.getTime() + len), allDay: false, timezone: page.timezone,
      rrule: null, reminderMinutes: 15, attendees: [{ email: v.email, name: v.name, status: "needs_action" }],
    });
    const title = `${v.name} booked "${page.title}"`;
    await db.insert(schema.notifications).values({ userId: page.userId, kind: "calendar.booking", title, body: v.email, link: `calendar:${ev.id}` });
    await publish({ type: "notification", userId: page.userId, title });
    return { ok: true, startsAt: v.startsAt.toISOString(), endsAt: new Date(v.startsAt.getTime() + len).toISOString() };
  });
}
