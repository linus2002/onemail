/**
 * Shared mailboxes: assign a message to one of the mailbox's members and mark it handled,
 * so a team can see who is looking after what. Anyone who can organize the mailbox can
 * assign and mark handled; the assignee must have access to the mailbox and is notified.
 */
import { and, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { permits, type MailboxContext } from "../auth/authz";

const m = schema.messages;

/** People with access to the mailbox (for the assignee picker and names on messages). */
export async function mailboxMembers(mailboxId: string) {
  return getDb().select({ userId: schema.users.id, displayName: schema.users.displayName, email: schema.users.email })
    .from(schema.mailboxAccess).innerJoin(schema.users, eq(schema.users.id, schema.mailboxAccess.userId))
    .where(and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.users.status, "active")));
}

async function ownMessage(ctx: MailboxContext, messageId: string) {
  if (!permits(ctx.permission, "write")) throw new AppError("forbidden", "You can't organize this mailbox");
  const msg = await getDb().query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, ctx.mailboxId)) });
  if (!msg) throw notFound("Message");
  return msg;
}

export async function assignMessage(ctx: MailboxContext, actorUserId: string, messageId: string, assigneeUserId: string | null) {
  const msg = await ownMessage(ctx, messageId);
  const db = getDb();
  if (assigneeUserId) {
    const member = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, ctx.mailboxId), eq(schema.mailboxAccess.userId, assigneeUserId)) });
    if (!member) throw new AppError("invalid_input", "That person doesn't have access to this mailbox");
  }
  // Reassigning reopens it: the new person hasn't handled it yet.
  await db.update(m).set({ assignedUserId: assigneeUserId, ...(assigneeUserId !== msg.assignedUserId ? { handledByUserId: null, handledAt: null } : {}) }).where(eq(m.id, msg.id));
  if (assigneeUserId && assigneeUserId !== actorUserId && assigneeUserId !== msg.assignedUserId) {
    const actor = await db.query.users.findFirst({ where: eq(schema.users.id, actorUserId) });
    const title = `${actor?.displayName ?? "Someone"} assigned you "${msg.subject || "(no subject)"}" in ${ctx.displayName}`;
    await db.insert(schema.notifications).values({ userId: assigneeUserId, kind: "mail.assigned", title, body: ctx.address, link: null });
    await publish({ type: "notification", userId: assigneeUserId, title });
  }
  await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: [msg.id] });
  return { ok: true };
}

export async function setHandled(ctx: MailboxContext, actorUserId: string, messageId: string, handled: boolean) {
  const msg = await ownMessage(ctx, messageId);
  await getDb().update(m).set(handled ? { handledByUserId: actorUserId, handledAt: new Date() } : { handledByUserId: null, handledAt: null }).where(eq(m.id, msg.id));
  await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: [msg.id] });
  return { ok: true };
}

/** Display names for the assignee / handler ids shown in a list. */
export async function namesFor(userIds: string[]) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return {};
  const rows = await getDb().select({ id: schema.users.id, name: schema.users.displayName }).from(schema.users).where(inArray(schema.users.id, ids));
  return Object.fromEntries(rows.map((r) => [r.id, r.name]));
}
