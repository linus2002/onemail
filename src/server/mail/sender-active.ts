/**
 * Whether a message waiting in the Outbox (send later, a recurring send, undo-send delay) may still go out: not
 * when the person who sent it (or the mailbox's owner) has since been suspended or deleted, or the mailbox was
 * disabled. The send job then puts it back in Drafts (jobs/handlers.ts). The text is translated by
 * client/apps/server-messages.ts FIXED.
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db";

export const SEND_SENDER_INACTIVE = "It wasn't sent because the account that sent it is suspended or deleted.";

export async function senderStillActive(mailboxId: string, sentByUserId: string | null): Promise<boolean> {
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true, disabledAt: true } });
  if (!mb || mb.disabledAt) return false;
  const userId = sentByUserId ?? (await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")), columns: { userId: true } }))?.userId;
  if (!userId) return true; // a shared mailbox without an owner: whoever sent it is checked through sentByUserId
  const u = await db.query.users.findFirst({ where: eq(schema.users.id, userId), columns: { status: true } });
  if (!u || u.status !== "active") return false;
  const member = await db.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, mb.orgId), eq(schema.orgMembers.userId, userId)), columns: { status: true } });
  // Someone outside the organization (no membership here) is judged by their account alone.
  return !member || member.status === "active";
}
