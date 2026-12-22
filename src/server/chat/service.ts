/**
 * Team chat: direct chats, group chats and channels between colleagues of one organization, with threads
 * (replies to one message), pins, @mentions and presence.
 *
 * Every read and write checks that the person is an active member of the conversation's organization and a member
 * of the conversation; anything else is "Conversation not found", so conversations can't be probed. Public channels
 * can be joined by any active member of their organization, private ones only by invitation.
 *
 * Realtime: changes publish "chat.changed" with the conversation id and its members' ids (ids only); clients
 * refetch through these functions. Typing publishes "chat.typing" (not stored).
 *
 * Reactions: one row per person, message and emoji. Files: stored like notes' and tasks' files (app_files, blobs,
 * virus-scanned on upload). They are uploaded first as the person's drafts in the conversation (owner_kind
 * "chat-draft", owner_id the conversation) and become the message's (owner_kind "chat", owner_id the message) when
 * it is sent; only the conversation's members can open them, and deleting the message deletes them.
 */
import { and, asc, desc, eq, ilike, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { getDb, schema, type DBOrTx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { SlidingWindow } from "../platform/rate-limit";
import { blobStore } from "../platform/storage";
import { scanUpload } from "../security/virus-scan";
import { MAX_APP_FILE_BYTES, MAX_FILES_PER_ITEM, serveAppFile } from "../apps/app-files";
import { MAX_EMOJI_CHARS, MAX_MESSAGE_CHARS } from "./validation";

const C = schema.chatConversations, M = schema.chatMembers, MSG = schema.chatMessages, U = schema.users;
const F = schema.appFiles, R = schema.chatReactions;

export type PresenceStatus = "available" | "busy" | "away" | "idle" | "offline";
export type ManualStatus = "available" | "busy" | "away" | "offline";

/** No heartbeat for this long: offline. */
export const HEARTBEAT_STALE_MS = 2 * 60_000;
/** No activity (typing, clicking) for this long while the app is open: idle. */
export const IDLE_MS = 5 * 60_000;
/** Above this many members a change is announced without the member list (the events stream checks membership). */
const MAX_EVENT_USERS = 100;
const SEND_PER_MINUTE = 60;
const sends = new SlidingWindow(60_000);
const typings = new SlidingWindow(60_000);
/** Different emojis on one message, at most. */
const MAX_REACTIONS_PER_MESSAGE = 20;
/** Files someone has uploaded but not sent yet (all conversations); older drafts are cleared away. */
const MAX_DRAFT_FILES = 60;
const DRAFT_TTL_MS = 24 * 60 * 60_000;

const escapeLike = (q: string) => `%${q.replace(/[\\%_]/g, (ch) => "\\" + ch)}%`;
const clip = (s: string, n = 140) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ================================================================ organization scope
/** Organizations where the person is an active member (and their account is active), oldest membership first. */
export async function activeOrgIds(userId: string, db: DBOrTx = getDb()): Promise<string[]> {
  const rows = await db.select({ orgId: schema.orgMembers.orgId }).from(schema.orgMembers)
    .innerJoin(U, eq(U.id, schema.orgMembers.userId))
    .where(and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.status, "active"), eq(U.status, "active")))
    .orderBy(asc(schema.orgMembers.createdAt));
  return rows.map((r) => r.orgId);
}

async function primaryOrg(userId: string): Promise<string> {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) throw new AppError("forbidden", "You are not a member of an organization");
  return orgs[0]!;
}

/** Of `userIds`, those who are active members (with active accounts) of the organization. */
async function colleaguesIn(orgId: string, userIds: string[], db: DBOrTx = getDb()) {
  const ids = [...new Set(userIds)];
  if (!ids.length) return [];
  return db.select({ id: U.id, name: U.displayName }).from(schema.orgMembers)
    .innerJoin(U, eq(U.id, schema.orgMembers.userId))
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.status, "active"), eq(U.status, "active"), inArray(U.id, ids)));
}

/** The conversation and the person's membership, or "Conversation not found". */
export async function requireMember(userId: string, conversationId: string) {
  const [row] = await getDb().select({ c: C, m: M }).from(M).innerJoin(C, eq(C.id, M.conversationId))
    .where(and(eq(M.conversationId, conversationId), eq(M.userId, userId))).limit(1);
  if (!row || !(await activeOrgIds(userId)).includes(row.c.orgId)) throw notFound("Conversation");
  return row;
}

/** For the events stream: whether the person may see this conversation's changes. */
export async function isConversationMember(userId: string, conversationId: string): Promise<boolean> {
  return requireMember(userId, conversationId).then(() => true, () => false);
}

async function changed(conversationId: string, tx?: DBOrTx, extra: string[] = []) {
  const ids = (await (tx ?? getDb()).select({ u: M.userId }).from(M).where(eq(M.conversationId, conversationId))).map((r) => r.u);
  const all = [...new Set([...ids, ...extra])];
  await publish(all.length <= MAX_EVENT_USERS ? { type: "chat.changed", conversationId, userIds: all } : { type: "chat.changed", conversationId }, tx);
}
/** Only the person's own view changed (read, pinned, muted): their other tabs refresh. */
const changedForMe = (userId: string, conversationId: string) => publish({ type: "chat.changed", conversationId, userIds: [userId] });

// ================================================================ presence
type PresenceRow = { manualStatus: string | null; lastActiveAt: Date | null; lastHeartbeatAt: Date | null };

/** What others see: offline without a recent heartbeat, then the chosen status, then idle without recent activity. */
export function effectiveStatus(p: PresenceRow | undefined, now = Date.now()): PresenceStatus {
  if (!p?.lastHeartbeatAt || now - p.lastHeartbeatAt.getTime() > HEARTBEAT_STALE_MS) return "offline";
  if (p.manualStatus === "offline" || p.manualStatus === "busy" || p.manualStatus === "away") return p.manualStatus;
  if (!p.lastActiveAt || now - p.lastActiveAt.getTime() > IDLE_MS) return "idle";
  return "available";
}

export async function presenceOf(userIds: string[], now = Date.now()): Promise<Map<string, PresenceStatus>> {
  const ids = [...new Set(userIds)];
  const rows = ids.length ? await getDb().select().from(schema.chatPresence).where(inArray(schema.chatPresence.userId, ids)) : [];
  const byId = new Map(rows.map((r) => [r.userId, r]));
  return new Map(ids.map((id) => [id, effectiveStatus(byId.get(id), now)]));
}

/** The app is open (every minute or so); `active`: the person did something since the last one. */
export async function heartbeat(userId: string, active: boolean, at = new Date()) {
  const P = schema.chatPresence;
  await getDb().insert(P).values({ userId, lastHeartbeatAt: at, lastActiveAt: active ? at : null })
    .onConflictDoUpdate({ target: P.userId, set: { lastHeartbeatAt: at, ...(active ? { lastActiveAt: at } : {}) } });
}

/** Busy, Away or Appear offline override the automatic status; Available goes back to it. */
export async function setStatus(userId: string, status: ManualStatus, at = new Date()) {
  const P = schema.chatPresence;
  const manualStatus = status === "available" ? null : status;
  await getDb().insert(P).values({ userId, status, manualStatus, lastHeartbeatAt: at, lastActiveAt: at })
    .onConflictDoUpdate({ target: P.userId, set: { status, manualStatus, lastHeartbeatAt: at, lastActiveAt: at } });
  return myPresence(userId);
}

export async function myPresence(userId: string) {
  const row = await getDb().query.chatPresence.findFirst({ where: eq(schema.chatPresence.userId, userId) });
  return { status: (row?.manualStatus ?? "available") as ManualStatus, effective: effectiveStatus(row) };
}

// ================================================================ conversations
type ConvRow = typeof C.$inferSelect;
type Member = { id: string; name: string };

async function membersOf(conversationIds: string[]): Promise<Map<string, Member[]>> {
  const out = new Map<string, Member[]>();
  if (!conversationIds.length) return out;
  const rows = await getDb().select({ conversationId: M.conversationId, id: U.id, name: U.displayName }).from(M)
    .innerJoin(U, eq(U.id, M.userId)).where(inArray(M.conversationId, conversationIds)).orderBy(asc(M.joinedAt));
  for (const r of rows) out.set(r.conversationId, [...(out.get(r.conversationId) ?? []), { id: r.id, name: r.name }]);
  return out;
}

/** What the person sees as the conversation's name: the channel's or group's name, else the other people. */
function titleFor(c: ConvRow, members: Member[] | undefined, me: string): string {
  if (c.kind !== "dm" && c.name) return c.name;
  return (members ?? []).filter((m) => m.id !== me).map((m) => m.name).join(", ");
}

/** Titles (and for direct chats the other person) of conversations, for lists of messages, threads and pins. */
async function titles(userId: string, convs: ConvRow[]) {
  const members = await membersOf(convs.filter((c) => c.kind !== "channel").map((c) => c.id));
  return new Map(convs.map((c) => [c.id, { title: titleFor(c, members.get(c.id), userId), kind: c.kind }]));
}

export type ConversationSummary = Awaited<ReturnType<typeof listConversations>>[number];

/** The person's conversations, latest message first. kinds: "chats" (direct and group), "channels", or all. */
export async function listConversations(userId: string, kinds: "chats" | "channels" | "all" = "all") {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) return [];
  const db = getDb();
  const kindList = kinds === "chats" ? ["dm", "group"] as const : kinds === "channels" ? ["channel"] as const : null;
  const unread = sql<number>`(select count(*)::int from chat_messages x where x.conversation_id = ${C.id} and x.parent_id is null
    and x.deleted_at is null and x.created_at > ${M.lastReadAt} and x.sender_id is distinct from ${userId})`;
  const rows = await db.select({ c: C, role: M.role, pinnedAt: M.pinnedAt, muted: M.muted, lastReadAt: M.lastReadAt, unread })
    .from(M).innerJoin(C, eq(C.id, M.conversationId))
    .where(and(eq(M.userId, userId), inArray(C.orgId, orgs), kindList ? inArray(C.kind, [...kindList]) : undefined))
    .orderBy(desc(C.lastMessageAt)).limit(300);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.c.id);
  const [last, members] = await Promise.all([
    db.selectDistinctOn([MSG.conversationId], { conversationId: MSG.conversationId, body: MSG.body, senderId: MSG.senderId, senderName: U.displayName, createdAt: MSG.createdAt, deletedAt: MSG.deletedAt })
      .from(MSG).leftJoin(U, eq(U.id, MSG.senderId)).where(and(inArray(MSG.conversationId, ids), isNull(MSG.parentId)))
      .orderBy(MSG.conversationId, desc(MSG.createdAt)),
    membersOf(rows.filter((r) => r.c.kind !== "channel").map((r) => r.c.id)),
  ]);
  const dmOthers = rows.filter((r) => r.c.kind === "dm").map((r) => members.get(r.c.id)?.find((m) => m.id !== userId)?.id).filter((x): x is string => !!x);
  const presence = await presenceOf(dmOthers);
  const lastBy = new Map(last.map((l) => [l.conversationId, l]));
  return rows.map(({ c, role, pinnedAt, muted, lastReadAt, unread: n }) => {
    const l = lastBy.get(c.id);
    const others = (members.get(c.id) ?? []).filter((m) => m.id !== userId);
    const otherUserId = c.kind === "dm" ? others[0]?.id ?? null : null;
    return {
      id: c.id, kind: c.kind, title: titleFor(c, members.get(c.id), userId), name: c.name, description: c.description, visibility: c.visibility,
      role, pinned: !!pinnedAt, muted, unread: n, lastReadAt, lastMessageAt: c.lastMessageAt,
      members: c.kind === "channel" ? undefined : others,
      otherUserId, presence: otherUserId ? presence.get(otherUserId) ?? "offline" : null,
      lastMessage: l ? { senderName: l.senderName ?? "", mine: l.senderId === userId, body: l.deletedAt ? "" : clip(l.body), deleted: !!l.deletedAt, createdAt: l.createdAt } : null,
    };
  });
}

/** One conversation with its members and their presence. */
export async function getConversation(userId: string, conversationId: string) {
  const { c, m } = await requireMember(userId, conversationId);
  const members = await getDb().select({ id: U.id, name: U.displayName, email: U.email, role: M.role }).from(M)
    .innerJoin(U, eq(U.id, M.userId)).where(eq(M.conversationId, conversationId)).orderBy(asc(U.displayName)).limit(1000);
  const presence = await presenceOf(members.map((x) => x.id));
  return {
    id: c.id, kind: c.kind, name: c.name, description: c.description, visibility: c.visibility, meId: userId,
    title: titleFor(c, members, userId), role: m.role, pinned: !!m.pinnedAt, muted: m.muted, lastReadAt: m.lastReadAt,
    members: members.map((x) => ({ ...x, presence: presence.get(x.id) ?? "offline" })),
  };
}

/** The direct chat with a colleague (one per pair and organization), created the first time. */
export async function openDirect(userId: string, otherId: string) {
  if (otherId === userId) throw new AppError("invalid_input", "Choose someone other than yourself");
  const mine = await activeOrgIds(userId);
  const theirs = new Set(await activeOrgIds(otherId));
  const orgId = mine.find((o) => theirs.has(o));
  if (!orgId) throw notFound("User");
  const dmKey = `${orgId}:${[userId, otherId].sort().join(":")}`;
  const id = await getDb().transaction(async (tx) => {
    const [made] = await tx.insert(C).values({ orgId, kind: "dm", dmKey, createdBy: userId }).onConflictDoNothing({ target: C.dmKey }).returning({ id: C.id });
    const convId = made?.id ?? (await tx.select({ id: C.id }).from(C).where(eq(C.dmKey, dmKey)))[0]!.id;
    await tx.insert(M).values([{ conversationId: convId, userId }, { conversationId: convId, userId: otherId }]).onConflictDoNothing();
    if (made) await changed(convId, tx);
    return convId;
  });
  return getConversation(userId, id);
}

/** One person: their direct chat. Several (or a name given): a new group chat. */
export async function startChat(userId: string, input: { userIds: string[]; name?: string }) {
  const others = [...new Set(input.userIds)].filter((id) => id !== userId);
  if (!others.length) throw new AppError("invalid_input", "Choose someone other than yourself");
  if (others.length === 1 && !input.name) return openDirect(userId, others[0]!);
  const orgId = await primaryOrg(userId);
  const found = await colleaguesIn(orgId, others);
  if (found.length !== others.length) throw notFound("User");
  const id = await getDb().transaction(async (tx) => {
    const [c] = await tx.insert(C).values({ orgId, kind: "group", name: input.name || null, createdBy: userId }).returning({ id: C.id });
    await tx.insert(M).values([{ conversationId: c!.id, userId, role: "owner" as const }, ...others.map((u) => ({ conversationId: c!.id, userId: u }))]);
    await changed(c!.id, tx);
    return c!.id;
  });
  return getConversation(userId, id);
}

export async function createChannel(userId: string, input: { name: string; description: string; visibility: "public" | "private"; userIds: string[] }) {
  const orgId = await primaryOrg(userId);
  const db = getDb();
  const clash = await db.select({ id: C.id }).from(C).where(and(eq(C.orgId, orgId), eq(C.kind, "channel"), sql`lower(${C.name}) = lower(${input.name})`)).limit(1);
  if (clash.length) throw new AppError("conflict", "A channel with this name already exists");
  const others = [...new Set(input.userIds)].filter((id) => id !== userId);
  const found = await colleaguesIn(orgId, others);
  if (found.length !== others.length) throw notFound("User");
  const id = await db.transaction(async (tx) => {
    const [c] = await tx.insert(C).values({ orgId, kind: "channel", name: input.name, description: input.description, visibility: input.visibility, createdBy: userId }).returning({ id: C.id });
    await tx.insert(M).values([{ conversationId: c!.id, userId, role: "owner" as const }, ...others.map((u) => ({ conversationId: c!.id, userId: u }))]);
    await changed(c!.id, tx);
    return c!.id;
  });
  return getConversation(userId, id);
}

/** Public channels of the person's organizations that they haven't joined. */
export async function browseChannels(userId: string, q = "") {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) return [];
  const like = q.trim() ? escapeLike(q.trim()) : null;
  const rows = await getDb().select({
    id: C.id, name: C.name, description: C.description,
    memberCount: sql<number>`(select count(*)::int from chat_members cm where cm.conversation_id = ${C.id})`,
  }).from(C).where(and(
    inArray(C.orgId, orgs), eq(C.kind, "channel"), eq(C.visibility, "public"),
    sql`not exists (select 1 from chat_members cm where cm.conversation_id = ${C.id} and cm.user_id = ${userId})`,
    like ? or(ilike(C.name, like), ilike(C.description, like)) : undefined,
  )).orderBy(asc(C.name)).limit(100);
  return rows.map((r) => ({ ...r, name: r.name ?? "" }));
}

export async function joinChannel(userId: string, conversationId: string) {
  const c = await getDb().query.chatConversations.findFirst({ where: eq(C.id, conversationId) });
  // Private channels (and chats) can't be joined, nor told apart from ones that don't exist.
  if (!c || c.kind !== "channel" || c.visibility !== "public" || !(await activeOrgIds(userId)).includes(c.orgId)) throw notFound("Conversation");
  await getDb().transaction(async (tx) => {
    await tx.insert(M).values({ conversationId, userId }).onConflictDoNothing();
    await changed(conversationId, tx);
  });
  return getConversation(userId, conversationId);
}

export async function leaveConversation(userId: string, conversationId: string) {
  const { c } = await requireMember(userId, conversationId);
  if (c.kind === "dm") throw new AppError("invalid_input", "You can't leave a direct chat");
  await getDb().transaction(async (tx) => {
    await tx.delete(M).where(and(eq(M.conversationId, conversationId), eq(M.userId, userId)));
    const rest = await tx.select({ userId: M.userId, role: M.role }).from(M).where(eq(M.conversationId, conversationId)).orderBy(asc(M.joinedAt));
    if (!rest.length) {
      const msgIds = (await tx.select({ id: MSG.id }).from(MSG).where(eq(MSG.conversationId, conversationId))).map((r) => r.id);
      for (let i = 0; i < msgIds.length; i += 500) await tx.delete(F).where(and(eq(F.ownerKind, "chat"), inArray(F.ownerId, msgIds.slice(i, i + 500))));
      await tx.delete(F).where(and(eq(F.ownerKind, "chat-draft"), eq(F.ownerId, conversationId)));
      await tx.delete(C).where(eq(C.id, conversationId));
      return;
    }
    // Someone stays in charge: the longest-standing member becomes an owner.
    if (!rest.some((r) => r.role === "owner")) await tx.update(M).set({ role: "owner" }).where(and(eq(M.conversationId, conversationId), eq(M.userId, rest[0]!.userId)));
    await changed(conversationId, tx, [userId]);
  });
  return { ok: true };
}

export async function addMembers(userId: string, conversationId: string, userIds: string[]) {
  const { c, m } = await requireMember(userId, conversationId);
  if (c.kind === "dm") throw new AppError("invalid_input", "Start a group chat to add more people");
  if (c.kind === "channel" && c.visibility === "private" && m.role !== "owner") throw new AppError("forbidden", "Only the channel's owners can invite people");
  const ids = [...new Set(userIds)].filter((id) => id !== userId);
  const found = await colleaguesIn(c.orgId, ids);
  if (found.length !== ids.length) throw notFound("User");
  if (!ids.length) return getConversation(userId, conversationId);
  await getDb().transaction(async (tx) => {
    await tx.insert(M).values(ids.map((u) => ({ conversationId, userId: u }))).onConflictDoNothing();
    await changed(conversationId, tx);
  });
  return getConversation(userId, conversationId);
}

/** Name and description (channels: owners; groups: anyone in it); muted and pinned are the person's own. */
export async function updateConversation(userId: string, conversationId: string, patch: { name?: string; description?: string; muted?: boolean; pinned?: boolean }) {
  const { c, m } = await requireMember(userId, conversationId);
  const db = getDb();
  if (patch.name !== undefined || patch.description !== undefined) {
    if (c.kind === "dm") throw new AppError("invalid_input", "A direct chat has no name");
    if (c.kind === "channel" && m.role !== "owner") throw new AppError("forbidden", "Only the channel's owners can change it");
    await db.update(C).set({ ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.description !== undefined ? { description: patch.description } : {}) }).where(eq(C.id, conversationId));
    await changed(conversationId);
  }
  if (patch.muted !== undefined || patch.pinned !== undefined) {
    await db.update(M).set({
      ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
      ...(patch.pinned !== undefined ? { pinnedAt: patch.pinned ? new Date() : null } : {}),
    }).where(and(eq(M.conversationId, conversationId), eq(M.userId, userId)));
    await changedForMe(userId, conversationId);
  }
  return getConversation(userId, conversationId);
}

export async function markRead(userId: string, conversationId: string) {
  await requireMember(userId, conversationId);
  await getDb().update(M).set({ lastReadAt: new Date() }).where(and(eq(M.conversationId, conversationId), eq(M.userId, userId)));
  await changedForMe(userId, conversationId);
  return { ok: true };
}

// ================================================================ messages
type MsgRow = typeof MSG.$inferSelect;

async function toDto(userId: string, rows: (MsgRow & { senderName: string | null })[]) {
  const ids = rows.map((r) => r.id);
  const db = getDb();
  const live = rows.filter((r) => !r.deletedAt).map((r) => r.id);
  const [replies, pins, reacts, files] = ids.length ? await Promise.all([
    db.select({ parentId: MSG.parentId, n: sql<number>`count(*)::int`, last: sql<string>`max(${MSG.createdAt})` }).from(MSG)
      .where(and(inArray(MSG.parentId, ids), isNull(MSG.deletedAt))).groupBy(MSG.parentId),
    db.select({ messageId: schema.chatMessagePins.messageId }).from(schema.chatMessagePins)
      .where(and(eq(schema.chatMessagePins.userId, userId), inArray(schema.chatMessagePins.messageId, ids))),
    live.length ? db.select({ messageId: R.messageId, emoji: R.emoji, userId: R.userId, name: U.displayName }).from(R)
      .innerJoin(U, eq(U.id, R.userId)).where(inArray(R.messageId, live)).orderBy(asc(R.createdAt)) : [],
    live.length ? db.select({ id: F.id, ownerId: F.ownerId, filename: F.filename, contentType: F.contentType, sizeBytes: F.sizeBytes, scanStatus: F.scanStatus }).from(F)
      .where(and(eq(F.ownerKind, "chat"), inArray(F.ownerId, live))).orderBy(asc(F.createdAt)) : [],
  ]) : [[], [], [], []];
  const replyBy = new Map(replies.map((r) => [r.parentId, r]));
  const pinned = new Set(pins.map((p) => p.messageId));
  // Reactions per message, each emoji once (in the order first used) with who chose it.
  const reactionsBy = new Map<string, { emoji: string; count: number; mine: boolean; names: string[] }[]>();
  for (const r of reacts) {
    const list = reactionsBy.get(r.messageId) ?? [];
    let e = list.find((x) => x.emoji === r.emoji);
    if (!e) { e = { emoji: r.emoji, count: 0, mine: false, names: [] }; list.push(e); }
    e.count++;
    if (r.userId === userId) e.mine = true;
    if (e.names.length < 20) e.names.push(r.name);
    reactionsBy.set(r.messageId, list);
  }
  const filesBy = new Map<string, { id: string; filename: string; contentType: string; sizeBytes: number; scanStatus: string }[]>();
  for (const { ownerId, ...f } of files) filesBy.set(ownerId, [...(filesBy.get(ownerId) ?? []), f]);
  return rows.map((r) => ({
    id: r.id, conversationId: r.conversationId, parentId: r.parentId, senderId: r.senderId, senderName: r.senderName ?? "",
    body: r.deletedAt ? "" : r.body, mentions: r.deletedAt ? [] : r.mentions, createdAt: r.createdAt, editedAt: r.editedAt,
    deleted: !!r.deletedAt, mine: r.senderId === userId, pinned: pinned.has(r.id),
    replyCount: replyBy.get(r.id)?.n ?? 0, lastReplyAt: replyBy.get(r.id)?.last ? new Date(replyBy.get(r.id)!.last) : null,
    reactions: reactionsBy.get(r.id) ?? [], files: filesBy.get(r.id) ?? [],
  }));
}
export type ChatMessageDto = Awaited<ReturnType<typeof toDto>>[number];

const withSender = { m: MSG, senderName: U.displayName };
const flat = (rows: { m: MsgRow; senderName: string | null }[]) => rows.map((r) => ({ ...r.m, senderName: r.senderName }));

/** Messages of the conversation (not thread replies), oldest first; `before` pages back to older ones. */
export async function listMessages(userId: string, conversationId: string, opts: { before?: Date; limit?: number } = {}) {
  const { m } = await requireMember(userId, conversationId);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const rows = await getDb().select(withSender).from(MSG).leftJoin(U, eq(U.id, MSG.senderId))
    .where(and(eq(MSG.conversationId, conversationId), isNull(MSG.parentId), opts.before ? lt(MSG.createdAt, opts.before) : undefined))
    .orderBy(desc(MSG.createdAt), desc(MSG.id)).limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    messages: (await toDto(userId, flat(page))).reverse(),
    nextBefore: rows.length > limit ? page[page.length - 1]!.m.createdAt.toISOString() : null,
    lastReadAt: m.lastReadAt,
  };
}

async function messageFor(userId: string, messageId: string) {
  const msg = await getDb().query.chatMessages.findFirst({ where: eq(MSG.id, messageId) });
  if (!msg) throw notFound("Message");
  const member = await requireMember(userId, msg.conversationId).catch(() => null);
  if (!member) throw notFound("Message");
  return { msg, ...member };
}

/** A message and its replies, oldest first. */
export async function getThread(userId: string, messageId: string) {
  const { msg } = await messageFor(userId, messageId);
  const rootId = msg.parentId ?? msg.id;
  const rows = await getDb().select(withSender).from(MSG).leftJoin(U, eq(U.id, MSG.senderId))
    .where(or(eq(MSG.id, rootId), eq(MSG.parentId, rootId))).orderBy(asc(MSG.createdAt), asc(MSG.id)).limit(501);
  const all = await toDto(userId, flat(rows));
  const read = await getDb().query.chatThreadReads.findFirst({ where: and(eq(schema.chatThreadReads.userId, userId), eq(schema.chatThreadReads.parentId, rootId)) });
  return { root: all.find((x) => x.id === rootId)!, replies: all.filter((x) => x.id !== rootId), lastReadAt: read?.lastReadAt ?? null };
}

async function readThread(tx: DBOrTx, userId: string, parentId: string, at = new Date()) {
  const T = schema.chatThreadReads;
  await tx.insert(T).values({ userId, parentId, lastReadAt: at }).onConflictDoUpdate({ target: [T.userId, T.parentId], set: { lastReadAt: at } });
}

export async function markThreadRead(userId: string, messageId: string) {
  const { msg } = await messageFor(userId, messageId);
  await readThread(getDb(), userId, msg.parentId ?? msg.id);
  await changedForMe(userId, msg.conversationId);
  return { ok: true };
}

function cleanBody(body: string) {
  const text = body.replace(/\r\n?/g, "\n").replace(/^\s*\n|\s+$/g, "");
  if (!text.trim()) throw new AppError("invalid_input", "Write a message first");
  if (text.length > MAX_MESSAGE_CHARS) throw new AppError("invalid_input", "A message can be at most 4000 characters");
  return text;
}

export async function postMessage(userId: string, conversationId: string, input: { body: string; parentId?: string | null; mentions?: string[]; fileIds?: string[] }) {
  if (!sends.take(userId, SEND_PER_MINUTE)) throw new AppError("rate_limited", "You're sending messages too quickly. Wait a moment and try again.");
  const fileIds = [...new Set(input.fileIds ?? [])];
  if (fileIds.length > MAX_FILES_PER_ITEM) throw new AppError("invalid_input", "A message can have at most 20 files");
  // With files the text is optional.
  const body = fileIds.length && !input.body.trim() ? "" : cleanBody(input.body);
  const { c } = await requireMember(userId, conversationId);
  const db = getDb();
  if (input.parentId) {
    const parent = await db.query.chatMessages.findFirst({ where: eq(MSG.id, input.parentId) });
    if (!parent || parent.conversationId !== conversationId || parent.parentId || parent.deletedAt) throw notFound("Message");
  }
  // Only people in the conversation can be mentioned (and so told about it).
  const wanted = [...new Set(input.mentions ?? [])].filter((id) => id !== userId).slice(0, 50);
  const mentioned = wanted.length ? await db.select({ id: M.userId }).from(M).where(and(eq(M.conversationId, conversationId), inArray(M.userId, wanted))) : [];
  const mentionIds = mentioned.map((x) => x.id);
  const row = await db.transaction(async (tx) => {
    const now = new Date();
    const [msg] = await tx.insert(MSG).values({ conversationId, senderId: userId, parentId: input.parentId ?? null, body, mentions: mentionIds, createdAt: now }).returning();
    if (fileIds.length) {
      // Only the sender's own drafts in this conversation; anything else (sent already, someone else's) fails it all.
      const claimed = await tx.update(F).set({ ownerKind: "chat", ownerId: msg!.id })
        .where(and(inArray(F.id, fileIds), eq(F.ownerKind, "chat-draft"), eq(F.ownerId, conversationId), eq(F.uploadedBy, userId))).returning({ id: F.id });
      if (claimed.length !== fileIds.length) throw notFound("File");
    }
    await tx.update(C).set({ lastMessageAt: now }).where(eq(C.id, conversationId));
    if (input.parentId) await readThread(tx, userId, input.parentId, now);
    else await tx.update(M).set({ lastReadAt: now }).where(and(eq(M.conversationId, conversationId), eq(M.userId, userId)));
    if (mentionIds.length) {
      const me = await tx.query.users.findFirst({ where: eq(U.id, userId), columns: { displayName: true } });
      const where = c.kind === "channel" ? `#${c.name}` : c.kind === "group" ? (c.name ?? "a group chat") : "a direct chat";
      const title = `${me?.displayName ?? "Someone"} mentioned you in ${where}`;
      await tx.insert(schema.notifications).values(mentionIds.map((u) => ({ userId: u, kind: "chat", title: clip(title, 200), body: clip(body), link: `chat:${conversationId}` })));
      for (const u of mentionIds) await publish({ type: "notification", userId: u, title: clip(title, 200) }, tx);
    }
    await changed(conversationId, tx);
    return msg!;
  });
  const me = await db.query.users.findFirst({ where: eq(U.id, userId), columns: { displayName: true } });
  return (await toDto(userId, [{ ...row, senderName: me?.displayName ?? "" }]))[0]!;
}

export async function editMessage(userId: string, messageId: string, body: string) {
  const { msg } = await messageFor(userId, messageId);
  if (msg.deletedAt) throw notFound("Message");
  if (msg.senderId !== userId) throw new AppError("forbidden", "You can only edit your own messages");
  const text = cleanBody(body);
  await getDb().transaction(async (tx) => {
    await tx.update(MSG).set({ body: text, editedAt: new Date() }).where(eq(MSG.id, messageId));
    await changed(msg.conversationId, tx);
  });
  return { ok: true };
}

export async function deleteMessage(userId: string, messageId: string) {
  const { msg } = await messageFor(userId, messageId);
  if (msg.deletedAt) return { ok: true };
  if (msg.senderId !== userId) throw new AppError("forbidden", "You can only delete your own messages");
  await getDb().transaction(async (tx) => {
    await tx.update(MSG).set({ body: "", mentions: [], deletedAt: new Date() }).where(eq(MSG.id, messageId));
    await tx.delete(schema.chatMessagePins).where(eq(schema.chatMessagePins.messageId, messageId));
    await tx.delete(R).where(eq(R.messageId, messageId));
    await tx.delete(F).where(and(eq(F.ownerKind, "chat"), eq(F.ownerId, messageId)));
    await changed(msg.conversationId, tx);
  });
  return { ok: true };
}

export async function pinMessage(userId: string, messageId: string, pinned: boolean) {
  const { msg } = await messageFor(userId, messageId);
  const P = schema.chatMessagePins;
  if (pinned) {
    if (msg.deletedAt) throw notFound("Message");
    await getDb().insert(P).values({ userId, messageId }).onConflictDoNothing();
  } else await getDb().delete(P).where(and(eq(P.userId, userId), eq(P.messageId, messageId)));
  await changedForMe(userId, msg.conversationId);
  return { ok: true };
}

// ================================================================ reactions, files, typing
/** A single emoji (with its modifiers and joiners), not text. */
export function cleanEmoji(raw: string): string {
  const e = raw.trim();
  if (!e || e.length > MAX_EMOJI_CHARS || !/^[\p{Emoji}\p{Emoji_Component}\u200d\ufe0f\u20e3]+$/u.test(e) || !/[^\x00-\x7f]/.test(e)) {
    throw new AppError("invalid_input", "Choose an emoji to react with");
  }
  return e;
}

/** Adds the person's reaction, or takes it back when they had already reacted with this emoji. */
export async function toggleReaction(userId: string, messageId: string, emoji: string) {
  const e = cleanEmoji(emoji);
  const { msg } = await messageFor(userId, messageId);
  if (msg.deletedAt) throw notFound("Message");
  const reacted = await getDb().transaction(async (tx) => {
    const gone = await tx.delete(R).where(and(eq(R.messageId, messageId), eq(R.userId, userId), eq(R.emoji, e))).returning({ emoji: R.emoji });
    if (gone.length) { await changed(msg.conversationId, tx); return false; }
    const kinds = await tx.selectDistinct({ emoji: R.emoji }).from(R).where(eq(R.messageId, messageId));
    if (kinds.length >= MAX_REACTIONS_PER_MESSAGE && !kinds.some((k) => k.emoji === e)) throw new AppError("invalid_input", "This message can't take any more different reactions");
    await tx.insert(R).values({ messageId, userId, emoji: e }).onConflictDoNothing();
    await changed(msg.conversationId, tx);
    return true;
  });
  return { reacted };
}

const fileColumns = { id: F.id, filename: F.filename, contentType: F.contentType, sizeBytes: F.sizeBytes, scanStatus: F.scanStatus };

/** A file for a message not sent yet: kept as the person's draft in the conversation until the message takes it. */
export async function uploadDraftFile(userId: string, conversationId: string, file: { name: string; type: string; data: Buffer }) {
  await requireMember(userId, conversationId);
  if (!file.data.length) throw new AppError("invalid_input", "The file is empty");
  if (file.data.length > MAX_APP_FILE_BYTES) throw new AppError("quota_exceeded", `Files are limited to ${MAX_APP_FILE_BYTES / 1024 / 1024} MB`);
  const db = getDb();
  // Drafts never sent (the window closed before sending) go after a day.
  await db.delete(F).where(and(eq(F.ownerKind, "chat-draft"), eq(F.uploadedBy, userId), lt(F.createdAt, new Date(Date.now() - DRAFT_TTL_MS))));
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(F).where(and(eq(F.ownerKind, "chat-draft"), eq(F.uploadedBy, userId))) as [{ n: number }];
  if (n >= MAX_DRAFT_FILES) throw new AppError("invalid_input", "You have too many files waiting to be sent. Send or remove some first.");
  const filename = (file.name || "file").replace(/[\r\n"\\/]/g, "_").slice(0, 255);
  const scanStatus = await scanUpload(file.data, filename); // throws for a virus or an unreachable scanner, before storing
  const { key } = await blobStore().put(file.data);
  const [row] = await db.insert(F).values({
    ownerKind: "chat-draft", ownerId: conversationId, uploadedBy: userId, filename, contentType: file.type || "application/octet-stream",
    sizeBytes: file.data.length, blobKey: key, scanStatus,
  }).returning(fileColumns);
  return row!;
}

/** Removes a file the person uploaded for a message they haven't sent. */
export async function discardDraftFile(userId: string, conversationId: string, fileId: string) {
  await requireMember(userId, conversationId);
  const gone = await getDb().delete(F).where(and(eq(F.id, fileId), eq(F.ownerKind, "chat-draft"), eq(F.ownerId, conversationId), eq(F.uploadedBy, userId))).returning({ id: F.id });
  if (!gone.length) throw notFound("File");
  return { ok: true };
}

/** A message's file, for the conversation's members only. */
export async function messageFile(userId: string, messageId: string, fileId: string) {
  const { msg } = await messageFor(userId, messageId);
  const f = msg.deletedAt ? undefined : await getDb().query.appFiles.findFirst({ where: and(eq(F.id, fileId), eq(F.ownerKind, "chat"), eq(F.ownerId, messageId)) });
  if (!f) throw notFound("File");
  return f;
}

export async function downloadMessageFile(userId: string, messageId: string, fileId: string, forceDownload: boolean) {
  return serveAppFile(await messageFile(userId, messageId, fileId), forceDownload);
}

/**
 * The person is typing in the conversation: the others are told at once ("chat.typing", nothing stored). The
 * client sends this every few seconds while typing; the others show it for a few seconds after the last one.
 */
export async function typing(userId: string, conversationId: string) {
  await requireMember(userId, conversationId);
  if (!typings.take(userId, 40)) return { ok: true };
  const db = getDb();
  const [ids, me] = await Promise.all([
    db.select({ u: M.userId }).from(M).where(eq(M.conversationId, conversationId)).limit(MAX_EVENT_USERS + 1),
    db.query.users.findFirst({ where: eq(U.id, userId), columns: { displayName: true } }),
  ]);
  const userIds = ids.map((r) => r.u);
  await publish({ type: "chat.typing", conversationId, userId, name: clip(me?.displayName ?? "", 60), ...(userIds.length <= MAX_EVENT_USERS ? { userIds } : {}) });
  return { ok: true };
}

// ================================================================ lists: threads, pins, mentions, people, search
/** Threads the person started or replied in, latest reply first. */
export async function listThreads(userId: string) {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) return [];
  const { rows } = await getDb().execute<{ id: string; reply_count: number; last_reply_at: string; unread: boolean }>(sql`
    select p.id, count(r.id)::int as reply_count, max(r.created_at) as last_reply_at,
      coalesce(bool_or(r.created_at > coalesce(tr.last_read_at, '-infinity'::timestamptz) and r.sender_id is distinct from ${userId}), false) as unread
    from chat_messages p
    join chat_messages r on r.parent_id = p.id and r.deleted_at is null
    join chat_members m on m.conversation_id = p.conversation_id and m.user_id = ${userId}
    join chat_conversations c on c.id = p.conversation_id
    left join chat_thread_reads tr on tr.parent_id = p.id and tr.user_id = ${userId}
    where p.deleted_at is null and c.org_id = any(${`{${orgs.join(",")}}`}::uuid[])
      and (p.sender_id = ${userId} or exists (select 1 from chat_messages r2 where r2.parent_id = p.id and r2.sender_id = ${userId}))
    group by p.id, tr.last_read_at
    order by max(r.created_at) desc
    limit 100`);
  if (!rows.length) return [];
  const db = getDb();
  const roots = flat(await db.select(withSender).from(MSG).leftJoin(U, eq(U.id, MSG.senderId)).where(inArray(MSG.id, rows.map((r) => r.id))));
  const convs = await db.select().from(C).where(inArray(C.id, [...new Set(roots.map((r) => r.conversationId))]));
  const names = await titles(userId, convs);
  const dto = new Map((await toDto(userId, roots)).map((d) => [d.id, d]));
  return rows.map((r) => ({
    root: dto.get(r.id)!, replyCount: r.reply_count, lastReplyAt: new Date(r.last_reply_at), unread: r.unread,
    conversationTitle: names.get(dto.get(r.id)!.conversationId)?.title ?? "", conversationKind: names.get(dto.get(r.id)!.conversationId)?.kind ?? "group",
  }));
}

async function messageList(userId: string, where: ReturnType<typeof and>, limit: number) {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) return [];
  const db = getDb();
  const rows = flat(await db.select(withSender).from(MSG)
    .innerJoin(M, and(eq(M.conversationId, MSG.conversationId), eq(M.userId, userId)))
    .innerJoin(C, eq(C.id, MSG.conversationId))
    .leftJoin(U, eq(U.id, MSG.senderId))
    .where(and(inArray(C.orgId, orgs), isNull(MSG.deletedAt), where))
    .orderBy(desc(MSG.createdAt)).limit(limit));
  if (!rows.length) return [];
  const convs = await db.select().from(C).where(inArray(C.id, [...new Set(rows.map((r) => r.conversationId))]));
  const names = await titles(userId, convs);
  return (await toDto(userId, rows)).map((d) => ({ ...d, conversationTitle: names.get(d.conversationId)?.title ?? "", conversationKind: names.get(d.conversationId)?.kind ?? "group" }));
}

/** Pinned conversations and messages. */
export async function listPins(userId: string) {
  const [conversations, messages] = await Promise.all([
    listConversations(userId).then((all) => all.filter((c) => c.pinned)),
    messageList(userId, sql`exists (select 1 from chat_message_pins pn where pn.message_id = ${MSG.id} and pn.user_id = ${userId})`, 100),
  ]);
  return { conversations, messages };
}

/** Messages that @mention the person, newest first. */
export const listMentions = (userId: string) => messageList(userId, sql`${userId}::uuid = any(${MSG.mentions})`, 50);

/**
 * Colleagues (active members of the person's organizations, active accounts, not the person), with presence.
 * group: "recent" (latest direct chats), "frequent" (most written to lately), else "other".
 */
export async function listPeople(userId: string, q = "", limit = 300) {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) return [];
  const db = getDb();
  const like = q.trim() ? escapeLike(q.trim()) : null;
  const people = await db.selectDistinctOn([U.displayName, U.id], { id: U.id, name: U.displayName, email: U.email, jobTitle: U.jobTitle }).from(schema.orgMembers)
    .innerJoin(U, eq(U.id, schema.orgMembers.userId))
    .where(and(inArray(schema.orgMembers.orgId, orgs), eq(schema.orgMembers.status, "active"), eq(U.status, "active"), ne(U.id, userId),
      like ? or(ilike(U.displayName, like), ilike(sql`${U.email}::text`, like)) : undefined))
    .orderBy(asc(U.displayName), asc(U.id)).limit(Math.min(limit, 500));
  if (!people.length) return [];
  const ids = people.map((p) => p.id);
  const [recent, frequent, presence] = await Promise.all([
    db.select({ id: M.userId }).from(C)
      .innerJoin(schema.chatMembers, and(eq(M.conversationId, C.id), ne(M.userId, userId)))
      .where(and(eq(C.kind, "dm"), inArray(C.orgId, orgs), inArray(M.userId, ids), sql`exists (select 1 from chat_members me where me.conversation_id = ${C.id} and me.user_id = ${userId})`,
        sql`exists (select 1 from chat_messages x where x.conversation_id = ${C.id})`))
      .orderBy(desc(C.lastMessageAt)).limit(5),
    db.execute<{ user_id: string; n: number }>(sql`
      select m2.user_id, count(*)::int as n from chat_messages x
      join chat_conversations c on c.id = x.conversation_id and c.kind in ('dm', 'group')
      join chat_members m2 on m2.conversation_id = x.conversation_id and m2.user_id <> ${userId}
      where x.sender_id = ${userId} and x.created_at > now() - interval '30 days'
      group by m2.user_id order by n desc limit 10`),
    presenceOf(ids),
  ]);
  const recentIds = recent.map((r) => r.id);
  const frequentIds = frequent.rows.map((r) => r.user_id).filter((id) => !recentIds.includes(id) && ids.includes(id)).slice(0, 5);
  const group = (id: string) => (recentIds.includes(id) ? "recent" as const : frequentIds.includes(id) ? "frequent" as const : "other" as const);
  const order = (id: string) => { const r = recentIds.indexOf(id); if (r >= 0) return r; const f = frequentIds.indexOf(id); return f >= 0 ? 10 + f : 100; };
  return people.map((p) => ({ ...p, presence: presence.get(p.id) ?? "offline", group: group(p.id) }))
    .sort((a, b) => order(a.id) - order(b.id) || a.name.localeCompare(b.name));
}

/** Unread counts for the rail badge: conversations (not muted), threads, and mentions among them. */
export async function summary(userId: string) {
  const [convs, threads] = await Promise.all([listConversations(userId), listThreads(userId)]);
  const live = convs.filter((c) => !c.muted);
  return {
    unread: live.reduce((n, c) => n + c.unread, 0) + threads.filter((t) => t.unread).length,
    chats: live.filter((c) => c.kind !== "channel").reduce((n, c) => n + c.unread, 0),
    channels: live.filter((c) => c.kind === "channel").reduce((n, c) => n + c.unread, 0),
    threads: threads.filter((t) => t.unread).length,
  };
}

export async function search(userId: string, q: string) {
  const text = q.trim();
  if (!text) return { people: [], conversations: [], channels: [], messages: [] };
  const lower = text.toLowerCase();
  const [people, convs, channels, messages] = await Promise.all([
    listPeople(userId, text, 8),
    listConversations(userId),
    browseChannels(userId, text),
    messageList(userId, ilike(MSG.body, escapeLike(text)), 20),
  ]);
  return {
    people,
    conversations: convs.filter((c) => c.title.toLowerCase().includes(lower) || (c.members ?? []).some((m) => m.name.toLowerCase().includes(lower))).slice(0, 10),
    channels: channels.slice(0, 10),
    messages,
  };
}
