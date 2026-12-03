/**
 * "Run now": apply an incoming filter to mail already in a folder (Inbox by default).
 *
 * Only actions that organize mail run here: move, Spam, Trash, flag, read/unread, archive,
 * tags and "delete after N days" (counted from when the message arrived). Actions that send
 * mail (forward, auto-reply) or snooze would surprise people on old mail, so they are skipped
 * and reported. Matches count toward the filter's match count and run history.
 */
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { enqueue } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { folderByKind } from "../org/provisioning";
import type { MailboxContext } from "../auth/authz";
import { evaluateFilters, type Action, type Condition, type RuleFilter } from "./rules";
import { mailboxAddressSet } from "./domain-alias";
import { regionFor } from "../settings/preferences";

const m = schema.messages;
export const MAX_RUN_MESSAGES = 5000;
const SKIPPED = new Set(["forward", "auto_reply", "snooze", "add_task", "add_note"]);

export const runFilterSchema = z.object({ folderId: z.string().uuid().optional() });

export async function runFilterOnExisting(ctx: MailboxContext, filterId: string, input: z.infer<typeof runFilterSchema>) {
  const db = getDb();
  const f = await db.query.filters.findFirst({ where: and(eq(schema.filters.id, filterId), eq(schema.filters.mailboxId, ctx.mailboxId)) });
  if (!f) throw notFound("Filter");
  if (f.direction !== "incoming") throw new AppError("invalid_input", "Only incoming filters can be run on existing mail");
  const folder = input.folderId
    ? await db.query.folders.findFirst({ where: and(eq(schema.folders.id, input.folderId), eq(schema.folders.mailboxId, ctx.mailboxId)) })
    : await folderByKind(db, ctx.mailboxId, "inbox");
  if (!folder) throw notFound("Folder");
  if (["outbox", "drafts", "templates", "trash"].includes(folder.kind)) throw new AppError("invalid_input", "Filters can't be run on this folder");

  const mailbox = (await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, ctx.mailboxId) }))!;
  const mailboxAddresses = await mailboxAddressSet(mailbox);
  const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, ctx.mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
  const timeZone = (await regionFor(owner?.userId)).timeZone;
  const rule: RuleFilter = { id: f.id, enabled: true, position: 0, match: f.match, pattern: f.pattern, stopProcessing: false, conditions: f.conditions as Condition[], actions: f.actions as Action[] };
  const rows = await db.select({
    id: m.id, folderId: m.folderId, fromAddress: m.fromAddress, toList: m.toList, ccList: m.ccList, subject: m.subject, textBody: m.textBody, priority: m.priority, receivedAt: m.receivedAt,
  }).from(m).where(and(eq(m.mailboxId, ctx.mailboxId), eq(m.folderId, folder.id), isNull(m.trashedAt))).orderBy(desc(m.receivedAt)).limit(MAX_RUN_MESSAGES);
  const atts = rows.length ? await db.select({ messageId: schema.attachments.messageId, filename: schema.attachments.filename, contentType: schema.attachments.contentType })
    .from(schema.attachments).where(inArray(schema.attachments.messageId, rows.map((r) => r.id))) : [];

  const skipped = [...new Set((f.actions as Action[]).filter((a) => SKIPPED.has(a.type)).map((a) => a.type))];
  const touched: string[] = [];
  await db.transaction(async (tx) => {
    const spam = await folderByKind(tx, ctx.mailboxId, "spam");
    const trash = await folderByKind(tx, ctx.mailboxId, "trash");
    for (const r of rows) {
      const plan = evaluateFilters([rule], {
        from: (r.fromAddress ?? "").toLowerCase(), to: r.toList.map((a) => a.address), cc: r.ccList.map((a) => a.address), bcc: [], deliveredTo: mailbox.address,
        subject: r.subject, content: (r.textBody ?? "").slice(0, 100_000), priority: (r.priority as "high" | "normal" | "low") ?? "normal",
        attachments: atts.filter((a) => a.messageId === r.id).map((a) => ({ filename: a.filename, contentType: a.contentType })), mailboxAddresses,
        receivedAt: r.receivedAt, timeZone,
      });
      if (!plan.matched.length) continue;
      touched.push(r.id);
      const set: Partial<typeof m.$inferInsert> = {};
      if (plan.spam) set.folderId = spam.id;
      else if (plan.delete) Object.assign(set, { folderId: trash.id, trashedAt: new Date(), trashedFromFolderId: r.folderId });
      else if (plan.moveToFolderId) {
        const target = await tx.query.folders.findFirst({ where: and(eq(schema.folders.id, plan.moveToFolderId), eq(schema.folders.mailboxId, ctx.mailboxId)) });
        if (target && !["outbox", "drafts", "templates"].includes(target.kind)) set.folderId = target.id;
      }
      if (plan.flag) set.flag = plan.flag;
      if (plan.read !== undefined) set.isRead = plan.read;
      if (plan.archive) set.isArchived = true;
      if (Object.keys(set).length) await tx.update(m).set(set).where(and(eq(m.id, r.id), eq(m.mailboxId, ctx.mailboxId)));
      if (plan.tagIds.length) {
        const valid = await tx.select({ id: schema.tags.id }).from(schema.tags).where(and(eq(schema.tags.mailboxId, ctx.mailboxId), inArray(schema.tags.id, plan.tagIds)));
        if (valid.length) await tx.insert(schema.messageTags).values(valid.map((t) => ({ messageId: r.id, tagId: t.id }))).onConflictDoNothing();
      }
      if (plan.deleteAfterDays) {
        const due = Math.max(Date.now(), r.receivedAt.getTime() + plan.deleteAfterDays * 86400_000);
        await enqueue("mail.expire", { mailboxId: ctx.mailboxId, messageId: r.id }, { tx, runAt: new Date(due) });
      }
      await tx.insert(schema.filterRuns).values({ filterId: f.id, messageId: r.id, actions: plan.matched[0]!.actions });
    }
    if (touched.length) await tx.update(schema.filters).set({ matchCount: sql`${schema.filters.matchCount} + ${touched.length}` }).where(eq(schema.filters.id, f.id));
  });
  if (touched.length) await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: touched.slice(0, 100) });
  return { checked: rows.length, matched: touched.length, skippedActions: skipped, limited: rows.length === MAX_RUN_MESSAGES };
}
