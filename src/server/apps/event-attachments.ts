/**
 * Files on calendar events. They are uploaded like mail attachments (POST mailboxes/:mb/attachments: size limit,
 * the mailbox's room for unsent uploads, virus scan), then given with the event (attachmentIds) when it's saved.
 * While an event holds a file it isn't an "unsent upload" left behind (pending-uploads.ts keeps it); once no event
 * holds it any more, the usual cleanup deletes it a day after it was uploaded.
 *
 * Who can download: anyone who can see the event's calendar (owner, shared to view or edit, group calendar), and
 * the event's guests inside the organization (their own copy of the invitation names the same event). Guests
 * outside get the files attached to the invitation email when they fit (INVITE_ATTACH_MAX_BYTES), and the links in
 * the invitation (ATTACH) need a sign-in. CalDAV clients get the files as ATTACH links too (dav/server.ts).
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb, schema, type DBOrTx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { env } from "../env";
import { assertDownloadable } from "../security/virus-scan";
import { calendarAccess } from "./calendar-sharing";

const A = schema.attachments, EA = schema.eventAttachments, E = schema.events;
export const MAX_EVENT_FILES = 20;
/** Files go with the invitation email up to this much in all; larger ones only as links. */
export const INVITE_ATTACH_MAX_BYTES = 10 * 1024 * 1024;
export const FILE_GONE = "One of the files isn't available any more. Attach it again.";
export const TOO_MANY_FILES = `An event can have at most ${MAX_EVENT_FILES} files`;

type EventRow = typeof schema.events.$inferSelect;
export type EventFile = { id: string; filename: string; contentType: string; sizeBytes: number; scanStatus: string };

/** The address a file is downloaded from (signed in), as written in invitations and CalDAV. */
export const fileUrl = (id: string) => `${env().APP_ORIGIN.replace(/\/$/, "")}/api/calendar/attachments/${id}`;

/**
 * Checks files given for an event before it's saved: the person's own uploads (to a mailbox they own, not in a
 * message), or files `eventId` already has (the event itself, or the series a date is detached from). Throws for
 * anything else.
 */
export async function assertAttachable(userId: string, ids: string[] | undefined, eventId?: string) {
  if (!ids?.length) return;
  const unique = [...new Set(ids)];
  if (unique.length > MAX_EVENT_FILES) throw new AppError("invalid_input", TOO_MANY_FILES);
  const db = getDb();
  const kept = eventId ? new Set((await db.select({ id: EA.attachmentId }).from(EA).where(and(eq(EA.eventId, eventId), inArray(EA.attachmentId, unique)))).map((r) => r.id)) : new Set<string>();
  const fresh = unique.filter((id) => !kept.has(id));
  if (!fresh.length) return;
  const rows = await db.select({ id: A.id }).from(A)
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.mailboxId, A.mailboxId), eq(schema.mailboxAccess.userId, userId)))
    .where(and(inArray(A.id, fresh), isNull(A.messageId), eq(schema.mailboxAccess.permission, "owner")));
  if (new Set(rows.map((r) => r.id)).size !== fresh.length) throw new AppError("invalid_input", FILE_GONE);
}

/** Makes `ids` the event's files (in the event's transaction). */
export async function setEventFiles(tx: DBOrTx, eventId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  await tx.delete(EA).where(and(eq(EA.eventId, eventId), unique.length ? sql`${EA.attachmentId} not in (${sql.join(unique.map((id) => sql`${id}::uuid`), sql`, `)})` : undefined));
  if (unique.length) await tx.insert(EA).values(unique.map((attachmentId) => ({ eventId, attachmentId }))).onConflictDoNothing();
}

/** The event that holds the files for `e`: itself, or for a guest's copy of an invitation, the organizer's event in the same organization. */
async function sourceEvent(e: EventRow): Promise<string | null> {
  if (!e.organizer) return e.id;
  const db = getDb();
  const viewer = await db.select({ orgId: schema.mailboxes.orgId }).from(schema.calendars)
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.userId, schema.calendars.userId), eq(schema.mailboxAccess.permission, "owner")))
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId)).where(eq(schema.calendars.id, e.calendarId)).limit(1);
  if (!viewer[0]) return null;
  const rows = await db.select({ id: E.id }).from(E).innerJoin(schema.calendars, eq(schema.calendars.id, E.calendarId))
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.userId, schema.calendars.userId), eq(schema.mailboxAccess.permission, "owner")))
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(E.uid, e.uid), isNull(E.organizer), sql`lower(${schema.mailboxes.address}) = lower(${e.organizer})`, eq(schema.mailboxes.orgId, viewer[0].orgId))).limit(1);
  return rows[0]?.id ?? null;
}

/** The files of an event (for a guest's copy: the organizer's, when they're in the same organization). */
export async function eventFiles(e: EventRow): Promise<EventFile[]> {
  const source = await sourceEvent(e);
  if (!source) return [];
  return getDb().select({ id: A.id, filename: A.filename, contentType: A.contentType, sizeBytes: A.sizeBytes, scanStatus: A.scanStatus }).from(EA)
    .innerJoin(A, eq(A.id, EA.attachmentId)).where(eq(EA.eventId, source)).orderBy(EA.createdAt);
}

/** Files of an event by id (invitations), without any access check. */
export async function filesOfEvent(eventId: string): Promise<EventFile[]> {
  return getDb().select({ id: A.id, filename: A.filename, contentType: A.contentType, sizeBytes: A.sizeBytes, scanStatus: A.scanStatus }).from(EA)
    .innerJoin(A, eq(A.id, EA.attachmentId)).where(eq(EA.eventId, eventId)).orderBy(EA.createdAt);
}

/** Whether the person may download the file: they can see an event holding it, or are its guest in the same organization. */
async function mayDownload(userId: string, attachmentId: string): Promise<boolean> {
  const db = getDb();
  const holders = await db.select({ e: E }).from(EA).innerJoin(E, eq(E.id, EA.eventId)).where(eq(EA.attachmentId, attachmentId));
  if (!holders.length) return false;
  for (const { e } of holders) {
    const level = await calendarAccess(userId, e.calendarId).then((a) => a.level, () => null);
    if (level && level !== "free_busy") return true;
  }
  // A guest: one of their own addresses is on the event, and they're in the organizer's organization.
  const mine = await db.select({ address: schema.mailboxes.address, orgId: schema.mailboxes.orgId }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner")));
  const member = await db.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.status, "active")), columns: { orgId: true } });
  if (!member) return false;
  const addresses = new Set(mine.filter((m) => m.orgId === member.orgId).map((m) => m.address.toLowerCase()));
  for (const { e } of holders) {
    if (!e.attendees.some((a) => addresses.has(a.email.toLowerCase()))) continue;
    const owner = await db.select({ orgId: schema.orgMembers.orgId }).from(schema.calendars).innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.calendars.userId))
      .where(and(eq(schema.calendars.id, e.calendarId), eq(schema.orgMembers.orgId, member.orgId))).limit(1);
    if (owner.length) return true;
  }
  return false;
}

/** GET calendar/attachments/:id: the file, as a download (never shown inline). */
export async function downloadEventFile(userId: string, attachmentId: string) {
  const att = await getDb().query.attachments.findFirst({ where: and(eq(A.id, attachmentId), isNull(A.messageId)) });
  // Same answer for "doesn't exist" and "not yours".
  if (!att || !(await mayDownload(userId, attachmentId))) throw notFound("Attachment");
  assertDownloadable(att);
  const data = await blobStore().get(att.blobKey);
  return new NextResponse(new Uint8Array(data), { headers: {
    "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(att.filename)}`,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, no-store",
  } });
}

/**
 * What goes with an invitation email: the files themselves while they fit (clean or not yet scanned, never one
 * found infected), and every file's link for the calendar app (ATTACH).
 */
export async function invitationFiles(eventId: string): Promise<{ mail: { filename: string; content: Buffer; contentType: string }[]; links: { url: string; filename: string; contentType: string }[]; omitted: string[] }> {
  const files = (await filesOfEvent(eventId)).filter((f) => f.scanStatus !== "infected");
  const links = files.map((f) => ({ url: fileUrl(f.id), filename: f.filename, contentType: f.contentType }));
  const total = files.reduce((n, f) => n + f.sizeBytes, 0);
  if (!files.length || total > INVITE_ATTACH_MAX_BYTES) return { mail: [], links, omitted: files.map((f) => f.filename) };
  const rows = await getDb().select({ blobKey: A.blobKey, filename: A.filename, contentType: A.contentType }).from(A).where(inArray(A.id, files.map((f) => f.id)));
  const mail = await Promise.all(rows.map(async (r) => ({ filename: r.filename, content: await blobStore().get(r.blobKey), contentType: r.contentType })));
  return { mail, links, omitted: [] };
}

/** For the dav server: ATTACH lines of an event (URL form), cheap when it has none. */
export async function davAttachments(e: EventRow) {
  if (e.organizer) return [];
  const files = await filesOfEvent(e.id);
  return files.filter((f) => f.scanStatus !== "infected").map((f) => ({ url: fileUrl(f.id), filename: f.filename, contentType: f.contentType }));
}
