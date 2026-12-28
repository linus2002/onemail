/**
 * Booking pages: a public link (/book/<slug>) where anyone picks a free time with you, like a scheduling link.
 * You set the meeting length, a gap between meetings, your weekly hours (in your time zone), how much notice
 * you need and how far ahead people may book. Free times are your hours minus everything that makes you busy
 * (your own calendars, repeating events included; events shown as "free" and declined invitations don't
 * count).
 *
 * Booking is in two steps, so a stranger can't make the server send invitations from your address to any
 * address they like: the visitor first gets a short confirmation email (from the system's no-reply address,
 * nothing in it but their name, the page and the time) with a signed link that expires; only when they open
 * it and confirm does the event go into your calendar with them as guest (they get the invitation) and you
 * get told. No table is needed: the signed token carries the request. Free time is checked again on confirm,
 * and two people can't take the same time: the check and the booking happen under one lock, on one database
 * connection. Requests and bookings are capped per page and per owner per day.
 */
import { timingSafeEqual } from "node:crypto";
import { and, count, desc, eq, gt, gte, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { env } from "../env";
import { AppError, notFound } from "../platform/errors";
import { fromWall, isValidTimeZone, wallOf } from "../../lib/time";
import { takeShared } from "../platform/shared-rate-limit";
import { busySpan, expand, occurrenceZone, parseRRule } from "./recurrence";
import { announceEvent, insertEvent, prepareEvent } from "./calendar-service";
import { publish } from "../platform/realtime";
import { keyedHash } from "../security/crypto";
import { queueAccountEmail } from "../auth/recovery";

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
export const bookingPageInput = z.object({
  title: z.string().trim().min(1, "Give the page a title").max(120),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9](?:[a-z0-9-]{1,48}[a-z0-9])$/, "Use 3–50 lowercase letters, numbers and dashes"),
  description: z.string().trim().max(2000).default(""),
  durationMinutes: z.number().int().min(5).max(480).default(30),
  bufferMinutes: z.number().int().min(0).max(240).default(0),
  /** Weekday (0 = Sunday) → windows in the page's time zone. */
  hours: z.record(z.string().regex(/^[0-6]$/), z.array(z.object({ start: hhmm, end: hhmm }).refine((w) => w.start < w.end || w.end === "00:00", "Each window must end after it starts")).max(4))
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

type Busy = [number, number][];

/** When the person is busy between two dates (their own calendars). `db` lets a transaction use its own connection. */
async function busyTimes(userId: string, from: Date, to: Date, db: DBOrTx = getDb()): Promise<Busy> {
  const me = await db.query.users.findFirst({ where: eq(schema.users.id, userId), columns: { email: true } });
  const cals = await db.select({ id: schema.calendars.id }).from(schema.calendars).where(eq(schema.calendars.userId, userId));
  if (!cals.length) return [];
  // A day wider than asked: an all-day event's UTC dates can lie up to a day from the local day it covers (busySpan trims).
  const rows = await db.select().from(schema.events).where(and(inArray(schema.events.calendarId, cals.map((c) => c.id)),
    or(sql`${schema.events.rrule} is not null`, and(lt(schema.events.startsAt, new Date(to.getTime() + 86_400_000)), gte(schema.events.endsAt, new Date(from.getTime() - 86_400_000))))));
  const out: Busy = [];
  for (const ev of rows) {
    if (ev.showAs === "free") continue;
    if (ev.organizer && ev.attendees.find((a) => a.email.toLowerCase() === me?.email.toLowerCase())?.status === "declined") continue;
    const dur = ev.endsAt.getTime() - ev.startsAt.getTime();
    let starts: Date[];
    // All-day dates cover the owner's local day (busySpan), up to a day either side of their UTC dates.
    const pad = ev.allDay ? 86_400_000 : 0;
    try { starts = ev.rrule ? expand(ev.startsAt, parseRRule(ev.rrule), new Date(from.getTime() - pad), new Date(to.getTime() + pad), dur, ev.exdates, 1000, occurrenceZone(ev)) : [ev.startsAt]; } catch { starts = [ev.startsAt]; }
    for (const s of starts) { const [a, b] = busySpan(ev, s, dur); if (a < to.getTime() && b > from.getTime()) out.push([a, b]); }
  }
  return out;
}

/**
 * The public page's busy list, kept briefly per owner (expanding repeating events on every visit is costly,
 * and anyone can load the page). It covers everything a page can offer (up to 180 days ahead); it simply
 * expires, and booking itself always checks fresh.
 */
const BUSY_CACHE_MS = 45_000;
const busyCache = new Map<string, { at: number; from: number; to: number; busy: Busy }>();
async function cachedBusy(userId: string, from: Date, to: Date): Promise<Busy> {
  const now = Date.now();
  const hit = busyCache.get(userId);
  if (hit && now - hit.at < BUSY_CACHE_MS && hit.from <= from.getTime() && hit.to >= to.getTime()) return hit.busy;
  const wFrom = Math.min(from.getTime(), now - 86400_000), wTo = Math.max(to.getTime(), now + 182 * 86400_000);
  const busy = await busyTimes(userId, new Date(wFrom), new Date(wTo));
  busyCache.set(userId, { at: now, from: wFrom, to: wTo, busy });
  if (busyCache.size > 5_000) busyCache.delete(busyCache.keys().next().value!);
  return busy;
}

type Page = typeof P.$inferSelect;

/** The midnight that ends the given wall-clock day in `tz` (23 or 25 hours later on a daylight saving change day). */
function nextMidnight(tz: string, day: { y: number; mo: number; d: number }): number {
  const n = wallOf(new Date(fromWall(tz, day.y, day.mo, day.d, 12).getTime() + 86400_000), tz);
  return fromWall(tz, n.y, n.mo, n.d).getTime();
}

/**
 * Free start times between two dates (at most the page's window), each the meeting's length.
 * `opts.db` runs the busy check on a transaction's connection; `opts.cached` allows the brief public cache.
 */
export async function freeSlots(page: Page, from: Date, to: Date, now = new Date(), opts: { db?: DBOrTx; cached?: boolean } = {}): Promise<Date[]> {
  const earliest = now.getTime() + page.minNoticeHours * 3600_000;
  const latest = now.getTime() + page.maxDaysAhead * 86400_000;
  const start = Math.max(from.getTime(), earliest), end = Math.min(to.getTime(), latest);
  if (start >= end) return [];
  const len = page.durationMinutes * 60_000, buf = page.bufferMinutes * 60_000;
  const bFrom = new Date(start - len - buf), bTo = new Date(end + len + buf);
  const busy = opts.cached ? await cachedBusy(page.userId, bFrom, bTo) : await busyTimes(page.userId, bFrom, bTo, opts.db);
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
      // An end of 00:00 means the end of the day (midnight that starts the next one).
      const we = w.end === "00:00" ? nextMidnight(page.timezone, day) : fromWall(page.timezone, day.y, day.mo, day.d, eh, em).getTime();
      for (let s = ws; s + len <= we; s += step) {
        if (s < start || s + len > end) continue;
        if (busy.some(([b0, b1]) => s - buf < b1 && s + len + buf > b0)) continue;
        out.push(new Date(s));
        if (out.length >= 500) return out;
      }
    }
    day = wallOf(new Date(fromWall(page.timezone, day.y, day.mo, day.d, 12).getTime() + 86400_000), page.timezone);
  }
  return out;
}

async function activePage(slug: string) {
  const db = getDb();
  const page = await db.query.bookingPages.findFirst({ where: and(eq(P.slug, slug.toLowerCase()), eq(P.active, true)) });
  if (!page) throw notFound("Booking page");
  const owner = await db.query.users.findFirst({ where: eq(schema.users.id, page.userId), columns: { displayName: true, status: true } });
  if (owner?.status !== "active") throw notFound("Booking page");
  return { page, owner };
}

/** What a visitor sees: the page and its free times for the coming days. */
export async function publicPage(slug: string, from: Date, days = 14) {
  const { page, owner } = await activePage(slug);
  const slots = await freeSlots(page, from, new Date(from.getTime() + Math.min(days, 31) * 86400_000), new Date(), { cached: true });
  return { title: page.title, description: page.description, owner: owner.displayName, durationMinutes: page.durationMinutes, timezone: page.timezone, location: page.location, slots: slots.map((d) => d.toISOString()) };
}

export const bookingRequest = z.object({
  startsAt: z.coerce.date(),
  name: z.string().trim().min(1, "Enter your name").max(120),
  email: z.string().trim().toLowerCase().email("Enter a valid email address").max(254),
  note: z.string().trim().max(2000).default(""),
});
type BookingRequest = z.infer<typeof bookingRequest>;

// ---------------------------------------------------------------- the signed confirmation token
const CONFIRM_TTL_MS = 24 * 3600_000;
const tokenBody = z.object({ v: z.literal(1), p: z.string().uuid(), s: z.number().int(), n: z.string().max(120), e: z.string().max(254), t: z.string().max(2000), x: z.number().int() });
const sign = (body: string) => keyedHash("booking-confirm", body);

/** The token in the confirmation link: the request itself, signed with the server's key, expiring. */
export function bookingToken(page: { id: string }, v: BookingRequest, now = Date.now()) {
  const x = Math.min(now + CONFIRM_TTL_MS, v.startsAt.getTime());
  const body = Buffer.from(JSON.stringify({ v: 1, p: page.id, s: v.startsAt.getTime(), n: v.name, e: v.email, t: v.note, x })).toString("base64url");
  return `${body}.${sign(body)}`;
}

const badLink = () => new AppError("invalid_input", "This confirmation link isn't valid. Book the time again from the booking page.");
function readToken(token: string, now = Date.now()) {
  const [body, sig] = String(token ?? "").split(".");
  if (!body || !sig || body.length > 6000) throw badLink();
  const want = Buffer.from(sign(body)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) throw badLink();
  let parsed: z.infer<typeof tokenBody>;
  try { parsed = tokenBody.parse(JSON.parse(Buffer.from(body, "base64url").toString("utf8"))); } catch { throw badLink(); }
  if (parsed.x < now) throw new AppError("invalid_input", "This confirmation link has expired. Book the time again from the booking page.");
  return { pageId: parsed.p, startsAt: new Date(parsed.s), name: parsed.n, email: parsed.e, note: parsed.t, expiresAt: new Date(parsed.x), usedKey: `booking:${sign(`used:${body}`)}` };
}

// ---------------------------------------------------------------- daily caps
/** Confirmation emails a page / an owner may cause per day, and per visitor address and page. */
export const BOOKING_CAPS = { requestsPerPage: 30, requestsPerOwner: 60, requestsPerAddress: 3, bookingsPerOwner: 40 };
const DAY_MS = 86400_000;
/** Counted across app instances (platform/shared-rate-limit.ts). */
const takeDaily = (key: string, limit: number) => takeShared("booking-daily", key, limit, DAY_MS);
const tooMany = () => new AppError("rate_limited", "This booking page has had too many requests today. Try again tomorrow.");

const fmtWhen = (start: Date, end: Date, tz: string) => {
  try {
    return `${new Intl.DateTimeFormat("en", { dateStyle: "full", timeStyle: "short", timeZone: tz }).format(start)} – ${new Intl.DateTimeFormat("en", { timeStyle: "short", timeZone: tz }).format(end)} (${tz})`;
  } catch { return start.toUTCString(); }
};
/** The visitor's name as it may appear in mail we send: one short line. */
const shortName = (n: string) => [...n].map((c) => { const k = c.charCodeAt(0); return k < 32 || k === 127 || k === 0x2028 || k === 0x2029 ? " " : c; }).join("").replace(/ +/g, " ").trim().slice(0, 40);

/**
 * Step 1: a visitor asks for a time. Nothing is booked and nothing is sent from the owner's address: the
 * visitor gets a short email with a link to confirm (so only someone who reads that inbox can book with it).
 */
export async function requestBooking(slug: string, raw: unknown) {
  const v = bookingRequest.parse(raw);
  const { page, owner } = await activePage(slug);
  const len = page.durationMinutes * 60_000;
  const free = await freeSlots(page, new Date(v.startsAt.getTime() - 1), new Date(v.startsAt.getTime() + len + 1));
  if (!free.some((d) => d.getTime() === v.startsAt.getTime())) throw new AppError("conflict", "That time was just taken or isn't available any more. Choose another.");
  if (!(await takeDaily(`addr:${page.id}:${v.email}`, BOOKING_CAPS.requestsPerAddress))) throw new AppError("rate_limited", "A confirmation email was already sent to this address several times today. Check your inbox, or try again tomorrow.");
  if (!(await takeDaily(`page:${page.id}`, BOOKING_CAPS.requestsPerPage)) || !(await takeDaily(`owner:${page.userId}`, BOOKING_CAPS.requestsPerOwner))) throw tooMany();
  const token = bookingToken(page, v);
  const link = `${env().APP_ORIGIN.replace(/\/$/, "")}/book/${encodeURIComponent(page.slug)}/confirm?token=${token}`;
  const endsAt = new Date(v.startsAt.getTime() + len);
  const member = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, page.userId), columns: { orgId: true } });
  await queueAccountEmail(member?.orgId ?? null, v.email, `Confirm your booking: ${page.title}`, [
    `Hello ${shortName(v.name)},`, "",
    `To book "${page.title}" with ${owner.displayName}, confirm this time:`,
    fmtWhen(v.startsAt, endsAt, page.timezone), "",
    link, "",
    "Nothing is booked until you open the link and confirm. It works for 24 hours.",
    "If you didn't ask for this, ignore this email.",
  ]);
  return { ok: true, pending: true, startsAt: v.startsAt.toISOString(), endsAt: endsAt.toISOString() };
}

async function pageForToken(slug: string, token: string) {
  const req = readToken(token);
  const { page, owner } = await activePage(slug);
  if (page.id !== req.pageId) throw badLink();
  return { req, page, owner };
}

/** What the confirmation page shows before the visitor confirms (opening the link alone books nothing). */
export async function previewBooking(slug: string, token: string) {
  const { req, page, owner } = await pageForToken(slug, token);
  return { title: page.title, owner: owner.displayName, location: page.location, timezone: page.timezone, name: req.name, email: req.email,
    startsAt: req.startsAt.toISOString(), endsAt: new Date(req.startsAt.getTime() + page.durationMinutes * 60_000).toISOString() };
}

/**
 * Step 2: the visitor confirms. Free time is checked again and the event saved under one lock, all on the
 * transaction's own connection (other connections are never needed while the lock is held, so many visitors
 * at once can't exhaust the pool). The invitation and the owner's notice follow once it's saved.
 * Confirming the same link twice is harmless: the second time finds the booking already made. A link books
 * once only: its use is recorded (a keyed hash, kept until the link expires, in the short-lived replay table
 * saml_cache), so after the owner deletes the booked event the link can't recreate it.
 */
export async function confirmBooking(slug: string, token: string) {
  const { req, page } = await pageForToken(slug, token);
  const len = page.durationMinutes * 60_000;
  const endsAt = new Date(req.startsAt.getTime() + len);
  const done = { ok: true, startsAt: req.startsAt.toISOString(), endsAt: endsAt.toISOString() };
  const calendarId = page.calendarId ?? await ownCalendarId(page.userId, null);
  const name = req.name;
  const prepared = await prepareEvent(page.userId, {
    calendarId, title: `${page.title}: ${name}`, description: [req.note, `Booked through ${page.title} by ${name} <${req.email}>.`].filter(Boolean).join("\n\n"),
    location: page.location, startsAt: req.startsAt, endsAt, allDay: false, timezone: page.timezone,
    rrule: null, reminderMinutes: 15, attendees: [{ email: req.email, name, status: "needs_action" }],
  });
  const db = getDb();
  const ev = await db.transaction(async (tx) => {
    // One booking at a time per person, so the free-time check below can't race another visitor.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`booking:${page.userId}`}))`);
    if (await tx.query.samlCache.findFirst({ where: eq(schema.samlCache.key, req.usedKey), columns: { key: true } })) return null; // link already used
    const same = await tx.select({ id: schema.events.id, attendees: schema.events.attendees }).from(schema.events)
      .where(and(eq(schema.events.calendarId, calendarId), eq(schema.events.startsAt, req.startsAt)));
    if (same.some((e) => e.attendees.some((a) => a.email.toLowerCase() === req.email))) return null; // already confirmed
    const [made] = await tx.select({ n: count() }).from(schema.notifications)
      .where(and(eq(schema.notifications.userId, page.userId), eq(schema.notifications.kind, "calendar.booking"), gt(schema.notifications.createdAt, new Date(Date.now() - DAY_MS))));
    if ((made?.n ?? 0) >= BOOKING_CAPS.bookingsPerOwner) throw tooMany();
    const free = await freeSlots(page, new Date(req.startsAt.getTime() - 1), new Date(endsAt.getTime() + 1), new Date(), { db: tx });
    if (!free.some((d) => d.getTime() === req.startsAt.getTime())) throw new AppError("conflict", "That time was just taken or isn't available any more. Choose another.");
    const row = await insertEvent(tx, prepared);
    // Rolled back with the booking if anything below fails, so a failed confirm leaves the link usable.
    await tx.insert(schema.samlCache).values({ key: req.usedKey, value: page.id, expiresAt: req.expiresAt }).onConflictDoNothing();
    await tx.insert(schema.notifications).values({ userId: page.userId, kind: "calendar.booking", title: `${shortName(name)} booked "${page.title}"`, body: req.email, link: `calendar:${row.id}` });
    return row;
  });
  if (!ev) return { ...done, already: true };
  busyCache.delete(page.userId);
  await announceEvent(ev);
  await publish({ type: "notification", userId: page.userId, title: `${shortName(name)} booked "${page.title}"` });
  return done;
}
