/**
 * "Report phishing": the reader's button moves the message to Spam (training the organization's spam filter and
 * blocking the sender, as "Mark as spam" does), records the report, and tells the organization's spam
 * administrators in the app (once per message, however many people report it).
 *
 * Admin console → Spam control → Reported lists reports grouped by message (Message-ID), with how many copies the
 * organization holds. An administrator either releases the message (copies in people's Spam go back to their
 * Inbox) or deletes it everywhere in the organization (every received copy, reported or not, permanently; copies
 * under a legal hold or retention lock stay). Both are audit-logged.
 *
 * Notification texts are fixed English; client/apps/server-messages.ts translates them when shown.
 */
import { and, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { publish } from "../platform/realtime";
import { applyAction } from "./mailbox-service";
import { folderByKind } from "../org/provisioning";
import { accessFor } from "../admin/roles";
import { requireMailbox } from "../auth/authz";
import type { AdminCtx } from "../admin/admin";
import type { RouteRegistrar } from "../api/router";

const P = schema.phishingReports, M = schema.messages;
export const REPORTED_BODY = "Review it in Admin console → Spam control → Reported phishing.";
export const reportedTitle = (who: string, subject: string) => `${who} reported a message as phishing: ${subject}`;
export const ONLY_RECEIVED = "Only mail you received can be reported as phishing";

/** Active members whose admin role includes spam control. */
async function spamAdmins(orgId: string): Promise<string[]> {
  const members = await getDb().select({ userId: schema.orgMembers.userId, role: schema.orgMembers.role, customRoleId: schema.orgMembers.customRoleId }).from(schema.orgMembers)
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.status, "active"), or(inArray(schema.orgMembers.role, ["super_admin", "admin"]), sql`${schema.orgMembers.customRoleId} is not null`)));
  const out: string[] = [];
  for (const m of members) if ((await accessFor({ orgId, role: m.role, customRoleId: m.customRoleId })).permissions.has("spam")) out.push(m.userId);
  return out;
}

/** Reports a received message as phishing from `mailboxId` (the caller checked write access to it). */
export async function reportPhishing(actor: { userId: string }, box: { mailboxId: string; orgId: string }, messageId: string) {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(M.id, messageId), eq(M.mailboxId, box.mailboxId)) });
  if (!msg) throw notFound("Message");
  if (msg.direction !== "inbound") throw new AppError("invalid_input", ONLY_RECEIVED);
  // Into Spam, the filter trained and the sender blocked, exactly as "Mark as spam".
  await applyAction(box.mailboxId, [msg.id], { op: "spam" }, actor);
  const [row] = await db.insert(P).values({
    orgId: box.orgId, mailboxId: box.mailboxId, messageId: msg.id, reporterUserId: actor.userId, messageIdHeader: msg.messageIdHeader,
    fromAddress: msg.fromAddress, fromName: msg.fromName, subject: msg.subject.slice(0, 500), snippet: msg.snippet.slice(0, 300),
  }).onConflictDoNothing().returning();
  if (!row) return { reported: true, alreadyReported: true };
  await audit({ orgId: box.orgId, actorUserId: actor.userId, action: "mail.phishing_report", targetType: "mailbox", targetId: box.mailboxId, meta: { from: msg.fromAddress, subject: msg.subject.slice(0, 200) } });
  // Administrators hear about a message once: not again for each person who reports the same one.
  const earlier = msg.messageIdHeader ? await db.select({ id: P.id }).from(P)
    .where(and(eq(P.orgId, box.orgId), eq(P.messageIdHeader, msg.messageIdHeader), eq(P.status, "open"), sql`${P.id} <> ${row.id}`)).limit(1) : [];
  if (!earlier.length) {
    const who = await db.query.users.findFirst({ where: eq(schema.users.id, actor.userId), columns: { displayName: true, email: true } });
    const title = reportedTitle(who?.displayName || who?.email || "Someone", msg.subject.trim().slice(0, 120) || "(no subject)");
    const admins = await spamAdmins(box.orgId);
    if (admins.length) await db.insert(schema.notifications).values(admins.map((userId) => ({ userId, kind: "admin.phishing_report", title, body: REPORTED_BODY, link: null })));
    for (const userId of admins) await publish({ type: "notification", userId, title }).catch(() => undefined);
  }
  return { reported: true, alreadyReported: false };
}

// ================================================================ admin console
/** Reports grouped by message: open ones, and those resolved in the last 30 days. */
export async function listReports(ctx: AdminCtx) {
  const db = getDb();
  const rows = await db.select({ r: P, reporter: schema.users.displayName, reporterEmail: schema.users.email }).from(P)
    .leftJoin(schema.users, eq(schema.users.id, P.reporterUserId))
    .where(and(eq(P.orgId, ctx.orgId), or(eq(P.status, "open"), gt(P.resolvedAt, new Date(Date.now() - 30 * 86400_000)))))
    .orderBy(desc(P.createdAt)).limit(1000);
  type Group = { id: string; messageIdHeader: string | null; subject: string; fromAddress: string | null; fromName: string | null; snippet: string; status: string;
    reporters: { name: string; email: string }[]; firstReportedAt: string; lastReportedAt: string; resolvedAt: string | null; copies: number; hasMessage: boolean };
  const groups = new Map<string, Group>();
  for (const { r, reporter, reporterEmail } of rows) {
    const key = r.messageIdHeader ? `h:${r.status}:${r.messageIdHeader}` : `r:${r.id}`;
    const g = groups.get(key);
    const who = { name: reporter ?? "", email: reporterEmail ?? "" };
    if (g) { g.reporters.push(who); g.firstReportedAt = r.createdAt.toISOString(); continue; }
    groups.set(key, { id: r.id, messageIdHeader: r.messageIdHeader, subject: r.subject, fromAddress: r.fromAddress, fromName: r.fromName, snippet: r.snippet, status: r.status,
      reporters: [who], firstReportedAt: r.createdAt.toISOString(), lastReportedAt: r.createdAt.toISOString(), resolvedAt: r.resolvedAt?.toISOString() ?? null, copies: 0, hasMessage: Boolean(r.messageId) });
  }
  const list = [...groups.values()].slice(0, 200);
  const headers = [...new Set(list.filter((g) => g.status === "open" && g.messageIdHeader).map((g) => g.messageIdHeader!))];
  if (headers.length) {
    const counts = await db.select({ h: M.messageIdHeader, n: sql<number>`count(*)::int` }).from(M).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, M.mailboxId))
      .where(and(inArray(M.messageIdHeader, headers), eq(schema.mailboxes.orgId, ctx.orgId), eq(M.direction, "inbound"))).groupBy(M.messageIdHeader);
    const byHeader = new Map(counts.map((c) => [c.h, c.n]));
    for (const g of list) if (g.messageIdHeader) g.copies = byHeader.get(g.messageIdHeader) ?? 0;
  }
  // No Message-ID: only the reported copy itself (if it's still there).
  for (const g of list) if (!g.messageIdHeader && g.status === "open") g.copies = g.hasMessage ? 1 : 0;
  return list;
}

/** The report and every report of the same message (Message-ID), open, in the admin's organization. */
async function reportGroup(ctx: AdminCtx, id: string) {
  const db = getDb();
  const r = await db.query.phishingReports.findFirst({ where: and(eq(P.id, id), eq(P.orgId, ctx.orgId)) });
  if (!r) throw notFound("Report");
  if (r.status !== "open") throw new AppError("conflict", "This report was already handled");
  const all = r.messageIdHeader ? await db.select().from(P).where(and(eq(P.orgId, ctx.orgId), eq(P.messageIdHeader, r.messageIdHeader), eq(P.status, "open"))) : [r];
  return { r, all };
}

/** Received copies of the message in the organization's mailboxes, by mailbox. */
async function copies(orgId: string, r: typeof P.$inferSelect): Promise<Map<string, { id: string; folderId: string }[]>> {
  const rows = await getDb().select({ id: M.id, mailboxId: M.mailboxId, folderId: M.folderId }).from(M).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, M.mailboxId))
    .where(and(eq(schema.mailboxes.orgId, orgId), eq(M.direction, "inbound"), r.messageIdHeader ? eq(M.messageIdHeader, r.messageIdHeader) : eq(M.id, r.messageId ?? "00000000-0000-0000-0000-000000000000")));
  const out = new Map<string, { id: string; folderId: string }[]>();
  for (const c of rows) out.set(c.mailboxId, [...(out.get(c.mailboxId) ?? []), { id: c.id, folderId: c.folderId }]);
  return out;
}

async function close(ctx: AdminCtx, ids: string[], status: "released" | "deleted") {
  await getDb().update(P).set({ status, resolvedByUserId: ctx.userId, resolvedAt: new Date() }).where(and(inArray(P.id, ids), eq(P.status, "open")));
}

/** Not phishing after all: copies in people's Spam go back to their Inbox (their sender block undone, the filter told). */
export async function releaseReport(ctx: AdminCtx, id: string) {
  const { r, all } = await reportGroup(ctx, id);
  let released = 0;
  for (const [mailboxId, list] of await copies(ctx.orgId, r)) {
    const spam = await folderByKind(getDb(), mailboxId, "spam");
    const ids = list.filter((c) => c.folderId === spam.id).map((c) => c.id);
    if (ids.length) released += (await applyAction(mailboxId, ids, { op: "not_spam" }, { userId: ctx.userId })).affected;
  }
  await close(ctx, all.map((x) => x.id), "released");
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.phishing.release", targetType: "org", targetId: ctx.orgId, meta: { from: r.fromAddress, subject: r.subject.slice(0, 200), released } });
  return { released };
}

/** Phishing: every received copy in the organization is deleted for good (except those a hold or lock keeps). */
export async function deleteReported(ctx: AdminCtx, id: string) {
  const { r, all } = await reportGroup(ctx, id);
  let deleted = 0, kept = 0;
  for (const [mailboxId, list] of await copies(ctx.orgId, r)) {
    const db = getDb();
    const spam = await folderByKind(db, mailboxId, "spam");
    const ids = list.map((c) => c.id);
    // Into Spam first (only Trash and Spam can be deleted for good), without blocking or training for that person.
    await db.update(M).set({ folderId: spam.id }).where(and(eq(M.mailboxId, mailboxId), inArray(M.id, ids)));
    try { deleted += (await applyAction(mailboxId, ids, { op: "delete_forever" }, { userId: ctx.userId })).affected; }
    catch (e) { if (e instanceof AppError) kept += ids.length; else throw e; }
    await publish({ type: "mail.changed", mailboxId }).catch(() => undefined);
  }
  await close(ctx, all.map((x) => x.id), "deleted");
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.phishing.delete", targetType: "org", targetId: ctx.orgId, meta: { from: r.fromAddress, subject: r.subject.slice(0, 200), deleted, kept } });
  return { deleted, kept };
}

/** Open reports (the admin console's count). */
export async function openReportCount(orgId: string): Promise<number> {
  const [row] = await getDb().select({ n: sql<number>`count(distinct coalesce(${P.messageIdHeader}, ${P.id}::text))::int` }).from(P).where(and(eq(P.orgId, orgId), eq(P.status, "open"), isNull(P.resolvedAt)));
  return row?.n ?? 0;
}

const uuid = z.string().uuid();
/**
 * Routes, registered with the admin console's (admin/admin.ts): admin/phishing-reports passes its permission check
 * (Spam control, admin/roles.ts); the reader's report route isn't an admin route and only needs write access to the mailbox.
 */
export function registerPhishingReportRoutes(route: RouteRegistrar, ctxOf: (userId: string) => Promise<AdminCtx>) {
  route("POST", "mailboxes/:mb/messages/:id/report-phishing", async ({ user, params }) => reportPhishing(user, await requireMailbox(user.userId, params.mb!, "write"), uuid.parse(params.id)));
  route("GET", "admin/phishing-reports", async ({ user }) => {
    const ctx = await ctxOf(user.userId);
    return { reports: await listReports(ctx), open: await openReportCount(ctx.orgId) };
  });
  route("POST", "admin/phishing-reports/:id/release", async ({ user, params }) => releaseReport(await ctxOf(user.userId), uuid.parse(params.id)));
  route("POST", "admin/phishing-reports/:id/delete", async ({ user, params }) => deleteReported(await ctxOf(user.userId), uuid.parse(params.id)));
}
