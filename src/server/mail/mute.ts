/**
 * Mute a conversation: its messages leave the Inbox (archived, marked read) and new mail in it
 * does the same on arrival (mail/ingest.ts), so a busy thread stops interrupting. Mail sent to
 * this mailbox alone (only recipient, no Cc) still arrives normally: someone wants you in
 * particular. Unmuting stops that; messages already archived stay where they are.
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { permits, type MailboxContext } from "../auth/authz";
import { folderByKind } from "../org/provisioning";
import type { AddressJson } from "../db/schema";

const m = schema.messages;

export async function setMuted(ctx: MailboxContext, conversationId: string, muted: boolean) {
  if (!permits(ctx.permission, "write")) throw new AppError("forbidden", "You can't organize this mailbox");
  const db = getDb();
  const conv = await db.query.conversations.findFirst({ where: and(eq(schema.conversations.id, conversationId), eq(schema.conversations.mailboxId, ctx.mailboxId)) });
  if (!conv) throw notFound("Conversation");
  let changed: string[] = [];
  await db.transaction(async (tx) => {
    await tx.update(schema.conversations).set({ mutedAt: muted ? new Date() : null }).where(eq(schema.conversations.id, conv.id));
    if (muted) {
      const inbox = await folderByKind(tx, ctx.mailboxId, "inbox");
      const rows = await tx.update(m).set({ isArchived: true, isRead: true })
        .where(and(eq(m.mailboxId, ctx.mailboxId), eq(m.conversationId, conv.id), eq(m.folderId, inbox.id), eq(m.isArchived, false)))
        .returning({ id: m.id });
      changed = rows.map((x) => x.id);
    }
  });
  if (changed.length) await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: changed });
  return { muted, archived: changed.length };
}

export async function isMuted(conversationId: string | null): Promise<boolean> {
  if (!conversationId) return false;
  const c = await getDb().query.conversations.findFirst({ where: eq(schema.conversations.id, conversationId), columns: { mutedAt: true } });
  return Boolean(c?.mutedAt);
}

/** Whether a new message in a muted conversation should still reach the Inbox: it is to this mailbox alone. */
export function addressedOnlyTo(to: AddressJson[], cc: AddressJson[], mailboxAddresses: string[]): boolean {
  if (cc.length || to.length !== 1) return false;
  const only = to[0]!.address.toLowerCase();
  return mailboxAddresses.some((a) => a.toLowerCase() === only);
}
