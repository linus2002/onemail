/**
 * ToDo reminders. One delayed job per (task, reminder time); the job is keyed by
 * the reminder timestamp, so changing or clearing the reminder turns older jobs
 * into no-ops, and completed tasks never remind. Delivery: in-app notification
 * (real-time via SSE), email, or both — per task.
 */
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { enqueue, type JobHandler } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { env } from "../env";
import { composeMime } from "../mail/system-send";
import { ingestRaw } from "../mail/ingest";
import { primaryMailbox } from "./calendar-service";
import { formatForUser } from "../settings/preferences";

type TaskRow = typeof schema.tasks.$inferSelect;

export async function scheduleTaskReminder(t: TaskRow): Promise<void> {
  if (!t.reminderAt || t.status === "completed") return;
  if (t.reminderAt.getTime() < Date.now() - 60_000) return; // in the past: nothing to schedule
  const at = t.reminderAt.toISOString();
  await enqueue("task.reminder", { taskId: t.id, reminderAt: at }, { runAt: new Date(Math.max(Date.now(), t.reminderAt.getTime())), dedupeKey: `task:${t.id}:${at}`, maxAttempts: 5 });
}

export const taskReminderJob: JobHandler = async (p) => {
  const db = getDb();
  const t = await db.query.tasks.findFirst({ where: eq(schema.tasks.id, String(p.taskId)) });
  // Skip if deleted, completed, or the reminder was changed/cleared after scheduling.
  if (!t || t.status === "completed" || t.reminderAt?.toISOString() !== p.reminderAt) return;
  const due = t.dueAt ? `Due ${await formatForUser(t.userId, t.dueAt, "full")}` : null; // in the person's own time zone
  if (t.reminderVia !== "email") {
    await db.insert(schema.notifications).values({ userId: t.userId, kind: "task.reminder", title: `Task reminder: ${t.title}`, body: due, link: `todo:${t.id}` });
    await publish({ type: "notification", userId: t.userId, title: `Task reminder: ${t.title}` });
  }
  if (t.reminderVia !== "notification") {
    const mb = await primaryMailbox(t.userId);
    if (mb) {
      const host = env().SMTP_HOSTNAME;
      const raw = await composeMime({
        from: `"ToDo" <todo@${host}>`, to: mb.address, subject: `Task reminder: ${t.title}`,
        text: [t.title, due ?? "", `List: ${t.list}`, `Priority: ${t.priority}`, t.notes ? `\n${t.notes}` : ""].filter(Boolean).join("\n"),
        headers: { "Auto-Submitted": "auto-generated" },
      });
      await ingestRaw(raw, { mailFrom: `todo@${host}`, rcptTo: [mb.address] }, { trustedLocal: true });
    }
  }
};

// ---------------------------------------------------------------- note reminders
export async function scheduleNoteReminder(n: { id: string; remindAt: Date | null }): Promise<void> {
  if (!n.remindAt || n.remindAt.getTime() < Date.now() - 60_000) return;
  const at = n.remindAt.toISOString();
  await enqueue("note.reminder", { noteId: n.id, remindAt: at }, { runAt: new Date(Math.max(Date.now(), n.remindAt.getTime())), dedupeKey: `note:${n.id}:${at}`, maxAttempts: 5 });
}

/** A note's reminder: notification and email (skipped if the note was deleted or the time changed). */
export const noteReminderJob: JobHandler = async (p) => {
  const db = getDb();
  const n = await db.query.notes.findFirst({ where: eq(schema.notes.id, String(p.noteId)) });
  if (!n || n.remindAt?.toISOString() !== p.remindAt) return;
  const title = `Note reminder: ${n.title || "(untitled note)"}`;
  await db.insert(schema.notifications).values({ userId: n.userId, kind: "note.reminder", title, body: n.text.slice(0, 200), link: null });
  await publish({ type: "notification", userId: n.userId, title });
  const mb = await primaryMailbox(n.userId);
  if (mb) {
    const host = env().SMTP_HOSTNAME;
    const raw = await composeMime({ from: `"Notes" <notes@${host}>`, to: mb.address, subject: title, text: n.text.slice(0, 20000), headers: { "Auto-Submitted": "auto-generated" } });
    await ingestRaw(raw, { mailFrom: `notes@${host}`, rcptTo: [mb.address] }, { trustedLocal: true });
  }
};
