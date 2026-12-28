/**
 * Whether a message waiting in the Outbox (send later, a recurring send, undo-send delay) may still go out: not
 * when the person who sent it (or the mailbox's owner) has since been suspended or deleted, left the organization,
 * or lost the right to send from the mailbox (a delegate removed from a shared mailbox, or left with read access
 * only), nor when the mailbox was disabled. The send job then puts it back in Drafts (jobs/handlers.ts). The texts
 * are translated by client/apps/server-messages.ts FIXED.
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { livePermission, permits } from "../auth/authz";

export const SEND_SENDER_INACTIVE = "It wasn't sent because the account that sent it is suspended or deleted.";
export const SEND_SENDER_NO_ACCESS = "It wasn't sent because the person who sent it can no longer send from this mailbox.";

/** Why the message can't go out any more (one of the texts above), or null when it still may. */
export async function senderProblem(mailboxId: string, sentByUserId: string | null): Promise<string | null> {
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true, disabledAt: true } });
  if (!mb || mb.disabledAt) return SEND_SENDER_INACTIVE;
  const userId = sentByUserId ?? (await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")), columns: { userId: true } }))?.userId;
  if (!userId) return null; // a shared mailbox without an owner: whoever sent it is checked through sentByUserId
  const u = await db.query.users.findFirst({ where: eq(schema.users.id, userId), columns: { status: true } });
  if (!u || u.status !== "active") return SEND_SENDER_INACTIVE;
  const member = await db.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, mb.orgId), eq(schema.orgMembers.userId, userId)), columns: { status: true } });
  if (member && member.status !== "active") return SEND_SENDER_INACTIVE;
  // Still allowed to send from this mailbox, as at sending (auth/authz.ts requireMailbox with "send"): the owner,
  // or a delegate. Their access row is the membership that counts here, so someone who left keeps none.
  // Access the owner delegated counts only while it is live (owner active, delegation allowed: authz.ts delegationLive).
  const permission = await livePermission(userId, mailboxId);
  if (!permission || !permits(permission, "send")) return SEND_SENDER_NO_ACCESS;
  if (!member) return SEND_SENDER_NO_ACCESS; // not (or no longer) in the mailbox's organization
  return null;
}

export async function senderStillActive(mailboxId: string, sentByUserId: string | null): Promise<boolean> {
  return (await senderProblem(mailboxId, sentByUserId)) === null;
}
