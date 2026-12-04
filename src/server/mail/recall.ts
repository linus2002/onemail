/**
 * Recalling a sent message: removes the copies that were delivered to people in the
 * sender's own organization, as long as they are still unread.
 *
 * - Only within RECALL_WINDOW_MS of sending, and only once per message.
 * - Only the sender's organization: mail that left it (other organizations on this
 *   server included) can't be taken back, and is reported as "outside".
 * - Read copies stay ("alreadyRead"). A copy that gets read while the recall runs is
 *   never deleted: the delete is conditional on is_read = false.
 * - Legal hold and minimum retention win: protected copies stay ("kept").
 * - A recipient copy is identified by Message-ID, inbound direction, the same From address
 *   and arrival after the message was sent, so mail that merely reuses the Message-ID is left alone.
 * Copies a recipient's mail app already downloaded (POP3, IMAP) or that their forwarding
 * rules sent elsewhere are beyond reach.
 */
import { and, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import type { RecallResult } from "../db/schema";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { publish } from "../platform/realtime";
import { permits, type MailboxContext } from "../auth/authz";
import { isProtected, protectionFor } from "./retention";
import { resolveRecipient } from "./ingest";
import { templateFolderIds } from "../org/provisioning";
import { composeMime, sendSystemMessage } from "./system-send";
import { formatForUser } from "../settings/preferences";

export const RECALL_WINDOW_MS = 24 * 3600_000;
const m = schema.messages;

/** `notify`: send people in the organization whose copy was removed, or who had already read it, a short note. */
export async function recallMessage(ctx: MailboxContext, messageId: string, actorUserId: string, opts: { notify?: boolean } = {}): Promise<RecallResult> {
  if (!permits(ctx.permission, "send")) throw new AppError("forbidden", "You cannot recall messages from this mailbox");
  const db = getDb();
  const sent = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, ctx.mailboxId)) });
  if (!sent) throw notFound("Message");
  const folder = await db.query.folders.findFirst({ where: eq(schema.folders.id, sent.folderId) });
  const inTemplates = templateFolderIds(await db.select({ id: schema.folders.id, parentId: schema.folders.parentId, kind: schema.folders.kind }).from(schema.folders).where(eq(schema.folders.mailboxId, ctx.mailboxId))).has(sent.folderId);
  // Before the Message-ID check: a message waiting in the Outbox doesn't have one yet.
  if (folder?.kind === "outbox" || sent.scheduledSendAt) throw new AppError("invalid_input", "This message hasn't been sent yet. Cancel the send instead.");
  if (sent.direction !== "outbound" || !sent.messageIdHeader || folder?.kind === "drafts" || inTemplates) {
    throw new AppError("invalid_input", "Only messages you sent can be recalled");
  }
  if (sent.recalledAt) throw new AppError("conflict", "This message has already been recalled");
  const sentAt = sent.sentAt ?? sent.receivedAt;
  if (Date.now() - sentAt.getTime() > RECALL_WINDOW_MS) throw new AppError("invalid_input", `Messages can only be recalled within ${RECALL_WINDOW_MS / 3600_000} hours of sending`);

  const sender = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, ctx.mailboxId) });
  if (!sender) throw notFound("Mailbox");
  const orgId = sender.orgId;

  // Recipients outside the organization.
  const recipients = [...new Set([...sent.toList, ...sent.ccList, ...sent.bccList].map((a) => a.address.toLowerCase()))];
  const outside: string[] = [];
  for (const address of recipients) {
    const target = await resolveRecipient(address, { senderOrgId: orgId });
    const ids = target?.mailboxIds ?? [];
    const orgs = ids.length ? await db.select({ orgId: schema.mailboxes.orgId }).from(schema.mailboxes).where(inArray(schema.mailboxes.id, ids)) : [];
    const inOrg = target?.stream ? target.stream.orgId === orgId : target?.group ? target.group.orgId === orgId : orgs.length > 0 && orgs.every((o) => o.orgId === orgId);
    if (!inOrg) outside.push(address);
  }

  // Delivered copies inside the organization.
  const copies = await db.select({ id: m.id, mailboxId: m.mailboxId, isRead: m.isRead, receivedAt: m.receivedAt, sizeBytes: m.sizeBytes, address: schema.mailboxes.address })
    .from(m).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, m.mailboxId))
    .where(and(
      eq(m.messageIdHeader, sent.messageIdHeader), eq(m.direction, "inbound"), eq(schema.mailboxes.orgId, orgId), ne(m.id, sent.id),
      sent.fromAddress ? eq(m.fromAddress, sent.fromAddress) : sql`false`,
      gte(m.receivedAt, new Date(sentAt.getTime() - 5 * 60_000)),
    ));

  const result: RecallResult = { recalled: [], alreadyRead: [], kept: [], outside };
  const protection = new Map<string, Awaited<ReturnType<typeof protectionFor>>>();
  const changed = new Map<string, string[]>();
  for (const c of copies) {
    if (c.isRead) { result.alreadyRead.push(c.address); continue; }
    if (!protection.has(c.mailboxId)) protection.set(c.mailboxId, await protectionFor(c.mailboxId));
    if (isProtected(protection.get(c.mailboxId)!, c.receivedAt)) { result.kept.push(c.address); continue; }
    const removed = await db.transaction(async (tx) => {
      const [row] = await tx.delete(m).where(and(eq(m.id, c.id), eq(m.isRead, false))).returning({ id: m.id });
      if (row) await tx.update(schema.mailboxes).set({ usedBytes: sql`greatest(0, ${schema.mailboxes.usedBytes} - ${c.sizeBytes})` }).where(eq(schema.mailboxes.id, c.mailboxId));
      return Boolean(row);
    });
    if (!removed) { result.alreadyRead.push(c.address); continue; } // read (or removed) meanwhile
    result.recalled.push(c.address);
    changed.set(c.mailboxId, [...(changed.get(c.mailboxId) ?? []), c.id]);
  }
  for (const k of ["recalled", "alreadyRead", "kept", "outside"] as const) result[k] = [...new Set(result[k])].sort();

  await db.update(m).set({ recalledAt: new Date(), recallResult: result }).where(eq(m.id, sent.id));
  await audit({ orgId, actorUserId, action: "mail.recall", targetType: "message", targetId: sent.id, meta: { ...result } });
  for (const [mailboxId, ids] of changed) await publish({ type: "mail.changed", mailboxId, messageIds: ids });
  await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: [sent.id] });
  const told = [...new Set([...result.recalled, ...result.alreadyRead])];
  if (opts.notify && told.length) {
    const subject = sent.subject || "(no subject)";
    const when = await formatForUser(actorUserId, sentAt);
    const raw = await composeMime({
      from: { name: sender.displayName, address: sender.address }, to: told.join(", "), subject: `Recalled: ${subject}`,
      text: [`${sender.displayName} recalled the message "${subject}" sent ${when}.`, "",
        ...(result.recalled.length ? ["If you hadn't opened it yet, it has been removed from your mailbox.", ""] : []), "This is an automatic notice."].join("\n"),
      headers: { "Auto-Submitted": "auto-generated" },
    });
    await sendSystemMessage(sender.id, raw, sender.address, told, { subject: `Recalled: ${subject}`, snippet: `Recall notice for ${subject}` }).catch((e: unknown) => console.error("[recall] notice failed", e));
  }
  return result;
}
