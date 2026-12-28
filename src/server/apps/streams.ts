/**
 * Streams: organization-scoped team groups with posts, comments, likes,
 * @mentions and email sharing. Every read/write checks group membership
 * (non-members get 404 so groups cannot be probed). Shared emails are stored
 * as sanitized snapshots so the sharer's mailbox stays private.
 */
import { claimOnce } from "../mail/once";
import { renderMarkdown } from "./markdown";
import { deleteFilesOf, filesOfPosts } from "./app-files";
import { insertPoll, parsePoll, pollsOfPosts, registerStreamPollRoutes, type PollInput, type PollView } from "./stream-polls";
import { registerGroupSpaceRoutes } from "./group-spaces";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { requireMailbox } from "../auth/authz";
import { sanitizeEmailHtml, textToHtml } from "../mail/sanitize";
import type { RouteRegistrar } from "../api/router";

const uuid = z.string().uuid();
const COLORS = ["#2563eb", "#16a34a", "#d92d20", "#9334e6", "#e8710a", "#0891b2", "#4b5563"];

async function orgOf(userId: string) {
  const m = await getDb().query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.status, "active")) });
  if (!m) throw new AppError("forbidden", "You are not a member of an organization");
  return m.orgId;
}

export async function membership(userId: string, groupId: string) {
  const m = await getDb().query.streamMembers.findFirst({ where: and(eq(schema.streamMembers.groupId, groupId), eq(schema.streamMembers.userId, userId)) });
  if (!m) throw notFound("Group");
  return m;
}
async function requireModerator(userId: string, groupId: string) {
  const m = await membership(userId, groupId);
  if (m.role !== "moderator") throw new AppError("forbidden", "Only group moderators can do this");
  return m;
}

/** Resolve emails to users of the same organization (others are reported back, never added). */
async function resolveOrgUsers(orgId: string, emails: string[]) {
  const clean = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!clean.length) return { found: [] as { id: string; email: string }[], missing: [] as string[] };
  const rows = await getDb().select({ id: schema.users.id, email: schema.users.email }).from(schema.users)
    .innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.status, "active"), inArray(schema.users.email, clean)));
  return { found: rows, missing: clean.filter((e) => !rows.some((r) => r.email.toLowerCase() === e)) };
}

/**
 * Renders the Markdown subset (escaped, links only http/https; see markdown.ts), then highlights @mentions of the
 * given members. Only text between tags is touched, and not inside code: a name in a link's address, in an
 * attribute or in a code sample stays as it is (a span there would break the markup).
 */
export function renderPostHtml(text: string, mentioned: { displayName: string }[]): string {
  const html = renderMarkdown(text);
  const names = [...mentioned].sort((a, b) => b.displayName.length - a.displayName.length)
    .map((m) => `@${m.displayName.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")}`);
  if (!names.length) return html;
  let inCode = 0;
  // Tags and the text between them; the markup comes from renderMarkdown, so a "<" in text is always escaped.
  return html.split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith("<")) {
      const tag = /^<(\/?)(code|pre)\b/i.exec(part);
      if (tag) inCode = Math.max(0, inCode + (tag[1] ? -1 : 1));
      return part;
    }
    if (inCode || !part) return part;
    // Longest names first, so "@Ann Lee" wins over "@Ann"; a highlighted name isn't looked at again.
    let out = [part];
    for (const n of names) {
      out = out.flatMap((seg) => (seg.startsWith('<span class="mention">') ? [seg] : seg.split(n).flatMap((x, i) => (i ? [`<span class="mention">${n}</span>`, x] : [x]))));
    }
    return out.join("");
  }).join("");
}

async function validMentions(groupId: string, ids: string[]) {
  if (!ids.length) return [];
  return getDb().select({ id: schema.users.id, displayName: schema.users.displayName }).from(schema.streamMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.streamMembers.userId))
    .where(and(eq(schema.streamMembers.groupId, groupId), inArray(schema.streamMembers.userId, [...new Set(ids)].slice(0, 50))));
}

async function notify(tx: DBOrTx, userIds: string[], title: string, body: string | null, link: string) {
  const unique = [...new Set(userIds)];
  if (!unique.length) return;
  await tx.insert(schema.notifications).values(unique.map((userId) => ({ userId, kind: "stream", title, body, link })));
  for (const userId of unique) await publish({ type: "notification", userId, title }, tx);
}

const changed = (groupId: string, tx?: DBOrTx) => publish({ type: "stream.changed", groupId }, tx);

// ================================================================ service functions (exported for tests)
export async function createGroup(userId: string, input: { name: string; description: string; memberEmails: string[] }) {
  const orgId = await orgOf(userId);
  const db = getDb();
  const count = (await db.select({ n: sql<number>`count(*)::int` }).from(schema.streamGroups).where(eq(schema.streamGroups.orgId, orgId)))[0]?.n ?? 0;
  const { found, missing } = await resolveOrgUsers(orgId, input.memberEmails);
  const group = await db.transaction(async (tx) => {
    const [g] = await tx.insert(schema.streamGroups).values({ orgId, name: input.name, description: input.description, color: COLORS[count % COLORS.length]!, createdBy: userId }).returning();
    await tx.insert(schema.streamMembers).values([{ groupId: g!.id, userId, role: "moderator" as const }, ...found.filter((u) => u.id !== userId).map((u) => ({ groupId: g!.id, userId: u.id }))]);
    const me = await tx.query.users.findFirst({ where: eq(schema.users.id, userId) });
    await notify(tx, found.map((u) => u.id).filter((id) => id !== userId), `${me?.displayName ?? "Someone"} added you to "${input.name}"`, null, `streams:${g!.id}`);
    return g!;
  });
  return { group, missing };
}

/** Thrown by createPost when its `onceKey` was claimed already: the post exists from an earlier try. */
export class AlreadyPosted extends Error {}

/**
 * `onceKey` (mail to a posting address): claimed in the post's own transaction, so a resent message never posts
 * twice and a crash can't leave the claim without its post.
 */
export async function createPost(userId: string, input: { groupId: string; text: string; mentions: string[]; share?: { mailboxId: string; messageId: string }; withFiles?: boolean; poll?: PollInput }, opts?: { onceKey?: string }) {
  await membership(userId, input.groupId);
  const poll = input.poll ? parsePoll(input.poll) : null;
  let sharedEmail: typeof schema.streamPosts.$inferInsert["sharedEmail"] = null;
  if (input.share) {
    const mb = await requireMailbox(userId, input.share.mailboxId, "read");
    const msg = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.id, input.share.messageId), eq(schema.messages.mailboxId, mb.mailboxId)) });
    if (!msg) throw notFound("Message");
    const html = msg.htmlBody ? sanitizeEmailHtml(msg.htmlBody, { allowRemoteImages: false }).html : textToHtml(msg.textBody ?? "");
    sharedEmail = { subject: msg.subject, from: msg.fromName ? `${msg.fromName} <${msg.fromAddress}>` : msg.fromAddress ?? "", date: (msg.sentAt ?? msg.receivedAt).toISOString(), html: html.slice(0, 500_000), snippet: msg.snippet };
  }
  // A post may be only files (the client adds them right after creating it) or only a poll (sent with it).
  if (!input.text.trim() && !sharedEmail && !input.withFiles && !poll) throw new AppError("invalid_input", "Write something to post");
  const mentioned = await validMentions(input.groupId, input.mentions);
  return getDb().transaction(async (tx) => {
    if (opts?.onceKey && !(await claimOnce(opts.onceKey, tx))) throw new AlreadyPosted();
    const [post] = await tx.insert(schema.streamPosts).values({ groupId: input.groupId, authorId: userId, text: input.text, html: renderPostHtml(input.text, mentioned), sharedEmail }).returning();
    if (poll) await insertPoll(tx, post!.id, userId, poll);
    const me = await tx.query.users.findFirst({ where: eq(schema.users.id, userId) });
    const group = await tx.query.streamGroups.findFirst({ where: eq(schema.streamGroups.id, input.groupId) });
    await notify(tx, mentioned.map((m) => m.id).filter((id) => id !== userId), `${me?.displayName} mentioned you in "${group?.name}"`, input.text.slice(0, 140) || null, `streams:${input.groupId}`);
    await changed(input.groupId, tx);
    return post!;
  });
}

export async function addComment(userId: string, postId: string, text: string, mentions: string[]) {
  const post = await getDb().query.streamPosts.findFirst({ where: eq(schema.streamPosts.id, postId) });
  if (!post) throw notFound("Post");
  await membership(userId, post.groupId);
  const mentioned = await validMentions(post.groupId, mentions);
  return getDb().transaction(async (tx) => {
    const [c] = await tx.insert(schema.streamComments).values({ postId, authorId: userId, text, html: renderPostHtml(text, mentioned) }).returning();
    const me = await tx.query.users.findFirst({ where: eq(schema.users.id, userId) });
    const recipients = [...mentioned.map((m) => m.id), ...(post.authorId ? [post.authorId] : [])].filter((id) => id !== userId);
    await notify(tx, recipients, `${me?.displayName} commented on a post`, text.slice(0, 140), `streams:${post.groupId}`);
    await changed(post.groupId, tx);
    return c!;
  });
}

export async function feed(userId: string, opts: { groupId?: string; before?: Date; limit?: number }) {
  const db = getDb();
  const myGroups = await db.select({ groupId: schema.streamMembers.groupId, role: schema.streamMembers.role }).from(schema.streamMembers).where(eq(schema.streamMembers.userId, userId));
  if (opts.groupId && !myGroups.some((g) => g.groupId === opts.groupId)) throw notFound("Group");
  const ids = opts.groupId ? [opts.groupId] : myGroups.map((g) => g.groupId);
  if (!ids.length) return { posts: [], nextBefore: null };
  const limit = Math.min(opts.limit ?? 20, 50);
  const posts = await db.select({
    post: schema.streamPosts, authorName: schema.users.displayName, authorEmail: schema.users.email,
    groupName: schema.streamGroups.name, groupColor: schema.streamGroups.color,
  }).from(schema.streamPosts)
    .leftJoin(schema.users, eq(schema.users.id, schema.streamPosts.authorId))
    .innerJoin(schema.streamGroups, eq(schema.streamGroups.id, schema.streamPosts.groupId))
    .where(and(inArray(schema.streamPosts.groupId, ids), opts.before ? lt(schema.streamPosts.createdAt, opts.before) : undefined))
    .orderBy(...(opts.groupId && !opts.before ? [desc(schema.streamPosts.pinned)] : []), desc(schema.streamPosts.createdAt)).limit(limit + 1);
  const page = posts.slice(0, limit);
  const postIds = page.map((p) => p.post.id);
  const [comments, likes, files, polls] = postIds.length ? await Promise.all([
    db.select({ c: schema.streamComments, authorName: schema.users.displayName }).from(schema.streamComments)
      .leftJoin(schema.users, eq(schema.users.id, schema.streamComments.authorId)).where(inArray(schema.streamComments.postId, postIds)).orderBy(schema.streamComments.createdAt),
    db.select({ postId: schema.streamLikes.postId, userId: schema.streamLikes.userId, name: schema.users.displayName }).from(schema.streamLikes)
      .innerJoin(schema.users, eq(schema.users.id, schema.streamLikes.userId)).where(inArray(schema.streamLikes.postId, postIds)),
    filesOfPosts(postIds),
    pollsOfPosts(userId, postIds),
  ]) : [[], [], [], new Map<string, PollView>()];
  const roleIn = new Map(myGroups.map((g) => [g.groupId, g.role]));
  return {
    posts: page.map(({ post, ...rest }) => ({
      ...post, ...rest, canModerate: roleIn.get(post.groupId) === "moderator", mine: post.authorId === userId,
      likes: likes.filter((l) => l.postId === post.id).map((l) => l.name), likedByMe: likes.some((l) => l.postId === post.id && l.userId === userId),
      files: files.filter((f) => f.ownerId === post.id).map(({ ownerId: _o, ...f }) => f),
      poll: polls.get(post.id) ?? null,
      comments: comments.filter((c) => c.c.postId === post.id).map((c) => ({ ...c.c, authorName: c.authorName, mine: c.c.authorId === userId })),
    })),
    nextBefore: posts.length > limit ? page[page.length - 1]!.post.createdAt.toISOString() : null,
  };
}

/** Before a group goes (its posts are deleted with it): the posts' files. */
async function deleteGroupFiles(groupId: string) {
  const ids = (await getDb().select({ id: schema.streamPosts.id }).from(schema.streamPosts).where(eq(schema.streamPosts.groupId, groupId))).map((p) => p.id);
  await deleteFilesOf("post", ids);
}

// ================================================================ routes
export function registerStreamRoutes(route: RouteRegistrar) {
  registerStreamPollRoutes(route);
  registerGroupSpaceRoutes(route);
  const db = () => getDb();
  const textSchema = z.string().max(20_000);
  const mentionsSchema = z.array(uuid).max(50).default([]);

  route("GET", "streams/groups", async ({ user }) => {
    const rows = await db().select({ g: schema.streamGroups, role: schema.streamMembers.role, lastReadAt: schema.streamMembers.lastReadAt }).from(schema.streamMembers)
      .innerJoin(schema.streamGroups, eq(schema.streamGroups.id, schema.streamMembers.groupId)).where(eq(schema.streamMembers.userId, user.userId)).orderBy(schema.streamGroups.name);
    if (!rows.length) return [];
    const ids = rows.map((r) => r.g.id);
    const [counts, unread] = await Promise.all([
      db().select({ groupId: schema.streamMembers.groupId, n: sql<number>`count(*)::int` }).from(schema.streamMembers).where(inArray(schema.streamMembers.groupId, ids)).groupBy(schema.streamMembers.groupId),
      db().execute<{ group_id: string; n: number }>(sql`
        select p.group_id, count(*)::int as n from stream_posts p join stream_members m on m.group_id = p.group_id and m.user_id = ${user.userId}
        where p.created_at > m.last_read_at and (p.author_id is null or p.author_id <> ${user.userId}) group by p.group_id`),
    ]);
    return rows.map((r) => ({ ...r.g, role: r.role, memberCount: counts.find((c) => c.groupId === r.g.id)?.n ?? 0, unread: unread.rows.find((u) => u.group_id === r.g.id)?.n ?? 0 }));
  });
  route("POST", "streams/groups", async ({ user, body }) => {
    const v = z.object({ name: z.string().trim().min(1).max(80), description: z.string().max(500).default(""), memberEmails: z.array(z.string()).max(500).default([]) }).parse(body);
    return createGroup(user.userId, v);
  });
  route("GET", "streams/groups/:id", async ({ user, params }) => {
    const id = uuid.parse(params.id);
    const me = await membership(user.userId, id);
    const g = await db().query.streamGroups.findFirst({ where: eq(schema.streamGroups.id, id) });
    const members = await db().select({ userId: schema.users.id, displayName: schema.users.displayName, email: schema.users.email, role: schema.streamMembers.role })
      .from(schema.streamMembers).innerJoin(schema.users, eq(schema.users.id, schema.streamMembers.userId)).where(eq(schema.streamMembers.groupId, id)).orderBy(schema.users.displayName);
    return { ...g, role: me.role, members };
  });
  route("PATCH", "streams/groups/:id", async ({ user, params, body }) => {
    const id = uuid.parse(params.id);
    await requireModerator(user.userId, id);
    const v = z.object({ name: z.string().trim().min(1).max(80).optional(), description: z.string().max(500).optional() }).parse(body);
    await db().update(schema.streamGroups).set(v).where(eq(schema.streamGroups.id, id));
    await changed(id);
    return { ok: true };
  });
  route("DELETE", "streams/groups/:id", async ({ user, params }) => {
    const id = uuid.parse(params.id);
    await requireModerator(user.userId, id);
    await deleteGroupFiles(id);
    await db().delete(schema.streamGroups).where(eq(schema.streamGroups.id, id));
    return { ok: true };
  });
  route("POST", "streams/groups/:id/members", async ({ user, params, body }) => {
    const id = uuid.parse(params.id);
    await requireModerator(user.userId, id);
    const { emails, role } = z.object({ emails: z.array(z.string()).min(1).max(500), role: z.enum(["member", "moderator"]).default("member") }).parse(body);
    const { found, missing } = await resolveOrgUsers(await orgOf(user.userId), emails);
    if (role === "member") {
      // Made a member again: someone must still be able to moderate the group (as when the last moderator leaves).
      const demoted = new Set(found.map((u) => u.id));
      const mods = await db().select({ userId: schema.streamMembers.userId }).from(schema.streamMembers).where(and(eq(schema.streamMembers.groupId, id), eq(schema.streamMembers.role, "moderator")));
      if (mods.length && mods.every((m) => demoted.has(m.userId))) throw new AppError("invalid_input", "Make another member a moderator before the last moderator steps down");
    }
    if (found.length) await db().insert(schema.streamMembers).values(found.map((u) => ({ groupId: id, userId: u.id, role }))).onConflictDoUpdate({ target: [schema.streamMembers.groupId, schema.streamMembers.userId], set: { role } });
    const g = await db().query.streamGroups.findFirst({ where: eq(schema.streamGroups.id, id) });
    await notify(db(), found.map((u) => u.id).filter((x) => x !== user.userId), `You were added to "${g?.name}"`, null, `streams:${id}`);
    await changed(id);
    return { added: found.length, missing };
  });
  route("DELETE", "streams/groups/:id/members/:userId", async ({ user, params }) => {
    const id = uuid.parse(params.id), target = uuid.parse(params.userId);
    if (target !== user.userId) await requireModerator(user.userId, id); else await membership(user.userId, id);
    const mods = await db().select().from(schema.streamMembers).where(and(eq(schema.streamMembers.groupId, id), eq(schema.streamMembers.role, "moderator")));
    if (mods.length === 1 && mods[0]!.userId === target) {
      const others = await db().select().from(schema.streamMembers).where(and(eq(schema.streamMembers.groupId, id), sql`${schema.streamMembers.userId} <> ${target}`));
      if (others.length) throw new AppError("invalid_input", "Make another member a moderator before the last moderator leaves");
    }
    await db().delete(schema.streamMembers).where(and(eq(schema.streamMembers.groupId, id), eq(schema.streamMembers.userId, target)));
    const remaining = await db().select().from(schema.streamMembers).where(eq(schema.streamMembers.groupId, id));
    if (!remaining.length) { await deleteGroupFiles(id); await db().delete(schema.streamGroups).where(eq(schema.streamGroups.id, id)); }
    await changed(id);
    return { ok: true };
  });
  route("PUT", "streams/groups/:id/post-by-email", async ({ user, params, body }) => {
    const id = uuid.parse(params.id);
    const { on } = z.object({ on: z.boolean() }).parse(body);
    const { setPostByEmail } = await import("./stream-email");
    const r = await setPostByEmail(user.userId, id, on);
    await changed(id);
    return r;
  });
  route("POST", "streams/groups/:id/read", async ({ user, params }) => {
    const id = uuid.parse(params.id);
    await membership(user.userId, id);
    await db().update(schema.streamMembers).set({ lastReadAt: new Date() }).where(and(eq(schema.streamMembers.groupId, id), eq(schema.streamMembers.userId, user.userId)));
    return { ok: true };
  });
  route("GET", "streams/org-users", async ({ user, query }) => {
    const q = (query.get("q") ?? "").trim().toLowerCase();
    const orgId = await orgOf(user.userId);
    return db().select({ id: schema.users.id, displayName: schema.users.displayName, email: schema.users.email }).from(schema.users)
      .innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
      .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.status, "active"), q ? sql`(${schema.users.displayName} ilike ${`%${q}%`} or ${schema.users.email}::text ilike ${`%${q}%`})` : undefined))
      .orderBy(schema.users.displayName).limit(20);
  });

  route("GET", "streams/feed", async ({ user, query }) => feed(user.userId, {
    groupId: query.get("groupId") ? uuid.parse(query.get("groupId")) : undefined,
    before: query.get("before") ? z.coerce.date().parse(query.get("before")) : undefined,
  }));
  route("POST", "streams/posts", async ({ user, body }) => {
    const v = z.object({ groupId: uuid, text: textSchema.default(""), mentions: mentionsSchema, share: z.object({ mailboxId: uuid, messageId: uuid }).optional(), withFiles: z.boolean().default(false), poll: z.record(z.string(), z.unknown()).optional(),
      // Clients from before polls were sent with the post create an empty post with withPoll and add the poll
      // right after (streams/posts/:id/poll), as with files: still accepted.
      withPoll: z.boolean().default(false) }).parse(body);
    const { withPoll, ...rest } = v;
    return createPost(user.userId, { ...rest, withFiles: rest.withFiles || (withPoll && !rest.poll), poll: rest.poll as PollInput | undefined });
  });
  route("PATCH", "streams/posts/:id", async ({ user, params, body }) => {
    const post = await db().query.streamPosts.findFirst({ where: eq(schema.streamPosts.id, uuid.parse(params.id)) });
    if (!post) throw notFound("Post");
    await membership(user.userId, post.groupId);
    if (post.authorId !== user.userId) throw new AppError("forbidden", "You can only edit your own posts");
    if (post.activity) throw new AppError("forbidden", "Activity entries can't be edited");
    const { text, mentions } = z.object({ text: textSchema, mentions: mentionsSchema }).parse(body);
    await db().update(schema.streamPosts).set({ text, html: renderPostHtml(text, await validMentions(post.groupId, mentions)), editedAt: new Date() }).where(eq(schema.streamPosts.id, post.id));
    await changed(post.groupId);
    return { ok: true };
  });
  route("DELETE", "streams/posts/:id", async ({ user, params }) => {
    const post = await db().query.streamPosts.findFirst({ where: eq(schema.streamPosts.id, uuid.parse(params.id)) });
    if (!post) throw notFound("Post");
    const m = await membership(user.userId, post.groupId);
    if (post.authorId !== user.userId && m.role !== "moderator") throw new AppError("forbidden", "Only the author or a moderator can delete this post");
    await db().delete(schema.streamPosts).where(eq(schema.streamPosts.id, post.id));
    await deleteFilesOf("post", [post.id]);
    await changed(post.groupId);
    return { ok: true };
  });
  route("POST", "streams/posts/:id/pin", async ({ user, params, body }) => {
    const post = await db().query.streamPosts.findFirst({ where: eq(schema.streamPosts.id, uuid.parse(params.id)) });
    if (!post) throw notFound("Post");
    await requireModerator(user.userId, post.groupId);
    const { pinned } = z.object({ pinned: z.boolean() }).parse(body);
    await db().update(schema.streamPosts).set({ pinned }).where(eq(schema.streamPosts.id, post.id));
    await changed(post.groupId);
    return { ok: true };
  });
  route("POST", "streams/posts/:id/like", async ({ user, params }) => {
    const post = await db().query.streamPosts.findFirst({ where: eq(schema.streamPosts.id, uuid.parse(params.id)) });
    if (!post) throw notFound("Post");
    await membership(user.userId, post.groupId);
    const existing = await db().query.streamLikes.findFirst({ where: and(eq(schema.streamLikes.postId, post.id), eq(schema.streamLikes.userId, user.userId)) });
    if (existing) await db().delete(schema.streamLikes).where(and(eq(schema.streamLikes.postId, post.id), eq(schema.streamLikes.userId, user.userId)));
    else {
      await db().insert(schema.streamLikes).values({ postId: post.id, userId: user.userId });
      if (post.authorId && post.authorId !== user.userId) {
        const me = await db().query.users.findFirst({ where: eq(schema.users.id, user.userId) });
        await notify(db(), [post.authorId], `${me?.displayName} liked your post`, post.text.slice(0, 140) || null, `streams:${post.groupId}`);
      }
    }
    await changed(post.groupId);
    return { liked: !existing };
  });
  route("POST", "streams/posts/:id/comments", async ({ user, params, body }) => {
    const { text, mentions } = z.object({ text: z.string().trim().min(1, "Write a comment").max(10_000), mentions: mentionsSchema }).parse(body);
    return addComment(user.userId, uuid.parse(params.id), text, mentions);
  });
  route("DELETE", "streams/comments/:id", async ({ user, params }) => {
    const c = await db().query.streamComments.findFirst({ where: eq(schema.streamComments.id, uuid.parse(params.id)) });
    if (!c) throw notFound("Comment");
    const post = await db().query.streamPosts.findFirst({ where: eq(schema.streamPosts.id, c.postId) });
    const m = await membership(user.userId, post!.groupId);
    if (c.authorId !== user.userId && m.role !== "moderator") throw new AppError("forbidden", "Only the author or a moderator can delete this comment");
    await db().delete(schema.streamComments).where(eq(schema.streamComments.id, c.id));
    await changed(post!.groupId);
    return { ok: true };
  });
}
