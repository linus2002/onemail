/**
 * Group spaces: a Streams group's shared tasks, events and notes, next to its posts.
 *
 * - Only current members of the group see or change anything, and only while they are active members of the
 *   group's organization (strict org isolation). Leaving the group (or the organization) ends access at once:
 *   every request checks membership; nothing is copied to members. Non-members get "X not found", so items of
 *   other groups can't be probed.
 * - Any member creates and edits tasks and notes, comments on tasks and answers events. The author of an item or a
 *   group moderator deletes it; an event's time and details are changed by its author or a moderator.
 * - Tasks are assigned to one or more members: they are notified and see the task in their ToDo ("Group tasks").
 * - Events repeat like calendar events (recurrence.ts) and download as .ics (formats.ts); each member answers
 *   going / maybe / not going, and sees the group's events in their Calendar, which they can turn off per group.
 * - Notes are saved with the same conflict guard as personal notes: a save names the version it was based on and
 *   the check and the write are one statement, so a change saved meanwhile is never overwritten unknowingly.
 * - Creating, assigning, finishing and deleting post a short activity entry in the group's feed (stream_posts with
 *   `activity`), shown in each reader's language. Changes publish "stream.changed", like posts.
 * - Creation and comments are rate limited per person.
 */
import { and, asc, desc, eq, gte, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import type { StreamActivity } from "../db/schema";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { SlidingWindow } from "../platform/rate-limit";
import { sanitizeEmailHtml, htmlToText } from "../mail/sanitize";
import { isValidTimeZone } from "../../lib/time";
import { expand, occurrenceZone, parseRRule, safeRRule } from "./recurrence";
import { toIcs } from "./formats";
import type { RouteRegistrar } from "../api/router";

const T = schema.streamTasks, TA = schema.streamTaskAssignees, TC = schema.streamTaskComments;
const E = schema.streamEvents, R = schema.streamEventRsvps, N = schema.streamNotes;
const uuid = z.string().uuid();

// ---------------------------------------------------------------- access
export type SpaceAccess = { role: "moderator" | "member"; groupName: string; groupColor: string; orgId: string };

/** The person's place in the group: a current member, and an active member of the group's organization. */
export async function spaceAccess(userId: string, groupId: string, what = "Group"): Promise<SpaceAccess> {
  const [row] = await getDb().select({ role: schema.streamMembers.role, groupName: schema.streamGroups.name, groupColor: schema.streamGroups.color, orgId: schema.streamGroups.orgId })
    .from(schema.streamMembers)
    .innerJoin(schema.streamGroups, eq(schema.streamGroups.id, schema.streamMembers.groupId))
    .innerJoin(schema.orgMembers, and(eq(schema.orgMembers.userId, schema.streamMembers.userId), eq(schema.orgMembers.orgId, schema.streamGroups.orgId), eq(schema.orgMembers.status, "active")))
    .where(and(eq(schema.streamMembers.groupId, groupId), eq(schema.streamMembers.userId, userId))).limit(1);
  if (!row) throw notFound(what);
  return row;
}

/** Ids of the group's current members (active in its organization), out of `ids`. */
async function currentMembers(groupId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await getDb().select({ id: schema.streamMembers.userId }).from(schema.streamMembers)
    .innerJoin(schema.streamGroups, eq(schema.streamGroups.id, schema.streamMembers.groupId))
    .innerJoin(schema.orgMembers, and(eq(schema.orgMembers.userId, schema.streamMembers.userId), eq(schema.orgMembers.orgId, schema.streamGroups.orgId), eq(schema.orgMembers.status, "active")))
    .where(and(eq(schema.streamMembers.groupId, groupId), inArray(schema.streamMembers.userId, [...new Set(ids)])));
  return rows.map((r) => r.id);
}

/** Groups the person can open (member, and active in the group's organization). */
async function myGroups(userId: string) {
  return getDb().select({ groupId: schema.streamGroups.id, name: schema.streamGroups.name, color: schema.streamGroups.color, role: schema.streamMembers.role })
    .from(schema.streamMembers)
    .innerJoin(schema.streamGroups, eq(schema.streamGroups.id, schema.streamMembers.groupId))
    .innerJoin(schema.orgMembers, and(eq(schema.orgMembers.userId, schema.streamMembers.userId), eq(schema.orgMembers.orgId, schema.streamGroups.orgId), eq(schema.orgMembers.status, "active")))
    .where(eq(schema.streamMembers.userId, userId)).orderBy(schema.streamGroups.name);
}

const canRemove = (a: SpaceAccess, authorId: string | null, userId: string) => authorId === userId || a.role === "moderator";

// ---------------------------------------------------------------- shared helpers
const creations = new SlidingWindow(60_000);
const CREATIONS_PER_MINUTE = 30;
function rateLimit(userId: string) {
  if (!creations.take(userId, CREATIONS_PER_MINUTE)) throw new AppError("rate_limited", "You're doing that too often. Wait a moment and try again.");
}

const changed = (groupId: string, tx?: DBOrTx) => publish({ type: "stream.changed", groupId }, tx);

async function notify(tx: DBOrTx, userIds: string[], title: string, body: string | null, link: string) {
  const unique = [...new Set(userIds)];
  if (!unique.length) return;
  await tx.insert(schema.notifications).values(unique.map((userId) => ({ userId, kind: "stream", title, body, link })));
  for (const userId of unique) await publish({ type: "notification", userId, title }, tx);
}

/** A short entry in the group's feed. */
async function activity(tx: DBOrTx, groupId: string, userId: string, a: StreamActivity) {
  await tx.insert(schema.streamPosts).values({ groupId, authorId: userId, text: "", html: "", activity: { ...a, title: a.title.slice(0, 200) } });
}

async function nameOf(userId: string, tx: DBOrTx = getDb()) {
  return (await tx.query.users.findFirst({ where: eq(schema.users.id, userId) }))?.displayName ?? "Someone";
}

async function peopleById(ids: (string | null)[]) {
  const list = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  const rows = list.length ? await getDb().select({ id: schema.users.id, name: schema.users.displayName, email: schema.users.email }).from(schema.users).where(inArray(schema.users.id, list)) : [];
  return new Map(rows.map((r) => [r.id, r]));
}

// ================================================================ tasks
const PRIORITIES = ["high", "medium", "low", "none"] as const;
const STATUSES = ["open", "in_progress", "done"] as const;
const taskFields = z.object({
  title: z.string().trim().min(1, "Give the task a title").max(500),
  notes: z.string().max(20_000),
  priority: z.enum(PRIORITIES),
  status: z.enum(STATUSES),
  dueAt: z.coerce.date().nullable(),
  assignees: z.array(uuid).max(50),
});
export type GroupTaskInput = Partial<Omit<z.input<typeof taskFields>, "dueAt">> & { title: string; dueAt?: string | Date | null };
type TaskRow = typeof T.$inferSelect;

async function viewTasks(userId: string, rows: TaskRow[], access: Map<string, SpaceAccess>) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const [assigned, counts] = await Promise.all([
    getDb().select({ taskId: TA.taskId, userId: TA.userId, name: schema.users.displayName, email: schema.users.email }).from(TA)
      .innerJoin(schema.users, eq(schema.users.id, TA.userId)).where(inArray(TA.taskId, ids)).orderBy(schema.users.displayName),
    getDb().select({ taskId: TC.taskId, n: sql<number>`count(*)::int` }).from(TC).where(inArray(TC.taskId, ids)).groupBy(TC.taskId),
  ]);
  // Assignees who left the group no longer show (their assignment is ended when they leave).
  const members = new Map<string, Set<string>>();
  for (const g of new Set(rows.map((r) => r.groupId))) members.set(g, new Set(await currentMembers(g, assigned.filter((a) => rows.some((r) => r.id === a.taskId && r.groupId === g)).map((a) => a.userId))));
  const people = await peopleById(rows.map((r) => r.createdBy));
  return rows.map((r) => {
    const a = access.get(r.groupId)!;
    return {
      ...r, groupName: a.groupName, groupColor: a.groupColor,
      createdByName: r.createdBy ? people.get(r.createdBy)?.name ?? null : null,
      assignees: assigned.filter((x) => x.taskId === r.id && members.get(r.groupId)?.has(x.userId)).map(({ taskId: _t, ...x }) => x),
      commentCount: counts.find((c) => c.taskId === r.id)?.n ?? 0,
      canDelete: canRemove(a, r.createdBy, userId),
    };
  });
}

export async function listGroupTasks(userId: string, groupId: string) {
  const a = await spaceAccess(userId, groupId);
  const rows = await getDb().select().from(T).where(eq(T.groupId, groupId))
    .orderBy(sql`case ${T.status} when 'done' then 1 else 0 end`, sql`${T.dueAt} asc nulls last`, desc(T.createdAt)).limit(1000);
  return viewTasks(userId, rows, new Map([[groupId, a]]));
}

/** Open group tasks assigned to the person, in groups they are still in (ToDo → Group tasks). */
export async function myGroupTasks(userId: string) {
  const groups = await myGroups(userId);
  if (!groups.length) return [];
  const rows = await getDb().select({ t: T }).from(T).innerJoin(TA, and(eq(TA.taskId, T.id), eq(TA.userId, userId)))
    .where(inArray(T.groupId, groups.map((g) => g.groupId)))
    .orderBy(sql`case ${T.status} when 'done' then 1 else 0 end`, sql`${T.dueAt} asc nulls last`, desc(T.createdAt)).limit(1000);
  const access = new Map(groups.map((g) => [g.groupId, { role: g.role, groupName: g.name, groupColor: g.color, orgId: "" } as SpaceAccess]));
  return viewTasks(userId, rows.map((r) => r.t), access);
}

async function taskFor(userId: string, taskId: string) {
  const task = await getDb().query.streamTasks.findFirst({ where: eq(T.id, taskId) });
  if (!task) throw notFound("Task");
  const access = await spaceAccess(userId, task.groupId, "Task");
  return { task, access };
}

async function setAssignees(tx: DBOrTx, task: TaskRow, ids: string[], byUserId: string, groupName: string) {
  const valid = await currentMembers(task.groupId, ids);
  if (valid.length !== new Set(ids).size) throw new AppError("invalid_input", "Tasks can only be assigned to members of the group");
  const before = (await tx.select({ id: TA.userId }).from(TA).where(eq(TA.taskId, task.id))).map((r) => r.id);
  const added = valid.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !valid.includes(id));
  if (removed.length) await tx.delete(TA).where(and(eq(TA.taskId, task.id), inArray(TA.userId, removed)));
  if (added.length) await tx.insert(TA).values(added.map((userId) => ({ taskId: task.id, userId }))).onConflictDoNothing();
  const me = await nameOf(byUserId, tx);
  await notify(tx, added.filter((id) => id !== byUserId), `${me} assigned you "${task.title.slice(0, 100)}" in "${groupName}"`, task.notes.slice(0, 140) || null, `todo:${task.id}`);
  return added;
}

export async function createGroupTask(userId: string, groupId: string, input: GroupTaskInput) {
  const a = await spaceAccess(userId, groupId);
  const v = taskFields.partial({ notes: true, priority: true, status: true, dueAt: true, assignees: true }).parse(input);
  rateLimit(userId);
  return getDb().transaction(async (tx) => {
    const status = v.status ?? "open";
    const [task] = await tx.insert(T).values({ groupId, createdBy: userId, title: v.title, notes: v.notes ?? "", priority: v.priority ?? "none", status, dueAt: v.dueAt ?? null, completedAt: status === "done" ? new Date() : null }).returning();
    await setAssignees(tx, task!, v.assignees ?? [], userId, a.groupName);
    await activity(tx, groupId, userId, { kind: "task", action: "created", id: task!.id, title: task!.title });
    await changed(groupId, tx);
    return task!;
  });
}

export async function updateGroupTask(userId: string, taskId: string, input: Partial<GroupTaskInput>) {
  const { task, access } = await taskFor(userId, taskId);
  const v = taskFields.partial().parse(input);
  const { assignees, ...fields } = v;
  return getDb().transaction(async (tx) => {
    const patch: Partial<typeof T.$inferInsert> = { ...fields, updatedAt: new Date() };
    if (fields.status && fields.status !== task.status) patch.completedAt = fields.status === "done" ? new Date() : null;
    const [row] = await tx.update(T).set(patch).where(eq(T.id, task.id)).returning();
    if (!row) throw notFound("Task");
    const added = assignees ? await setAssignees(tx, row, assignees, userId, access.groupName) : [];
    if (fields.status && fields.status !== task.status) await activity(tx, task.groupId, userId, { kind: "task", action: "status", id: task.id, title: row.title, status: fields.status });
    else if (added.length) await activity(tx, task.groupId, userId, { kind: "task", action: "assigned", id: task.id, title: row.title });
    await changed(task.groupId, tx);
    return row;
  });
}

export async function deleteGroupTask(userId: string, taskId: string) {
  const { task, access } = await taskFor(userId, taskId);
  if (!canRemove(access, task.createdBy, userId)) throw new AppError("forbidden", "Only the person who added it or a moderator can delete this");
  await getDb().transaction(async (tx) => {
    await tx.delete(T).where(eq(T.id, task.id));
    await activity(tx, task.groupId, userId, { kind: "task", action: "deleted", id: task.id, title: task.title });
    await changed(task.groupId, tx);
  });
}

export async function taskComments(userId: string, taskId: string) {
  const { task, access } = await taskFor(userId, taskId);
  const rows = await getDb().select({ c: TC, authorName: schema.users.displayName }).from(TC).leftJoin(schema.users, eq(schema.users.id, TC.authorId))
    .where(eq(TC.taskId, task.id)).orderBy(asc(TC.createdAt)).limit(500);
  return rows.map((r) => ({ ...r.c, authorName: r.authorName, mine: r.c.authorId === userId, canDelete: canRemove(access, r.c.authorId, userId) }));
}

export async function addTaskComment(userId: string, taskId: string, text: string) {
  const { task, access } = await taskFor(userId, taskId);
  const clean = z.string().trim().min(1, "Write a comment").max(10_000).parse(text);
  rateLimit(userId);
  return getDb().transaction(async (tx) => {
    const [c] = await tx.insert(TC).values({ taskId: task.id, authorId: userId, text: clean }).returning();
    const assignees = (await tx.select({ id: TA.userId }).from(TA).where(eq(TA.taskId, task.id))).map((r) => r.id);
    const recipients = await currentMembers(task.groupId, [...assignees, ...(task.createdBy ? [task.createdBy] : [])].filter((id) => id !== userId));
    await notify(tx, recipients, `${await nameOf(userId, tx)} commented on "${task.title.slice(0, 100)}" in "${access.groupName}"`, clean.slice(0, 140), `streams:${task.groupId}`);
    await changed(task.groupId, tx);
    return c!;
  });
}

export async function deleteTaskComment(userId: string, commentId: string) {
  const c = await getDb().query.streamTaskComments.findFirst({ where: eq(TC.id, commentId) });
  if (!c) throw notFound("Comment");
  const { task, access } = await taskFor(userId, c.taskId).catch(() => { throw notFound("Comment"); });
  if (!canRemove(access, c.authorId, userId)) throw new AppError("forbidden", "Only the author or a moderator can delete this comment");
  await getDb().delete(TC).where(eq(TC.id, c.id));
  await changed(task.groupId);
}

// ================================================================ events
const rruleSchema = z.string().max(500).nullable().refine((v) => { if (!v) return true; try { parseRRule(v); return true; } catch { return false; } }, "Invalid recurrence rule");
const eventFields = z.object({
  title: z.string().trim().min(1, "Title is required").max(500),
  description: z.string().max(20_000).default(""),
  location: z.string().max(500).default(""),
  startsAt: z.coerce.date(),
  endsAt: z.coerce.date(),
  allDay: z.boolean().default(false),
  timezone: z.string().max(64).refine(isValidTimeZone, "Unknown time zone").default("UTC"),
  rrule: rruleSchema.default(null),
});
export type GroupEventInput = z.input<typeof eventFields>;
type EventRow = typeof E.$inferSelect;
const checkEvent = (e: { startsAt: Date; endsAt: Date }) => { if (e.endsAt < e.startsAt) throw new AppError("invalid_input", "End must be after start"); };

/** Occurrences of a group event between `from` and `to` (at most `max`). */
function occurrences(e: EventRow, from: Date, to: Date, max = 500): Date[] {
  const dur = e.endsAt.getTime() - e.startsAt.getTime();
  const rule = safeRRule(e.rrule);
  if (rule) return expand(e.startsAt, rule, from, to, dur, e.exdates, max, occurrenceZone(e));
  return e.startsAt < to && e.endsAt.getTime() >= from.getTime() ? [e.startsAt] : [];
}

async function rsvpsOf(eventIds: string[], groupId: string) {
  if (!eventIds.length) return [];
  const rows = await getDb().select({ eventId: R.eventId, userId: R.userId, status: R.status, name: schema.users.displayName }).from(R)
    .innerJoin(schema.users, eq(schema.users.id, R.userId)).where(inArray(R.eventId, eventIds)).orderBy(schema.users.displayName);
  const members = new Set(await currentMembers(groupId, rows.map((r) => r.userId)));
  return rows.filter((r) => members.has(r.userId));
}

/** The group's events: each series with its next occurrence (or last, once over), answers and what the person may do. */
export async function listGroupEvents(userId: string, groupId: string, now = new Date()) {
  const a = await spaceAccess(userId, groupId);
  const rows = await getDb().select().from(E).where(eq(E.groupId, groupId)).orderBy(desc(E.startsAt)).limit(1000);
  const answers = await rsvpsOf(rows.map((r) => r.id), groupId);
  const people = await peopleById(rows.map((r) => r.createdBy));
  const horizon = new Date(now.getTime() + 5 * 366 * 86400_000);
  return rows.map((e) => {
    const dur = e.endsAt.getTime() - e.startsAt.getTime();
    const next = occurrences(e, now, horizon, 1)[0] ?? null;
    const mine = answers.filter((r) => r.eventId === e.id);
    return {
      ...e, groupName: a.groupName, groupColor: a.groupColor, createdByName: e.createdBy ? people.get(e.createdBy)?.name ?? null : null,
      next: next ? { startsAt: next.toISOString(), endsAt: new Date(next.getTime() + dur).toISOString() } : null,
      rsvps: mine.map(({ eventId: _e, ...r }) => r), myRsvp: mine.find((r) => r.userId === userId)?.status ?? null,
      canEdit: canRemove(a, e.createdBy, userId),
    };
  }).sort((x, y) => (x.next && y.next ? x.next.startsAt.localeCompare(y.next.startsAt) : x.next ? -1 : y.next ? 1 : y.startsAt.getTime() - x.startsAt.getTime()));
}

async function eventFor(userId: string, eventId: string) {
  const event = await getDb().query.streamEvents.findFirst({ where: eq(E.id, eventId) });
  if (!event) throw notFound("Event");
  const access = await spaceAccess(userId, event.groupId, "Event");
  return { event, access };
}

export async function createGroupEvent(userId: string, groupId: string, input: GroupEventInput) {
  await spaceAccess(userId, groupId);
  const v = eventFields.parse(input);
  checkEvent(v);
  rateLimit(userId);
  return getDb().transaction(async (tx) => {
    const [row] = await tx.insert(E).values({ ...v, groupId, createdBy: userId, uid: `${crypto.randomUUID()}@bishnoi-streams` }).returning();
    await activity(tx, groupId, userId, { kind: "event", action: "created", id: row!.id, title: row!.title });
    await changed(groupId, tx);
    return row!;
  });
}

export async function updateGroupEvent(userId: string, eventId: string, input: Partial<GroupEventInput>) {
  const { event, access } = await eventFor(userId, eventId);
  if (!canRemove(access, event.createdBy, userId)) throw new AppError("forbidden", "Only the person who added this event or a moderator can change it");
  const v = eventFields.partial().parse(input);
  const next = { startsAt: v.startsAt ?? event.startsAt, endsAt: v.endsAt ?? event.endsAt };
  checkEvent(next);
  // Defaults of the full schema don't apply to a partial change: only what was sent changes.
  const sent = Object.fromEntries(Object.entries(v).filter(([k]) => input[k as keyof GroupEventInput] !== undefined));
  return getDb().transaction(async (tx) => {
    const [row] = await tx.update(E).set({ ...sent, updatedAt: new Date() }).where(eq(E.id, event.id)).returning();
    await activity(tx, event.groupId, userId, { kind: "event", action: "changed", id: event.id, title: row!.title });
    await changed(event.groupId, tx);
    return row!;
  });
}

export async function deleteGroupEvent(userId: string, eventId: string) {
  const { event, access } = await eventFor(userId, eventId);
  if (!canRemove(access, event.createdBy, userId)) throw new AppError("forbidden", "Only the person who added it or a moderator can delete this");
  await getDb().transaction(async (tx) => {
    await tx.delete(E).where(eq(E.id, event.id));
    await activity(tx, event.groupId, userId, { kind: "event", action: "deleted", id: event.id, title: event.title });
    await changed(event.groupId, tx);
  });
}

export async function rsvpGroupEvent(userId: string, eventId: string, status: "accepted" | "tentative" | "declined" | null) {
  const { event } = await eventFor(userId, eventId);
  if (status) await getDb().insert(R).values({ eventId: event.id, userId, status }).onConflictDoUpdate({ target: [R.eventId, R.userId], set: { status, updatedAt: new Date() } });
  else await getDb().delete(R).where(and(eq(R.eventId, event.id), eq(R.userId, userId)));
  await changed(event.groupId);
  return { status };
}

/** The group events of the person's groups between `from` and `to`, for the Calendar overlay, and the groups with their on/off state. */
export async function groupCalendarOverlay(userId: string, from: Date, to: Date) {
  const groups = await myGroups(userId);
  if (!groups.length) return { groups: [], events: [] };
  const hidden = new Set((await getDb().select({ id: schema.streamCalendarHidden.groupId }).from(schema.streamCalendarHidden).where(eq(schema.streamCalendarHidden.userId, userId))).map((r) => r.id));
  const shown = groups.filter((g) => !hidden.has(g.groupId));
  const rows = shown.length ? await getDb().select().from(E).where(and(inArray(E.groupId, shown.map((g) => g.groupId)),
    or(isNotNull(E.rrule), and(lt(E.startsAt, to), gte(E.endsAt, from))))).limit(5000) : [];
  const answers = rows.length ? await getDb().select({ eventId: R.eventId, status: R.status }).from(R).where(and(inArray(R.eventId, rows.map((r) => r.id)), eq(R.userId, userId))) : [];
  const byId = new Map(groups.map((g) => [g.groupId, g]));
  const events = rows.flatMap((e) => {
    const g = byId.get(e.groupId)!;
    const dur = e.endsAt.getTime() - e.startsAt.getTime();
    return occurrences(e, from, to).map((s) => ({
      id: e.id, calendarId: `stream:${e.groupId}`, streamGroupId: e.groupId, groupName: g.name, title: e.title, description: e.description, location: e.location,
      startsAt: s.toISOString(), endsAt: new Date(s.getTime() + dur).toISOString(), occurrence: s.toISOString(), allDay: e.allDay, rrule: e.rrule,
      seriesStartsAt: e.startsAt.toISOString(), seriesEndsAt: e.endsAt.toISOString(), timezone: e.timezone,
      reminderMinutes: null, attendees: [], color: g.color, access: "view" as const, myRsvp: answers.find((a) => a.eventId === e.id)?.status ?? null,
    }));
  }).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  return { groups: groups.map((g) => ({ id: g.groupId, name: g.name, color: g.color, visible: !hidden.has(g.groupId) })), events };
}

export async function setGroupCalendarShown(userId: string, groupId: string, visible: boolean) {
  await spaceAccess(userId, groupId);
  const H = schema.streamCalendarHidden;
  if (visible) await getDb().delete(H).where(and(eq(H.groupId, groupId), eq(H.userId, userId)));
  else await getDb().insert(H).values({ groupId, userId }).onConflictDoNothing();
  return { visible };
}

// ================================================================ notes
const noteFields = z.object({ title: z.string().max(500), html: z.string().max(1_000_000) });
const cleanNote = (v: Partial<z.infer<typeof noteFields>>) => {
  if (v.html === undefined) return v;
  const html = sanitizeEmailHtml(v.html, { allowRemoteImages: true }).html;
  return { ...v, html, text: htmlToText(html).slice(0, 200_000) };
};
/** Edits of one note within this time make one activity entry, not one per autosave. */
const NOTE_ACTIVITY_QUIET_MS = 30 * 60_000;

async function viewNote(userId: string, n: typeof N.$inferSelect, a: SpaceAccess) {
  const people = await peopleById([n.createdBy, n.updatedBy]);
  return {
    ...n, role: "editor" as const, groupName: a.groupName,
    createdByName: n.createdBy ? people.get(n.createdBy)?.name ?? null : null,
    updatedByName: n.updatedBy ? people.get(n.updatedBy)?.name ?? null : null,
    canDelete: canRemove(a, n.createdBy, userId),
  };
}

export async function listGroupNotes(userId: string, groupId: string) {
  const a = await spaceAccess(userId, groupId);
  const rows = await getDb().select({ id: N.id, groupId: N.groupId, title: N.title, snippet: sql<string>`left(${N.text}, 200)`, createdBy: N.createdBy, updatedBy: N.updatedBy, createdAt: N.createdAt, updatedAt: N.updatedAt })
    .from(N).where(eq(N.groupId, groupId)).orderBy(desc(N.updatedAt)).limit(1000);
  const people = await peopleById(rows.flatMap((r) => [r.createdBy, r.updatedBy]));
  return rows.map((r) => ({ ...r, updatedByName: r.updatedBy ? people.get(r.updatedBy)?.name ?? null : null, canDelete: canRemove(a, r.createdBy, userId) }));
}

async function noteFor(userId: string, noteId: string) {
  const note = await getDb().query.streamNotes.findFirst({ where: eq(N.id, noteId) });
  if (!note) throw notFound("Note");
  const access = await spaceAccess(userId, note.groupId, "Note");
  return { note, access };
}

export async function getGroupNote(userId: string, noteId: string) {
  const { note, access } = await noteFor(userId, noteId);
  return viewNote(userId, note, access);
}

export async function createGroupNote(userId: string, groupId: string, input: { title?: string; html?: string }) {
  const a = await spaceAccess(userId, groupId);
  const v = noteFields.partial().parse(input);
  rateLimit(userId);
  return getDb().transaction(async (tx) => {
    const [row] = await tx.insert(N).values({ groupId, createdBy: userId, updatedBy: userId, ...(cleanNote(v) as { title?: string; html?: string; text?: string }) }).returning();
    await activity(tx, groupId, userId, { kind: "note", action: "created", id: row!.id, title: row!.title });
    await changed(groupId, tx);
    return viewNote(userId, row!, a);
  });
}

/**
 * Saves a change. With `baseUpdatedAt` (the version the editor last loaded or saved), a note changed by someone else
 * since is refused ("conflict"); the check and the write are one statement, as for personal notes.
 */
export async function updateGroupNote(userId: string, noteId: string, input: { title?: string; html?: string; baseUpdatedAt?: string }) {
  const { note, access } = await noteFor(userId, noteId);
  const v = noteFields.partial().parse(input);
  const base = z.object({ baseUpdatedAt: z.string().datetime().optional() }).parse(input).baseUpdatedAt;
  if (base && note.updatedAt.getTime() > Date.parse(base)) throw new AppError("conflict", "This note was changed somewhere else");
  return getDb().transaction(async (tx) => {
    const res = await tx.update(N).set({ ...cleanNote(v), updatedBy: userId, updatedAt: new Date() })
      .where(and(eq(N.id, note.id), base ? sql`date_trunc('milliseconds', ${N.updatedAt}) <= ${new Date(Date.parse(base)).toISOString()}::timestamptz` : undefined)).returning();
    if (!res.length) throw base ? new AppError("conflict", "This note was changed somewhere else") : notFound("Note");
    const recent = await tx.select({ id: schema.streamPosts.id }).from(schema.streamPosts)
      .where(and(eq(schema.streamPosts.groupId, note.groupId), sql`${schema.streamPosts.activity}->>'id' = ${note.id}`, gte(schema.streamPosts.createdAt, new Date(Date.now() - NOTE_ACTIVITY_QUIET_MS)))).limit(1);
    if (!recent.length) await activity(tx, note.groupId, userId, { kind: "note", action: "changed", id: note.id, title: res[0]!.title });
    await changed(note.groupId, tx);
    return viewNote(userId, res[0]!, access);
  });
}

export async function deleteGroupNote(userId: string, noteId: string) {
  const { note, access } = await noteFor(userId, noteId);
  if (!canRemove(access, note.createdBy, userId)) throw new AppError("forbidden", "Only the person who added it or a moderator can delete this");
  await getDb().transaction(async (tx) => {
    await tx.delete(N).where(eq(N.id, note.id));
    await activity(tx, note.groupId, userId, { kind: "note", action: "deleted", id: note.id, title: note.title });
    await changed(note.groupId, tx);
  });
}

// ================================================================ routes
export function registerGroupSpaceRoutes(route: RouteRegistrar) {
  const gid = (p: Record<string, string | undefined>) => uuid.parse(p.id);
  // Tasks
  route("GET", "streams/groups/:id/tasks", ({ user, params }) => listGroupTasks(user.userId, gid(params)));
  route("POST", "streams/groups/:id/tasks", ({ user, params, body }) => createGroupTask(user.userId, gid(params), body as GroupTaskInput));
  route("GET", "streams/my-tasks", ({ user }) => myGroupTasks(user.userId));
  route("PATCH", "streams/tasks/:id", ({ user, params, body }) => updateGroupTask(user.userId, gid(params), body as Partial<GroupTaskInput>));
  route("DELETE", "streams/tasks/:id", async ({ user, params }) => { await deleteGroupTask(user.userId, gid(params)); return { ok: true }; });
  route("GET", "streams/tasks/:id/comments", ({ user, params }) => taskComments(user.userId, gid(params)));
  route("POST", "streams/tasks/:id/comments", ({ user, params, body }) => addTaskComment(user.userId, gid(params), z.object({ text: z.string() }).parse(body).text));
  route("DELETE", "streams/task-comments/:id", async ({ user, params }) => { await deleteTaskComment(user.userId, gid(params)); return { ok: true }; });
  // Events
  route("GET", "streams/groups/:id/events", ({ user, params }) => listGroupEvents(user.userId, gid(params)));
  route("POST", "streams/groups/:id/events", ({ user, params, body }) => createGroupEvent(user.userId, gid(params), body as GroupEventInput));
  route("PATCH", "streams/events/:id", ({ user, params, body }) => updateGroupEvent(user.userId, gid(params), body as Partial<GroupEventInput>));
  route("DELETE", "streams/events/:id", async ({ user, params }) => { await deleteGroupEvent(user.userId, gid(params)); return { ok: true }; });
  route("PUT", "streams/events/:id/rsvp", ({ user, params, body }) => rsvpGroupEvent(user.userId, gid(params), z.object({ status: z.enum(["accepted", "tentative", "declined"]).nullable() }).parse(body).status));
  route("GET", "streams/events/:id/ics", async ({ user, params }) => {
    const { event, access } = await eventFor(user.userId, gid(params));
    const body = toIcs([{ ...event, timeZone: event.timezone }], access.groupName);
    return new NextResponse(body, { headers: { "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": `attachment; filename="event.ics"`, "Cache-Control": "private, no-store" } });
  }, { raw: true });
  route("GET", "streams/calendar", async ({ user, query }) => {
    const from = z.coerce.date().parse(query.get("from")), to = z.coerce.date().parse(query.get("to"));
    if (to.getTime() - from.getTime() > 400 * 86400_000 || to <= from) throw new AppError("invalid_input", "Range must be between 1 and 400 days");
    return groupCalendarOverlay(user.userId, from, to);
  });
  route("PUT", "streams/groups/:id/calendar-visibility", ({ user, params, body }) => setGroupCalendarShown(user.userId, gid(params), z.object({ visible: z.boolean() }).parse(body).visible));
  // Notes
  route("GET", "streams/groups/:id/notes", ({ user, params }) => listGroupNotes(user.userId, gid(params)));
  route("POST", "streams/groups/:id/notes", ({ user, params, body }) => createGroupNote(user.userId, gid(params), (body ?? {}) as { title?: string; html?: string }));
  route("GET", "streams/notes/:id", ({ user, params }) => getGroupNote(user.userId, gid(params)));
  route("PATCH", "streams/notes/:id", ({ user, params, body }) => updateGroupNote(user.userId, gid(params), (body ?? {}) as { title?: string; html?: string; baseUpdatedAt?: string }));
  route("DELETE", "streams/notes/:id", async ({ user, params }) => { await deleteGroupNote(user.userId, gid(params)); return { ok: true }; });
}
