/**
 * Calendar subscription links: a secret https address of a calendar in iCalendar form,
 * so other calendar apps (Google Calendar, Outlook, Apple Calendar) can subscribe to it
 * and stay up to date (they re-fetch it every few hours).
 *
 * - Only the calendar's owner creates one, for their own calendars, showing full details
 *   or only busy times ("Busy", no description, place or guests).
 * - The link is the credential: only its SHA-256 is stored, it's shown once when made,
 *   making a new one replaces it, and turning it off ends it at once.
 * - Repeating events keep their rule and cancelled dates, so subscribers see the same days.
 */
import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb, schema } from "../db";
import { notFound } from "../platform/errors";
import { env } from "../env";
import { randomToken, sha256Hex } from "../security/crypto";
import { toIcs } from "./formats";

const C = schema.calendars;

async function ownCalendar(userId: string, id: string) {
  const c = await getDb().query.calendars.findFirst({ where: and(eq(C.id, id), eq(C.userId, userId)) });
  if (!c) throw notFound("Calendar");
  return c;
}

export async function createFeed(userId: string, calendarId: string, detail: "full" | "busy") {
  const c = await ownCalendar(userId, calendarId);
  const token = randomToken(24);
  await getDb().update(C).set({ feedTokenHash: sha256Hex(token), feedDetail: detail }).where(eq(C.id, c.id));
  return { url: `${env().APP_ORIGIN.replace(/\/$/, "")}/api/calendar-feed/${token}.ics`, detail };
}

export async function removeFeed(userId: string, calendarId: string) {
  const c = await ownCalendar(userId, calendarId);
  await getDb().update(C).set({ feedTokenHash: null, feedDetail: null }).where(eq(C.id, c.id));
  return { ok: true };
}

/** The owner may still use Bishnoi: their account and every organization membership active (not suspended or deleted). */
async function ownerActive(userId: string): Promise<boolean> {
  const { rows } = await getDb().execute<{ ok: boolean }>(sql`
    select (u.status = 'active' and not exists (select 1 from org_members m where m.user_id = u.id and m.status = 'suspended')) as ok
    from users u where u.id = ${userId}`);
  return rows[0]?.ok === true;
}

/** The public feed. Unknown or ended links, and links of a suspended or deleted owner, look the same: 404. */
export async function feedResponse(file: string): Promise<NextResponse> {
  const token = /^([A-Za-z0-9_-]{16,128})\.ics$/.exec(file)?.[1];
  const c = token ? await getDb().query.calendars.findFirst({ where: eq(C.feedTokenHash, sha256Hex(token)) }) : undefined;
  if (!c || !c.userId || !(await ownerActive(c.userId))) return new NextResponse("Not found", { status: 404, headers: { "Content-Type": "text/plain" } });
  const rows = await getDb().select().from(schema.events).where(eq(schema.events.calendarId, c.id));
  // Invitations the owner declined aren't on their calendar.
  const owner = await getDb().query.users.findFirst({ where: eq(schema.users.id, c.userId), columns: { email: true } });
  const shown = rows.filter((e) => !(e.organizer && e.attendees.find((a) => a.email.toLowerCase() === owner?.email.toLowerCase())?.status === "declined"));
  const busy = c.feedDetail === "busy";
  const ics = toIcs(shown.map((e) => ({ ...e, ...(busy ? { title: "Busy", description: "", location: "" } : {}) })), c.name);
  return new NextResponse(ics, { headers: {
    "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": `inline; filename="${c.name.replace(/[^\w.-]+/g, "_")}.ics"`,
    "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
  } });
}
