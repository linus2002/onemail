/**
 * Shared mailboxes: assign a message to one of the mailbox's members and mark it handled,
 * so a team can see who is looking after what. Anyone who can organize the mailbox can
 * assign and mark handled; the assignee must have access to the mailbox and is notified.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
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

// ---------------------------------------------------------------- internal notes

/** Notes on the message's conversation (or the message itself), oldest first, with authors. */
export async function listNotes(ctx: MailboxContext, messageId: string) {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, ctx.mailboxId)) });
  if (!msg) throw notFound("Message");
  const n = schema.messageNotes;
  const rows = await db.select({ id: n.id, body: n.body, createdAt: n.createdAt, userId: n.userId, messageId: n.messageId, author: schema.users.displayName })
    .from(n).leftJoin(schema.users, eq(schema.users.id, n.userId))
    .where(and(eq(n.mailboxId, ctx.mailboxId), msg.conversationId ? eq(n.conversationId, msg.conversationId) : eq(n.messageId, msg.id))).orderBy(n.createdAt);
  return rows.map((r) => ({ ...r, author: r.author ?? "Former member" }));
}

/**
 * Adds a note (members only see it; it's never sent). Mentioned members (@name or @name@domain, matched
 * on their address) and the person it's assigned to are notified.
 */
export async function addNote(ctx: MailboxContext, actorUserId: string, messageId: string, body: string) {
  const text = body.trim();
  if (!text) throw new AppError("invalid_input", "Write a note first");
  if (text.length > 10_000) throw new AppError("invalid_input", "Notes can be at most 10,000 characters");
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, ctx.mailboxId)) });
  if (!msg) throw notFound("Message");
  const [row] = await db.insert(schema.messageNotes).values({ mailboxId: ctx.mailboxId, conversationId: msg.conversationId, messageId: msg.id, userId: actorUserId, body: text }).returning();
  const members = await mailboxMembers(ctx.mailboxId);
  const handles = new Set([...text.matchAll(/@([a-z0-9._%+-]+(?:@[a-z0-9.-]+\.[a-z]{2,})?)/gi)].map((x) => x[1]!.toLowerCase()));
  const notify = new Set(members.filter((u) => handles.has(u.email.toLowerCase()) || handles.has(u.email.toLowerCase().split("@")[0]!)).map((u) => u.userId));
  if (msg.assignedUserId) notify.add(msg.assignedUserId);
  notify.delete(actorUserId);
  const actor = await db.query.users.findFirst({ where: eq(schema.users.id, actorUserId) });
  for (const userId of notify) {
    if (!members.some((u) => u.userId === userId)) continue;
    const title = `${actor?.displayName ?? "Someone"} added a note on "${(msg.subject || "(no subject)").slice(0, 120)}" in ${ctx.displayName}`;
    await db.insert(schema.notifications).values({ userId, kind: "mail.note", title, body: text.slice(0, 300), link: `message:${ctx.mailboxId}:${msg.id}` });
    await publish({ type: "notification", userId, title });
  }
  await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: [msg.id] });
  return row!;
}

export async function deleteNote(ctx: MailboxContext, actorUserId: string, noteId: string) {
  const n = schema.messageNotes;
  const res = await getDb().delete(n).where(and(eq(n.id, noteId), eq(n.mailboxId, ctx.mailboxId), eq(n.userId, actorUserId))).returning();
  if (!res.length) throw new AppError("not_found", "Note not found (you can only delete your own notes)");
}

// ---------------------------------------------------------------- team figures

/**
 * How the team is doing on a shared mailbox over the last `days`: what's open, how quickly mail gets a
 * first reply from the mailbox (median and 90th percentile), and per person what they replied to and handled.
 */
export async function teamStats(mailboxId: string, days: number) {
  const db = getDb();
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const [open] = (await db.execute<{ open: number; unassigned: number; oldest: string | null }>(sql`
    select count(*)::int as open, count(*) filter (where m.assigned_user_id is null)::int as unassigned, min(m.received_at) as oldest
    from messages m join folders f on f.id = m.folder_id
    where m.mailbox_id = ${mailboxId} and m.direction = 'inbound' and m.handled_at is null and f.kind = 'inbox'`)).rows;
  // First reply: the earliest message the mailbox sent in the same conversation after this one arrived.
  const [resp] = (await db.execute<{ received: number; answered: number; median: number | null; p90: number | null }>(sql`
    with inbound as (
      select m.id, m.received_at, (select min(o.sent_at) from messages o where o.mailbox_id = m.mailbox_id and o.conversation_id = m.conversation_id
        and o.direction = 'outbound' and o.sent_at > m.received_at) as replied_at
      from messages m where m.mailbox_id = ${mailboxId} and m.direction = 'inbound' and m.received_at >= ${since}::timestamptz and m.conversation_id is not null)
    select count(*)::int as received, count(replied_at)::int as answered,
      percentile_cont(0.5) within group (order by extract(epoch from replied_at - received_at)) filter (where replied_at is not null) as median,
      percentile_cont(0.9) within group (order by extract(epoch from replied_at - received_at)) filter (where replied_at is not null) as p90
    from inbound`)).rows;
  const people = (await db.execute<{ user_id: string; name: string; replies: number; handled: number; assigned_open: number }>(sql`
    select u.id as user_id, u.display_name as name,
      (select count(*)::int from messages o where o.mailbox_id = ${mailboxId} and o.direction = 'outbound' and o.sent_by_user_id = u.id and o.sent_at >= ${since}::timestamptz) as replies,
      (select count(*)::int from messages h where h.mailbox_id = ${mailboxId} and h.handled_by_user_id = u.id and h.handled_at >= ${since}::timestamptz) as handled,
      (select count(*)::int from messages a where a.mailbox_id = ${mailboxId} and a.assigned_user_id = u.id and a.handled_at is null) as assigned_open
    from mailbox_access ma join users u on u.id = ma.user_id where ma.mailbox_id = ${mailboxId} and u.status = 'active' order by u.display_name`)).rows;
  return {
    days, open: open?.open ?? 0, unassigned: open?.unassigned ?? 0, oldestOpenAt: open?.oldest ?? null,
    received: resp?.received ?? 0, answered: resp?.answered ?? 0,
    firstReplySeconds: { median: resp?.median === null || resp?.median === undefined ? null : Math.round(Number(resp.median)), p90: resp?.p90 === null || resp?.p90 === undefined ? null : Math.round(Number(resp.p90)) },
    people: people.map((p) => ({ userId: p.user_id, name: p.name, replies: p.replies, handled: p.handled, assignedOpen: p.assigned_open })),
  };
}
