/**
 * Team chat: direct chats, group chats and channels between colleagues of one organization, with threads
 * (replies to one message), pins, @mentions and presence.
 *
 * Every read and write checks that the person is an active member of the conversation's organization and a member
 * of the conversation; anything else is "Conversation not found", so conversations can't be probed. Public channels
 * can be joined by any active member of their organization, private ones only by invitation.
 *
 * Realtime: changes publish "chat.changed" with the conversation id, its organization and its members' ids (ids
 * only; big conversations leave the members out); clients refetch through these functions. Typing publishes
 * "chat.typing" (not stored). Only active members of the conversation's organization count as its members:
 * suspended people keep their membership rows but see, receive and are mentioned in nothing.
 *
 * Reactions: one row per person, message and emoji. Files: stored like notes' and tasks' files (app_files, blobs,
 * virus-scanned on upload). They are uploaded first as the person's drafts in the conversation (owner_kind
 * "chat-draft", owner_id the conversation) and become the message's (owner_kind "chat", owner_id the message) when
 * it is sent; only the conversation's members can open them, and deleting the message deletes them. Each person
 * has CHAT_FILE_QUOTA_BYTES for the chat files they uploaded; drafts not sent within a day are swept away hourly.
 *
 * Mentions notify with a link "chat:<conversation>:<message>[:<thread root>]", so editing or deleting the message
 * updates or removes those notifications.
 */
import { and, asc, desc, eq, ilike, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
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
const reactionLimit = new SlidingWindow(60_000);
const editLimit = new SlidingWindow(60_000);
const deleteLimit = new SlidingWindow(60_000);
const uploadLimit = new SlidingWindow(3600_000);
const REACTIONS_PER_MINUTE = 60, EDITS_PER_MINUTE = 30, DELETES_PER_MINUTE = 30, UPLOADS_PER_HOUR = 300;
const UPLOAD_BYTES_PER_HOUR = 500 * 1024 * 1024;
/** Chat files one person may keep (sent and drafts), all conversations. */
export const CHAT_FILE_QUOTA_BYTES = 1024 * 1024 * 1024;
const tooFast = () => new AppError("rate_limited", "You're doing that too often. Wait a moment and try again.");

/** Bytes per key inside a sliding window (uploads per hour), in this process's memory like SlidingWindow. */
class ByteWindow {
  private readonly hits = new Map<string, { at: number; n: number }[]>();
  constructor(private readonly windowMs: number) {}
  take(key: string, bytes: number, limit: number, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((h) => now - h.at < this.windowMs);
    this.hits.delete(key);
    if (recent.reduce((n, h) => n + h.n, 0) + bytes > limit) { if (recent.length) this.hits.set(key, recent); return false; }
    recent.push({ at: now, n: bytes });
    this.hits.set(key, recent);
    // Keys are signed-in people: dropping the least recently used one only makes room.
    if (this.hits.size > 10_000) this.hits.delete(this.hits.keys().next().value!);
    return true;
  }
}
const uploadBytes = new ByteWindow(3600_000);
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

/**
 * The organization a new group or channel goes in: the person's first one that everyone chosen is an active member
 * of too (the pickers list colleagues from all the person's organizations). "User not found" when there is none.
 */
async function sharedOrg(userId: string, others: string[]): Promise<string> {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) throw new AppError("forbidden", "You are not a member of an organization");
  if (!others.length) return orgs[0]!;
  for (const orgId of orgs) if ((await colleaguesIn(orgId, others)).length === new Set(others).size) return orgId;
  throw notFound("User");
}

/** The chat_members row's person is an active member, with an active account, of organization `orgId`. */
const activeIn = (orgId: unknown) => sql`exists (select 1 from org_members om join users ou on ou.id = om.user_id
  where om.user_id = ${M.userId} and om.org_id = ${orgId} and om.status = 'active' and ou.status = 'active')`;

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

/** For the events stream: the person's active organizations and their conversations in them. */
export async function chatScope(userId: string): Promise<{ orgs: string[]; conversations: string[] }> {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) return { orgs, conversations: [] };
  const rows = await getDb().select({ id: M.conversationId }).from(M).innerJoin(C, eq(C.id, M.conversationId))
    .where(and(eq(M.userId, userId), inArray(C.orgId, orgs)));
  return { orgs, conversations: rows.map((r) => r.id) };
}

/**
 * Tells the conversation's (active) members, and `extra` people (who just left it), that it changed. Small
 * conversations' events carry the member list (`members`), so the events stream keeps its cached membership in step.
 */
async function changed(conversationId: string, tx?: DBOrTx, extra: string[] = []) {
  const db = tx ?? getDb();
  const rows = await db.select({ u: M.userId, orgId: C.orgId }).from(M).innerJoin(C, eq(C.id, M.conversationId))
    .where(and(eq(M.conversationId, conversationId), activeIn(C.orgId))).limit(MAX_EVENT_USERS + 1);
  const orgId = rows[0]?.orgId ?? (await db.select({ orgId: C.orgId }).from(C).where(eq(C.id, conversationId)))[0]?.orgId;
  const all = [...new Set([...rows.map((r) => r.u), ...extra])];
  await publish(rows.length <= MAX_EVENT_USERS
    ? { type: "chat.changed", conversationId, orgId, userIds: all, members: true, ...(extra.length ? { left: extra } : {}) }
    : { type: "chat.changed", conversationId, orgId }, tx);
}
/**
 * These people joined, were added to, left or were taken out of conversations (or their organization access
 * changed): their events streams reload their chat membership at once. Exported for the admin console.
 */
export async function chatAccessChanged(userIds: string[], tx?: DBOrTx) {
  const ids = [...new Set(userIds)];
  // 100 ids per event keeps the NOTIFY payload well under its 8000 byte limit.
  for (let i = 0; i < ids.length; i += 100) await publish({ type: "chat.access", userIds: ids.slice(i, i + 100) }, tx);
}
/**
 * Locks the conversation's row for the rest of the transaction (joins and leaves of one conversation take turns).
 * FOR NO KEY UPDATE: joins and leaves still take turns, but messages and reactions being added (their foreign keys
 * take a key-share lock on this row) aren't held up behind them.
 */
const lockConversation = (tx: DBOrTx, conversationId: string) => tx.execute(sql`select 1 from chat_conversations where id = ${conversationId} for no key update`);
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
    .innerJoin(U, eq(U.id, M.userId)).innerJoin(C, eq(C.id, M.conversationId))
    .where(and(inArray(M.conversationId, conversationIds), activeIn(C.orgId))).orderBy(asc(M.joinedAt));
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

/** Conversations in one list request: the client asks for more ("Show more") up to MAX_LIST. */
export const LIST_PAGE = 100;
const MAX_LIST = 1000;

/**
 * The person's conversations, latest message first. kinds: "chats" (direct and group), "channels", or all.
 * limit: how many (LIST_PAGE by default, at most MAX_LIST); a full list means there may be more.
 */
export async function listConversations(userId: string, kinds: "chats" | "channels" | "all" = "all", opts: { limit?: number; pinnedOnly?: boolean } = {}) {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) return [];
  const db = getDb();
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? LIST_PAGE), 1), MAX_LIST);
  const kindList = kinds === "chats" ? ["dm", "group"] as const : kinds === "channels" ? ["channel"] as const : null;
  const unread = sql<number>`(select count(*)::int from chat_messages x where x.conversation_id = ${C.id} and x.parent_id is null
    and x.deleted_at is null and x.created_at > ${M.lastReadAt} and x.sender_id is distinct from ${userId})`;
  const rows = await db.select({ c: C, role: M.role, pinnedAt: M.pinnedAt, muted: M.muted, lastReadAt: M.lastReadAt, unread })
    .from(M).innerJoin(C, eq(C.id, M.conversationId))
    .where(and(eq(M.userId, userId), inArray(C.orgId, orgs), kindList ? inArray(C.kind, [...kindList]) : undefined, opts.pinnedOnly ? isNotNull(M.pinnedAt) : undefined))
    .orderBy(desc(C.lastMessageAt), desc(C.id)).limit(limit);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.c.id);
  // The latest top-level message of each: one index lookup per conversation, not a sort of all their messages.
  const [last, members] = await Promise.all([
    db.execute<{ conversation_id: string; body: string; sender_id: string | null; sender_name: string | null; created_at: string | Date; deleted_at: string | Date | null }>(sql`
      select c.id as conversation_id, l.body, l.sender_id, u.display_name as sender_name, l.created_at, l.deleted_at
      from unnest(${`{${ids.join(",")}}`}::uuid[]) as c(id)
      cross join lateral (select x.body, x.sender_id, x.created_at, x.deleted_at from chat_messages x
        where x.conversation_id = c.id and x.parent_id is null order by x.created_at desc, x.id desc limit 1) l
      left join users u on u.id = l.sender_id`).then((r) => r.rows),
    membersOf(rows.filter((r) => r.c.kind !== "channel").map((r) => r.c.id)),
  ]);
  const dmOthers = rows.filter((r) => r.c.kind === "dm").map((r) => members.get(r.c.id)?.find((m) => m.id !== userId)?.id).filter((x): x is string => !!x);
  const presence = await presenceOf(dmOthers);
  const lastBy = new Map(last.map((l) => [l.conversation_id, { senderName: l.sender_name, senderId: l.sender_id, body: l.body, createdAt: new Date(l.created_at), deletedAt: l.deleted_at }]));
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
  const db = getDb();
  const [members, [count]] = await Promise.all([
    db.select({ id: U.id, name: U.displayName, email: U.email, role: M.role }).from(M)
      .innerJoin(U, eq(U.id, M.userId)).where(and(eq(M.conversationId, conversationId), activeIn(c.orgId))).orderBy(asc(U.displayName)).limit(1000),
    db.select({ n: sql<number>`count(*)::int` }).from(M).where(and(eq(M.conversationId, conversationId), activeIn(c.orgId))),
  ]);
  const presence = await presenceOf(members.map((x) => x.id));
  return {
    id: c.id, kind: c.kind, name: c.name, description: c.description, visibility: c.visibility, meId: userId,
    /** Active members (members lists at most 1000); 1: the person is the last one. */
    memberCount: count?.n ?? members.length,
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
  const orgId = await sharedOrg(userId, others);
  const id = await getDb().transaction(async (tx) => {
    const [c] = await tx.insert(C).values({ orgId, kind: "group", name: input.name || null, createdBy: userId }).returning({ id: C.id });
    await tx.insert(M).values([{ conversationId: c!.id, userId, role: "owner" as const }, ...others.map((u) => ({ conversationId: c!.id, userId: u }))]);
    // Access first: a big conversation's change event names no one, and the new members' streams must know them by then.
    await chatAccessChanged([userId, ...others], tx);
    await changed(c!.id, tx);
    return c!.id;
  });
  return getConversation(userId, id);
}

const CHANNEL_TAKEN = "A channel with this name already exists";
const isUniqueViolation = (e: unknown) => {
  for (let x: unknown = e, i = 0; x && i < 5; x = (x as { cause?: unknown }).cause, i++) if ((x as { code?: string }).code === "23505") return true;
  return false;
};

/** Refuses a channel name already used in the organization, whatever its case (the unique index decides races). */
async function checkChannelName(orgId: string, name: string, except?: string) {
  const clash = await getDb().select({ id: C.id }).from(C)
    .where(and(eq(C.orgId, orgId), eq(C.kind, "channel"), sql`lower(${C.name}) = lower(${name})`, except ? ne(C.id, except) : undefined)).limit(1);
  if (clash.length) throw new AppError("conflict", CHANNEL_TAKEN);
}

export async function createChannel(userId: string, input: { name: string; description: string; visibility: "public" | "private"; userIds: string[] }) {
  const others = [...new Set(input.userIds)].filter((id) => id !== userId);
  const orgId = await sharedOrg(userId, others);
  await checkChannelName(orgId, input.name);
  const id = await getDb().transaction(async (tx) => {
    const [c] = await tx.insert(C).values({ orgId, kind: "channel", name: input.name, description: input.description, visibility: input.visibility, createdBy: userId }).returning({ id: C.id });
    await tx.insert(M).values([{ conversationId: c!.id, userId, role: "owner" as const }, ...others.map((u) => ({ conversationId: c!.id, userId: u }))]);
    // Access first: a big conversation's change event names no one, and the new members' streams must know them by then.
    await chatAccessChanged([userId, ...others], tx);
    await changed(c!.id, tx);
    return c!.id;
  }).catch((e: unknown) => { throw isUniqueViolation(e) ? new AppError("conflict", CHANNEL_TAKEN) : e; });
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
    // Two people joining an empty channel at once take turns, so only the first becomes its owner.
    await lockConversation(tx, conversationId);
    // A channel everyone had left has no (active) owner: the first to join again looks after it.
    const owned = await tx.select({ u: M.userId }).from(M).where(and(eq(M.conversationId, conversationId), eq(M.role, "owner"), activeIn(c.orgId))).limit(1);
    const [added] = await tx.insert(M).values({ conversationId, userId, role: owned.length ? "member" : "owner" }).onConflictDoNothing().returning({ u: M.userId });
    if (!added) return;
    await chatAccessChanged([userId], tx); // before the change event (see startChat)
    await changed(conversationId, tx);
  });
  return getConversation(userId, conversationId);
}

/** Deletes a conversation with its messages and their files (the blobs go with the next blob sweep). */
async function deleteConversation(tx: DBOrTx, conversationId: string) {
  await tx.execute(sql`delete from app_files f using chat_messages x where f.owner_kind = 'chat' and f.owner_id = x.id and x.conversation_id = ${conversationId}`);
  await tx.delete(F).where(and(eq(F.ownerKind, "chat-draft"), eq(F.ownerId, conversationId)));
  await tx.delete(schema.notifications).where(and(eq(schema.notifications.kind, "chat"), sql`${schema.notifications.link} like ${`chat:${conversationId}%`}`,
    sql`${schema.notifications.userId} in (select distinct unnest(x.mentions) from chat_messages x where x.conversation_id = ${conversationId})`));
  await tx.delete(C).where(eq(C.id, conversationId));
}

/**
 * Leaves a group or channel. The last one to leave a group or private channel deletes it, with its history (the
 * client warns first: memberCount 1); a public channel stays, empty, for others to find and join.
 */
export async function leaveConversation(userId: string, conversationId: string) {
  const { c } = await requireMember(userId, conversationId);
  if (c.kind === "dm") throw new AppError("invalid_input", "You can't leave a direct chat");
  await getDb().transaction(async (tx) => {
    // The last two leaving at once take turns, so the second sees the conversation empty (and deletes it).
    await lockConversation(tx, conversationId);
    const gone = await tx.delete(M).where(and(eq(M.conversationId, conversationId), eq(M.userId, userId))).returning({ u: M.userId });
    if (!gone.length) return;
    await settleMembers(tx, c, [userId]);
    await chatAccessChanged([userId], tx);
  });
  return { ok: true };
}

/**
 * After people left a group or channel (or were taken out): with no active member left, a group or private channel
 * is deleted with its history (suspended members' rows don't keep it), a public channel stays for others to join;
 * else, without an active owner, the longest-standing active member becomes one. Tells the rest and `left`.
 * Called with the conversation's row locked.
 */
async function settleMembers(tx: DBOrTx, c: Pick<ConvRow, "id" | "kind" | "visibility" | "orgId">, left: string[]) {
  if (c.kind === "dm") { await changed(c.id, tx, left); return; }
  const rest = await tx.select({ userId: M.userId, role: M.role }).from(M).where(and(eq(M.conversationId, c.id), activeIn(c.orgId))).orderBy(asc(M.joinedAt));
  if (!rest.length) {
    if (c.kind === "channel" && c.visibility === "public") { await changed(c.id, tx, left); return; }
    const all = await tx.select({ u: M.userId }).from(M).where(eq(M.conversationId, c.id));
    await deleteConversation(tx, c.id);
    if (all.length) await chatAccessChanged(all.map((x) => x.u), tx);
    return;
  }
  // Someone stays in charge: the longest-standing member becomes an owner.
  if (!rest.some((r) => r.role === "owner")) await tx.update(M).set({ role: "owner" }).where(and(eq(M.conversationId, c.id), eq(M.userId, rest[0]!.userId)));
  await changed(c.id, tx, left);
}

/**
 * A person deleted from an organization (admin console) leaves all its team chats (a direct chat stays, with its
 * history, for the other person); each group and channel is settled as when someone leaves (settleMembers).
 */
export async function removeFromOrgChats(tx: DBOrTx, userId: string, orgId: string) {
  const convs = await tx.select({ id: C.id, kind: C.kind, visibility: C.visibility, orgId: C.orgId }).from(M).innerJoin(C, eq(C.id, M.conversationId))
    .where(and(eq(M.userId, userId), eq(C.orgId, orgId))).orderBy(asc(C.id));
  for (const c of convs) {
    await lockConversation(tx, c.id);
    await tx.delete(M).where(and(eq(M.conversationId, c.id), eq(M.userId, userId)));
    await settleMembers(tx, c, []);
  }
  await chatAccessChanged([userId], tx);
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
    await chatAccessChanged(ids, tx); // before the change event (see startChat)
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
    if (c.kind === "channel" && patch.name !== undefined) await checkChannelName(c.orgId, patch.name, c.id);
    await db.update(C).set({ ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.description !== undefined ? { description: patch.description } : {}) }).where(eq(C.id, conversationId))
      .catch((e: unknown) => { throw isUniqueViolation(e) ? new AppError("conflict", CHANNEL_TAKEN) : e; });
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

/**
 * Messages are paged by their place in the order (created_at, id): `before` is the id of the oldest message
 * already shown, so messages sent in the same instant are neither skipped nor repeated.
 */
const olderThan = (before: string | undefined) => (before ? sql`(${MSG.createdAt}, ${MSG.id}) < (select b.created_at, b.id from chat_messages b where b.id = ${before})` : undefined);

/** Messages of the conversation (not thread replies), oldest first; `before` (a message id) pages back to older ones. */
export async function listMessages(userId: string, conversationId: string, opts: { before?: string; limit?: number } = {}) {
  const { m } = await requireMember(userId, conversationId);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const rows = await getDb().select(withSender).from(MSG).leftJoin(U, eq(U.id, MSG.senderId))
    .where(and(eq(MSG.conversationId, conversationId), isNull(MSG.parentId), olderThan(opts.before)))
    .orderBy(desc(MSG.createdAt), desc(MSG.id)).limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    messages: (await toDto(userId, flat(page))).reverse(),
    nextBefore: rows.length > limit ? page[page.length - 1]!.m.id : null,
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

/** A message and its latest replies (oldest first); `before` (a reply's id) pages back to older replies. */
export async function getThread(userId: string, messageId: string, opts: { before?: string; limit?: number } = {}) {
  const { msg } = await messageFor(userId, messageId);
  const rootId = msg.parentId ?? msg.id;
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);
  const db = getDb();
  const [rootRows, rows, read] = await Promise.all([
    db.select(withSender).from(MSG).leftJoin(U, eq(U.id, MSG.senderId)).where(eq(MSG.id, rootId)),
    db.select(withSender).from(MSG).leftJoin(U, eq(U.id, MSG.senderId))
      .where(and(eq(MSG.parentId, rootId), olderThan(opts.before))).orderBy(desc(MSG.createdAt), desc(MSG.id)).limit(limit + 1),
    db.query.chatThreadReads.findFirst({ where: and(eq(schema.chatThreadReads.userId, userId), eq(schema.chatThreadReads.parentId, rootId)) }),
  ]);
  const page = rows.slice(0, limit).reverse();
  const all = await toDto(userId, flat([...rootRows, ...page]));
  return {
    root: all.find((x) => x.id === rootId)!, replies: all.filter((x) => x.id !== rootId), lastReadAt: read?.lastReadAt ?? null,
    nextBefore: rows.length > limit ? page[0]!.m.id : null,
  };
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

/** The link of a mention's notification: the conversation, the message and, for a reply, its thread's first message. */
const mentionLink = (m: { conversationId: string; id: string; parentId: string | null }) => `chat:${m.conversationId}:${m.id}${m.parentId ? `:${m.parentId}` : ""}`;
const N = schema.notifications;

/** "Ann mentioned you in #design": English, as stored; the client translates these patterns (client/apps/server-messages.ts). */
async function mentionTitle(tx: DBOrTx, userId: string, c: ConvRow) {
  const me = await tx.query.users.findFirst({ where: eq(U.id, userId), columns: { displayName: true } });
  const where = c.kind === "channel" ? `#${c.name}` : c.kind === "group" ? (c.name ?? "a group chat") : "a direct chat";
  return clip(`${me?.displayName ?? "Someone"} mentioned you in ${where}`, 200);
}

async function notifyMentions(tx: DBOrTx, userIds: string[], title: string, body: string, link: string) {
  if (!userIds.length) return;
  await tx.insert(N).values(userIds.map((u) => ({ userId: u, kind: "chat", title, body: clip(body), link })));
  for (const u of userIds) await publish({ type: "notification", userId: u, title }, tx);
}

/** Of `wanted`, the conversation's active members other than the sender: only they can be mentioned (and told). */
async function mentionable(c: ConvRow, senderId: string, wanted: string[], db: DBOrTx = getDb()) {
  const ids = [...new Set(wanted)].filter((id) => id !== senderId).slice(0, 50);
  if (!ids.length) return [];
  return (await db.select({ id: M.userId }).from(M).where(and(eq(M.conversationId, c.id), inArray(M.userId, ids), activeIn(c.orgId)))).map((x) => x.id);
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
  const mentionIds = await mentionable(c, userId, input.mentions ?? []);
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
    if (mentionIds.length) await notifyMentions(tx, mentionIds, await mentionTitle(tx, userId, c), body, mentionLink(msg!));
    await changed(conversationId, tx);
    return msg!;
  });
  const me = await db.query.users.findFirst({ where: eq(U.id, userId), columns: { displayName: true } });
  return (await toDto(userId, [{ ...row, senderName: me?.displayName ?? "" }]))[0]!;
}

/**
 * Mentions follow the edited text: people whose "@Name" is still in it stay mentioned, members newly named in it
 * are mentioned (and only they are notified); the others' notifications go, and the rest show the new text.
 */
export async function editMessage(userId: string, messageId: string, body: string) {
  if (!editLimit.take(userId, EDITS_PER_MINUTE)) throw tooFast();
  const { msg, c } = await messageFor(userId, messageId);
  if (msg.deletedAt) throw notFound("Message");
  if (msg.senderId !== userId) throw new AppError("forbidden", "You can only edit your own messages");
  const text = cleanBody(body);
  const db = getDb();
  const members = await db.select({ id: U.id, name: U.displayName }).from(M).innerJoin(U, eq(U.id, M.userId))
    .where(and(eq(M.conversationId, c.id), ne(M.userId, userId), activeIn(c.orgId)));
  const mentions = members.filter((m) => m.name && text.includes(`@${m.name}`)).map((m) => m.id).slice(0, 50);
  const added = mentions.filter((id) => !msg.mentions.includes(id));
  const dropped = msg.mentions.filter((id) => !mentions.includes(id));
  const kept = mentions.filter((id) => msg.mentions.includes(id));
  const link = mentionLink(msg);
  await db.transaction(async (tx) => {
    await tx.update(MSG).set({ body: text, mentions, editedAt: new Date() }).where(eq(MSG.id, messageId));
    if (dropped.length) await tx.delete(N).where(and(inArray(N.userId, dropped), eq(N.kind, "chat"), eq(N.link, link)));
    if (kept.length) await tx.update(N).set({ body: clip(text) }).where(and(inArray(N.userId, kept), eq(N.kind, "chat"), eq(N.link, link)));
    if (added.length) await notifyMentions(tx, added, await mentionTitle(tx, userId, c), text, link);
    await changed(msg.conversationId, tx);
  });
  return { ok: true };
}

export async function deleteMessage(userId: string, messageId: string) {
  if (!deleteLimit.take(userId, DELETES_PER_MINUTE)) throw tooFast();
  const { msg } = await messageFor(userId, messageId);
  if (msg.deletedAt) return { ok: true };
  if (msg.senderId !== userId) throw new AppError("forbidden", "You can only delete your own messages");
  await getDb().transaction(async (tx) => {
    await tx.update(MSG).set({ body: "", mentions: [], deletedAt: new Date() }).where(eq(MSG.id, messageId));
    // Its text stays in no one's notifications.
    if (msg.mentions.length) await tx.delete(N).where(and(inArray(N.userId, msg.mentions), eq(N.kind, "chat"), eq(N.link, mentionLink(msg))));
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
  if (!reactionLimit.take(userId, REACTIONS_PER_MINUTE)) throw tooFast();
  const { msg } = await messageFor(userId, messageId);
  if (msg.deletedAt) throw notFound("Message");
  const reacted = await getDb().transaction(async (tx) => {
    // Reactions to one message take turns, so adds at the same moment can't pass the cap on different emojis together.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`chat-reactions:${messageId}`}))`);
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

const TOO_MANY_DRAFTS = "You have too many files waiting to be sent. Send or remove some first.";
const CHAT_STORAGE_FULL = "You've used all the storage for files in chat. Delete messages with files you no longer need first.";

/** The person's chat files: bytes of all (sent and drafts) and the number of drafts. */
async function chatFileUse(db: DBOrTx, userId: string) {
  const [row] = await db.select({
    bytes: sql<number>`coalesce(sum(${F.sizeBytes}), 0)::float8`,
    drafts: sql<number>`(count(*) filter (where ${F.ownerKind} = 'chat-draft'))::int`,
  }).from(F).where(and(eq(F.uploadedBy, userId), inArray(F.ownerKind, ["chat", "chat-draft"])));
  return { bytes: Number(row?.bytes ?? 0), drafts: row?.drafts ?? 0 };
}

function checkFileUse(use: { bytes: number; drafts: number }, size: number) {
  if (use.drafts >= MAX_DRAFT_FILES) throw new AppError("invalid_input", TOO_MANY_DRAFTS);
  if (use.bytes + size > CHAT_FILE_QUOTA_BYTES) throw new AppError("quota_exceeded", CHAT_STORAGE_FULL);
}

/**
 * A file for a message not sent yet: kept as the person's draft in the conversation until the message takes it.
 * The routes check membership before reading the upload (requireMember), and this checks it again.
 */
export async function uploadDraftFile(userId: string, conversationId: string, file: { name: string; type: string; data: Buffer }) {
  await requireMember(userId, conversationId);
  if (!file.data.length) throw new AppError("invalid_input", "The file is empty");
  if (file.data.length > MAX_APP_FILE_BYTES) throw new AppError("quota_exceeded", `Files are limited to ${MAX_APP_FILE_BYTES / 1024 / 1024} MB`);
  if (!uploadLimit.take(userId, UPLOADS_PER_HOUR) || !uploadBytes.take(userId, file.data.length, UPLOAD_BYTES_PER_HOUR)) throw tooFast();
  const db = getDb();
  // Drafts never sent (the window closed before sending) go after a day (and everyone's hourly: sweepChatFiles).
  await db.delete(F).where(and(eq(F.ownerKind, "chat-draft"), eq(F.uploadedBy, userId), lt(F.createdAt, new Date(Date.now() - DRAFT_TTL_MS))));
  checkFileUse(await chatFileUse(db, userId), file.data.length); // early, before scanning and storing
  const filename = (file.name || "file").replace(/[\r\n"\\/]/g, "_").slice(0, 255);
  const scanStatus = await scanUpload(file.data, filename); // throws for a virus or an unreachable scanner, before storing
  const { key } = await blobStore().put(file.data);
  // Checked again under a lock per person, so uploads at the same time can't pass the limits together. A refused
  // file's blob is left to the blob sweep.
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`chat-files:${userId}`}))`);
    checkFileUse(await chatFileUse(tx, userId), file.data.length);
    const [row] = await tx.insert(F).values({
      ownerKind: "chat-draft", ownerId: conversationId, uploadedBy: userId, filename, contentType: file.type || "application/octet-stream",
      sizeBytes: file.data.length, blobKey: key, scanStatus,
    }).returning(fileColumns);
    return row!;
  });
}

/**
 * Hourly (maintenance job): drafts not sent within a day, and files whose message or conversation is gone. Their
 * blobs go with the blob sweep.
 */
export async function sweepChatFiles() {
  const db = getDb();
  await db.delete(F).where(and(eq(F.ownerKind, "chat-draft"), lt(F.createdAt, new Date(Date.now() - DRAFT_TTL_MS))));
  await db.execute(sql`delete from app_files f where f.owner_kind = 'chat-draft' and not exists (select 1 from chat_conversations c where c.id = f.owner_id)`);
  await db.execute(sql`delete from app_files f where f.owner_kind = 'chat' and not exists (select 1 from chat_messages x where x.id = f.owner_id and x.deleted_at is null)`);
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
export async function typing(userId: string, conversationId: string, parentId: string | null = null) {
  const { c } = await requireMember(userId, conversationId);
  if (!typings.take(userId, 40)) return { ok: true };
  const db = getDb();
  // Only a thread of this conversation (a top-level message in it); anything else isn't passed on.
  if (parentId) {
    const [parent] = await db.select({ id: MSG.id }).from(MSG).where(and(eq(MSG.id, parentId), eq(MSG.conversationId, conversationId), isNull(MSG.parentId))).limit(1);
    if (!parent) return { ok: true };
  }
  const [ids, me] = await Promise.all([
    db.select({ u: M.userId }).from(M).where(and(eq(M.conversationId, conversationId), activeIn(c.orgId))).limit(MAX_EVENT_USERS + 1),
    db.query.users.findFirst({ where: eq(U.id, userId), columns: { displayName: true } }),
  ]);
  const userIds = ids.map((r) => r.u);
  await publish({ type: "chat.typing", conversationId, orgId: c.orgId, parentId, userId, name: clip(me?.displayName ?? "", 60), ...(userIds.length <= MAX_EVENT_USERS ? { userIds } : {}) });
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
    listConversations(userId, "all", { pinnedOnly: true, limit: MAX_LIST }),
    messageList(userId, sql`exists (select 1 from chat_message_pins pn where pn.message_id = ${MSG.id} and pn.user_id = ${userId})`, 100),
  ]);
  return { conversations, messages };
}

/** Messages that @mention the person, newest first. */
export const listMentions = (userId: string) => messageList(userId, sql`${MSG.mentions} @> array[${userId}::uuid]`, 50);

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

/**
 * Unread counts for the rail badge: messages in conversations (not muted) and threads with unread replies, over
 * all the person's conversations (two aggregate queries, not the lists).
 */
export async function summary(userId: string) {
  const orgs = await activeOrgIds(userId);
  if (!orgs.length) return { unread: 0, chats: 0, channels: 0, threads: 0 };
  const inOrgs = sql`${`{${orgs.join(",")}}`}::uuid[]`;
  const db = getDb();
  const [byKind, threads] = await Promise.all([
    db.execute<{ kind: string; n: number }>(sql`
      select c.kind, count(*)::int as n from chat_members m
      join chat_conversations c on c.id = m.conversation_id and c.org_id = any(${inOrgs})
      join chat_messages x on x.conversation_id = m.conversation_id and x.parent_id is null and x.deleted_at is null
        and x.created_at > m.last_read_at and x.sender_id is distinct from ${userId}
      where m.user_id = ${userId} and not m.muted
      group by c.kind`),
    // Threads the person started or replied in (as listThreads) with a reply from someone else since they read it.
    db.execute<{ n: number }>(sql`
      select count(*)::int as n from (select distinct coalesce(s.parent_id, s.id) as id from chat_messages s where s.sender_id = ${userId}) mine
      join chat_messages p on p.id = mine.id and p.parent_id is null and p.deleted_at is null
      join chat_members m on m.conversation_id = p.conversation_id and m.user_id = ${userId}
      join chat_conversations c on c.id = p.conversation_id and c.org_id = any(${inOrgs})
      left join chat_thread_reads tr on tr.parent_id = p.id and tr.user_id = ${userId}
      where exists (select 1 from chat_messages r where r.parent_id = p.id and r.deleted_at is null
        and r.sender_id is distinct from ${userId} and r.created_at > coalesce(tr.last_read_at, '-infinity'::timestamptz))`),
  ]);
  const count = (kinds: string[]) => byKind.rows.filter((r) => kinds.includes(r.kind)).reduce((n, r) => n + Number(r.n), 0);
  const chats = count(["dm", "group"]), channels = count(["channel"]), threadCount = Number(threads.rows[0]?.n ?? 0);
  return { unread: chats + channels + threadCount, chats, channels, threads: threadCount };
}

/** Messages are searched by substring from this many characters (shorter can't use the trigram index). */
export const MIN_MESSAGE_SEARCH = 3;

export async function search(userId: string, q: string) {
  const text = q.trim();
  if (!text) return { people: [], conversations: [], channels: [], messages: [] };
  const lower = text.toLowerCase();
  const [people, convs, channels, messages] = await Promise.all([
    listPeople(userId, text, 8),
    listConversations(userId, "all", { limit: MAX_LIST }),
    browseChannels(userId, text),
    [...text].length >= MIN_MESSAGE_SEARCH ? messageList(userId, ilike(MSG.body, escapeLike(text)), 20) : Promise.resolve([]),
  ]);
  return {
    people,
    conversations: convs.filter((c) => c.title.toLowerCase().includes(lower) || (c.members ?? []).some((m) => m.name.toLowerCase().includes(lower))).slice(0, 10),
    channels: channels.slice(0, 10),
    messages,
  };
}
