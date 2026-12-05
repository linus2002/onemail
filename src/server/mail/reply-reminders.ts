/**
 * "Remind me if no reply": on a sent (or about to be sent) message, the person picks a time.
 * Then a job checks whether anyone answered: an inbound message in the same mailbox that
 * replies to it (In-Reply-To / References) or joins its conversation, arrived after it was
 * sent, and isn't an automatic reply (Auto-Submitted, e.g. vacation replies). If nobody did,
 * the person is notified and the message gets the Follow-up flag (unless it has a flag).
 *
 * One reminder per message; setting it again moves it. Jobs carry the time they were made
 * for, so a moved reminder's old job does nothing. Undoing a send removes the reminder.
 */
import { and, eq, gt, inArray, or, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { enqueue } from "../platform/jobs";
import { publish } from "../platform/realtime";
import type { MailboxContext } from "../auth/authz";
import { permits } from "../auth/authz";

const m = schema.messages;
const r = schema.replyReminders;
export const REPLY_REMINDER_QUEUE = "mail.reply_reminder";
const MAX_AHEAD_MS = 366 * 86400_000;

export type ReplyReminder = { remindAt: string; status: string };

export async function reminderFor(messageId: string): Promise<ReplyReminder | null> {
  const row = await getDb().query.replyReminders.findFirst({ where: eq(r.messageId, messageId) });
  return row ? { remindAt: row.remindAt.toISOString(), status: row.status } : null;
}

export async function setReplyReminder(ctx: MailboxContext, userId: string, messageId: string, at: Date): Promise<ReplyReminder> {
  if (!permits(ctx.permission, "write")) throw new AppError("forbidden", "You can't organize this mailbox");
  if (Number.isNaN(at.getTime()) || at.getTime() < Date.now() + 60_000) throw new AppError("invalid_input", "Pick a time in the future");
  if (at.getTime() > Date.now() + MAX_AHEAD_MS) throw new AppError("invalid_input", "Pick a time within a year");
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, ctx.mailboxId)), columns: { id: true, direction: true } });
  if (!msg) throw notFound("Message");
  if (msg.direction !== "outbound") throw new AppError("invalid_input", "Reply reminders are for mail you send");
  await db.transaction(async (tx) => {
    const [row] = await tx.insert(r).values({ mailboxId: ctx.mailboxId, messageId, userId, remindAt: at })
      .onConflictDoUpdate({ target: r.messageId, set: { userId, remindAt: at, status: "pending" } }).returning({ id: r.id });
    await enqueue(REPLY_REMINDER_QUEUE, { id: row!.id, at: at.getTime() }, { tx, runAt: at, dedupeKey: `${row!.id}:${at.getTime()}` });
  });
  return { remindAt: at.toISOString(), status: "pending" };
}

export async function clearReplyReminder(ctx: MailboxContext, messageId: string) {
  if (!permits(ctx.permission, "write")) throw new AppError("forbidden", "You can't organize this mailbox");
  await getDb().delete(r).where(and(eq(r.messageId, messageId), eq(r.mailboxId, ctx.mailboxId)));
}

/** True when a human answered `msg` in its mailbox after it was sent. */
export async function hasReply(msg: { id: string; mailboxId: string; messageIdHeader: string | null; conversationId: string | null; sentAt: Date | null; receivedAt: Date }) {
  const since = msg.sentAt ?? msg.receivedAt;
  const links = [
    ...(msg.messageIdHeader ? [eq(m.inReplyTo, msg.messageIdHeader), sql`${m.references} ? ${msg.messageIdHeader}`] : []),
    ...(msg.conversationId ? [eq(m.conversationId, msg.conversationId)] : []),
  ];
  if (!links.length) return false;
  const rows = await getDb().select({ headers: m.headers }).from(m)
    .where(and(eq(m.mailboxId, msg.mailboxId), eq(m.direction, "inbound"), gt(m.receivedAt, since), or(...links)))
    .limit(50);
  return rows.some((x) => {
    const auto = (x.headers ?? []).find(([k]) => k.toLowerCase() === "auto-submitted")?.[1].replace(/^[^:]*:\s*/, "").trim().toLowerCase();
    return !auto || auto.startsWith("no");
  });
}

export async function replyReminderJob(p: Record<string, unknown>) {
  const db = getDb();
  const rem = await db.query.replyReminders.findFirst({ where: eq(r.id, String(p.id)) });
  if (!rem || rem.status !== "pending" || rem.remindAt.getTime() !== Number(p.at)) return; // removed, done or moved
  const msg = await db.query.messages.findFirst({ where: eq(m.id, rem.messageId) });
  if (!msg) return;
  if (msg.scheduledSendAt) {
    // Not sent yet (scheduled later than the reminder): check again an hour after it goes out.
    const at = new Date(Math.max(msg.scheduledSendAt.getTime(), Date.now()) + 3600_000);
    await db.transaction(async (tx) => {
      await tx.update(r).set({ remindAt: at }).where(eq(r.id, rem.id));
      await enqueue(REPLY_REMINDER_QUEUE, { id: rem.id, at: at.getTime() }, { tx, runAt: at, dedupeKey: `${rem.id}:${at.getTime()}` });
    });
    return;
  }
  if (await hasReply(msg)) { await db.update(r).set({ status: "replied" }).where(eq(r.id, rem.id)); return; }

  await db.update(r).set({ status: "reminded" }).where(eq(r.id, rem.id));
  // Only if they can still see the mailbox.
  const access = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, msg.mailboxId), eq(schema.mailboxAccess.userId, rem.userId)) });
  if (!access) return;
  if (msg.flag === "none") {
    await db.update(m).set({ flag: "followup" }).where(and(eq(m.id, msg.id), eq(m.flag, "none")));
    await publish({ type: "mail.changed", mailboxId: msg.mailboxId, messageIds: [msg.id] });
  }
  const to = [...msg.toList, ...msg.ccList].map((a) => a.name || a.address).slice(0, 5).join(", ");
  const title = `No reply yet: "${(msg.subject || "(no subject)").slice(0, 150)}"`;
  await db.insert(schema.notifications).values({ userId: rem.userId, kind: "mail.reply_reminder", title, body: to ? `Sent to ${to}` : null, link: `message:${msg.mailboxId}:${msg.id}` });
  await publish({ type: "notification", userId: rem.userId, title });
}

/** Undo send / cancel scheduled send: the message is a draft again, so its reminder goes. */
export async function dropRemindersFor(messageIds: string[]) {
  if (messageIds.length) await getDb().delete(r).where(inArray(r.messageId, messageIds));
}
