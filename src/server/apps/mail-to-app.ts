/**
 * Email → ToDo task / Notes note. Used by the reader's "Add to ToDo" / "Add as note" and by
 * the incoming filter actions "Add a task" / "Save as a note" (job mail.to_app).
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { sanitizeEmailHtml, htmlToText } from "../mail/sanitize";
import type { JobHandler } from "../platform/jobs";
import { scheduleTaskReminder } from "./task-service";

type Msg = typeof schema.messages.$inferSelect;

export async function messageToTask(userId: string, msg: Msg, opts: { dueInDays?: number; remindInHours?: number } = {}) {
  const now = Date.now();
  const [row] = await getDb().insert(schema.tasks).values({
    userId, title: msg.subject || "(no subject)", sourceMessageId: msg.id,
    notes: `From: ${msg.fromName ?? ""} <${msg.fromAddress ?? ""}>\n\n${(msg.textBody ?? "").slice(0, 5000)}`,
    ...(opts.dueInDays !== undefined ? { dueAt: new Date(now + opts.dueInDays * 86400_000) } : {}),
    ...(opts.remindInHours ? { reminderAt: new Date(now + opts.remindInHours * 3600_000) } : {}),
  }).returning();
  await scheduleTaskReminder(row!);
  return row!;
}

export async function messageToNote(userId: string, msg: Msg) {
  const raw = msg.htmlBody ?? `<p>${(msg.textBody ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</p>`;
  const html = sanitizeEmailHtml(raw, { allowRemoteImages: true }).html;
  const [row] = await getDb().insert(schema.notes).values({ userId, title: msg.subject || "(no subject)", sourceMessageId: msg.id, html, text: htmlToText(html).slice(0, 200_000) }).returning();
  return row!;
}

/** Filter actions: runs after delivery for the mailbox owner (mailboxes without one are skipped). */
export const mailToAppJob: JobHandler = async (p) => {
  const db = getDb();
  const mailboxId = String(p.mailboxId), messageId = String(p.messageId);
  const msg = await db.query.messages.findFirst({ where: and(eq(schema.messages.id, messageId), eq(schema.messages.mailboxId, mailboxId)) });
  const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
  if (!msg || !owner) return;
  const tasks = Array.isArray(p.tasks) ? (p.tasks as { dueInDays?: number; remindInHours?: number }[]) : [];
  for (const t of tasks.slice(0, 5)) await messageToTask(owner.userId, msg, t);
  if (p.note) await messageToNote(owner.userId, msg);
};
