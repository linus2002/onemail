/**
 * Auto-archive (Settings → Auto-archive): per mailbox, "archive mail in <folder> older
 * than N days", optionally leaving unread and flagged mail alone. Archived mail leaves
 * the folder view and stays in the Archived view; nothing is deleted. Runs hourly from
 * maintenance, and right away when a rule is saved.
 */
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import type { MailboxContext } from "../auth/authz";

const R = schema.autoArchiveRules, m = schema.messages;
const MAX_RULES = 20;
/** Per rule and run, so one huge folder can't hold up maintenance; the rest follows next hour. */
const BATCH = 5000;
const NOT_ARCHIVABLE = ["drafts", "outbox", "templates", "trash", "spam", "snoozed"];

export const autoArchiveSchema = z.object({
  folderId: z.string().uuid(),
  olderThanDays: z.number().int().min(1, "At least 1 day").max(3650, "At most 10 years"),
  skipUnread: z.boolean().default(true),
  skipFlagged: z.boolean().default(true),
});

export async function listAutoArchive(mailboxId: string) {
  return getDb().select({ id: R.id, folderId: R.folderId, folderName: schema.folders.name, olderThanDays: R.olderThanDays, skipUnread: R.skipUnread, skipFlagged: R.skipFlagged, lastRunAt: R.lastRunAt })
    .from(R).innerJoin(schema.folders, eq(schema.folders.id, R.folderId)).where(eq(R.mailboxId, mailboxId)).orderBy(schema.folders.name);
}

async function assertFolder(mailboxId: string, folderId: string) {
  const f = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.id, folderId), eq(schema.folders.mailboxId, mailboxId)) });
  if (!f) throw notFound("Folder");
  if (NOT_ARCHIVABLE.includes(f.kind)) throw new AppError("invalid_input", `Mail in ${f.name} can't be auto-archived`);
}

/** Creates the folder's rule, or replaces it (one rule per folder). */
export async function saveAutoArchive(ctx: MailboxContext, raw: unknown) {
  const v = autoArchiveSchema.parse(raw);
  await assertFolder(ctx.mailboxId, v.folderId);
  const db = getDb();
  const existing = await db.query.autoArchiveRules.findFirst({ where: and(eq(R.mailboxId, ctx.mailboxId), eq(R.folderId, v.folderId)) });
  if (!existing) {
    const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(R).where(eq(R.mailboxId, ctx.mailboxId))) as [{ n: number }];
    if (n >= MAX_RULES) throw new AppError("invalid_input", `At most ${MAX_RULES} auto-archive rules`);
  }
  const [row] = await db.insert(R).values({ mailboxId: ctx.mailboxId, ...v })
    .onConflictDoUpdate({ target: [R.mailboxId, R.folderId], set: { olderThanDays: v.olderThanDays, skipUnread: v.skipUnread, skipFlagged: v.skipFlagged } }).returning();
  const archived = await applyRule(row!);
  return { id: row!.id, archived };
}

export async function deleteAutoArchive(ctx: MailboxContext, id: string) {
  const res = await getDb().delete(R).where(and(eq(R.id, id), eq(R.mailboxId, ctx.mailboxId))).returning({ id: R.id });
  if (!res.length) throw notFound("Auto-archive rule");
}

async function applyRule(rule: typeof R.$inferSelect, now = new Date()): Promise<number> {
  const db = getDb();
  const cutoff = new Date(now.getTime() - rule.olderThanDays * 86400_000);
  const due = db.select({ id: m.id }).from(m).where(and(
    eq(m.mailboxId, rule.mailboxId), eq(m.folderId, rule.folderId), eq(m.isArchived, false), isNull(m.trashedAt), lt(m.receivedAt, cutoff),
    rule.skipUnread ? eq(m.isRead, true) : undefined,
    rule.skipFlagged ? eq(m.flag, "none") : undefined,
  )).limit(BATCH);
  const done = await db.update(m).set({ isArchived: true }).where(and(eq(m.mailboxId, rule.mailboxId), inArray(m.id, due))).returning({ id: m.id });
  await db.update(R).set({ lastRunAt: now }).where(eq(R.id, rule.id));
  if (done.length) await publish({ type: "mail.changed", mailboxId: rule.mailboxId, messageIds: done.slice(0, 100).map((d) => d.id) });
  return done.length;
}

/** Maintenance: every rule of every active mailbox. */
export async function runAutoArchive(now = new Date()): Promise<number> {
  const rules = await getDb().select({ r: R }).from(R).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, R.mailboxId)).where(isNull(schema.mailboxes.disabledAt));
  let total = 0;
  for (const { r } of rules) total += await applyRule(r, now).catch((e: unknown) => { console.error("[auto-archive]", r.id, e); return 0; });
  return total;
}
