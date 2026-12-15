/**
 * ToDo: assigning tasks to colleagues and repeating tasks.
 *  - The creator owns the task; an assignee (same organization) sees it, with its subtasks, in
 *    their list and can change the status of the task and of each subtask. Only the creator
 *    edits the rest, adds subtasks or deletes.
 *  - Completing a repeating task creates the next one, due one period later (reminder moved too).
 */
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { scheduleTaskReminder } from "./task-service";

type Task = typeof schema.tasks.$inferSelect;
export const TASK_REPEATS = ["daily", "weekdays", "weekly", "monthly", "yearly"] as const;
export type TaskRepeat = (typeof TASK_REPEATS)[number];

async function orgOf(userId: string) {
  return (await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) }))?.orgId ?? null;
}

/** A colleague's user id from their email (same organization only). */
export async function assigneeFor(ownerId: string, email: string | null | undefined): Promise<string | null> {
  if (!email) return null;
  const u = await getDb().query.users.findFirst({ where: eq(schema.users.email, email.trim().toLowerCase()) });
  // No organization on either side is not "the same organization".
  const ownerOrg = await orgOf(ownerId);
  if (!u || !ownerOrg || (await orgOf(u.id)) !== ownerOrg) throw new AppError("invalid_input", "Tasks can be assigned to people in your organization");
  return u.id;
}

export async function notifyAssignee(t: Task, actorId: string) {
  if (!t.assigneeUserId || t.assigneeUserId === actorId) return;
  const actor = await getDb().query.users.findFirst({ where: eq(schema.users.id, actorId) });
  const title = `${actor?.displayName ?? "Someone"} assigned you a task: ${t.title}`;
  await getDb().insert(schema.notifications).values({ userId: t.assigneeUserId, kind: "task.assigned", title, link: `todo:${t.id}` });
  await publish({ type: "notification", userId: t.assigneeUserId, title });
}

/** Subtasks of a task assigned to this person. */
const subtaskOfAssigned = (userId: string) => sql`${schema.tasks.parentId} in (select p.id from tasks p where p.assignee_user_id = ${userId})`;

/** The task with the viewer's role on it: owner (creator) or assignee (of it, or of the task it belongs to). */
export async function taskFor(userId: string, id: string): Promise<{ task: Task; role: "owner" | "assignee" }> {
  const t = await getDb().query.tasks.findFirst({ where: and(eq(schema.tasks.id, id), or(eq(schema.tasks.userId, userId), eq(schema.tasks.assigneeUserId, userId), subtaskOfAssigned(userId))) });
  if (!t) throw notFound("Task");
  return { task: t, role: t.userId === userId ? "owner" : "assignee" };
}

export function nextDue(from: Date, repeat: TaskRepeat): Date {
  const d = new Date(from);
  if (repeat === "daily") d.setUTCDate(d.getUTCDate() + 1);
  else if (repeat === "weekly") d.setUTCDate(d.getUTCDate() + 7);
  else if (repeat === "weekdays") { do d.setUTCDate(d.getUTCDate() + 1); while (d.getUTCDay() === 0 || d.getUTCDay() === 6); }
  else if (repeat === "monthly") {
    const day = d.getUTCDate();
    d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
    d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  } else d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d;
}

/** After a repeating task is completed: the next one (subtasks aren't copied). Returns it, or null. */
export async function spawnNext(t: Task): Promise<Task | null> {
  if (!t.repeat || t.parentId || !(TASK_REPEATS as readonly string[]).includes(t.repeat)) return null;
  const base = t.dueAt ?? new Date();
  const due = nextDue(base, t.repeat as TaskRepeat);
  const shift = due.getTime() - base.getTime();
  const { id: _i, createdAt: _c, updatedAt: _u, completedAt: _d, ...rest } = t;
  const [row] = await getDb().insert(schema.tasks).values({ ...rest, status: "open", dueAt: t.dueAt ? due : null, reminderAt: t.reminderAt ? new Date(t.reminderAt.getTime() + shift) : null }).returning();
  await scheduleTaskReminder(row!);
  return row!;
}

/** Tasks I created, tasks assigned to me, and their subtasks. */
export function visibleTasks(userId: string) {
  return or(eq(schema.tasks.userId, userId), and(eq(schema.tasks.assigneeUserId, userId), isNull(schema.tasks.parentId)), subtaskOfAssigned(userId));
}
