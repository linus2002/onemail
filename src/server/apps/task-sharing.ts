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
import { regionFor } from "../settings/preferences";
import { fromWall, isValidTimeZone, wallOf } from "../../lib/time";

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

/**
 * The next due date of a repeating task, counted on the owner's calendar in `timeZone`: "weekdays" skips their
 * Saturday and Sunday (not UTC's), and the time of day stays the same across a daylight-saving change.
 */
export function nextDue(from: Date, repeat: TaskRepeat, timeZone = "UTC"): Date {
  const zone = isValidTimeZone(timeZone) ? timeZone : "UTC";
  const w = wallOf(from, zone);
  // The wall date as a UTC date, stepped by calendar days / months, then read back in the zone.
  const d = new Date(Date.UTC(w.y, w.mo - 1, w.d));
  if (repeat === "daily") d.setUTCDate(d.getUTCDate() + 1);
  else if (repeat === "weekly") d.setUTCDate(d.getUTCDate() + 7);
  else if (repeat === "weekdays") { do d.setUTCDate(d.getUTCDate() + 1); while (d.getUTCDay() === 0 || d.getUTCDay() === 6); }
  else if (repeat === "monthly") {
    const day = d.getUTCDate();
    d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
    d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  } else {
    const day = d.getUTCDate();
    d.setUTCDate(1); d.setUTCFullYear(d.getUTCFullYear() + 1);
    d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate())); // 29 February → 28th
  }
  return fromWall(zone, d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), w.h, w.mi, w.s);
}

/**
 * After a repeating task is completed: the next one (subtasks aren't copied). Returns it, or null. Once only: the
 * task remembers the one it created, so reopening and completing it again doesn't line up another while that one
 * is still there. Dates are counted in the owner's time zone.
 */
export async function spawnNext(t: Task): Promise<Task | null> {
  if (!t.repeat || t.parentId || !(TASK_REPEATS as readonly string[]).includes(t.repeat)) return null;
  const zone = (await regionFor(t.userId)).timeZone;
  const row = await getDb().transaction(async (tx) => {
    // Locked, so two completions at the same moment can't both create one.
    const [cur] = await tx.select().from(schema.tasks).where(eq(schema.tasks.id, t.id)).for("update");
    if (!cur) return null;
    if (cur.nextTaskId && (await tx.select({ id: schema.tasks.id }).from(schema.tasks).where(eq(schema.tasks.id, cur.nextTaskId))).length) return null;
    const base = cur.dueAt ?? new Date();
    const due = nextDue(base, cur.repeat as TaskRepeat, zone);
    const shift = due.getTime() - base.getTime();
    const { id: _i, createdAt: _c, updatedAt: _u, completedAt: _d, nextTaskId: _n, ...rest } = cur;
    const [next] = await tx.insert(schema.tasks).values({ ...rest, status: "open", dueAt: cur.dueAt ? due : null, reminderAt: cur.reminderAt ? new Date(cur.reminderAt.getTime() + shift) : null }).returning();
    await tx.update(schema.tasks).set({ nextTaskId: next!.id }).where(eq(schema.tasks.id, cur.id));
    return next!;
  });
  if (row) await scheduleTaskReminder(row);
  return row;
}

/** Tasks I created, tasks assigned to me, and their subtasks. */
export function visibleTasks(userId: string) {
  return or(eq(schema.tasks.userId, userId), and(eq(schema.tasks.assigneeUserId, userId), isNull(schema.tasks.parentId)), subtaskOfAssigned(userId));
}
