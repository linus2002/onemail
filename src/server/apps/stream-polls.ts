/**
 * Polls on Streams posts: a question with 2–10 options, single or multiple choice, open until closed early by
 * its author, the post's author or a moderator, or until its closing time. Members of the post's group vote and
 * can change their vote while it is open; everyone in the group sees the counts and who voted for what.
 * Non-members get "Post not found", like the rest of Streams. Changes publish "stream.changed".
 *
 * A new post brings its poll along (streams.ts createPost: one request, one transaction); "Add poll" adds one to
 * a post later. Votes are taken under a lock on the poll's row, so two at once can't both count on a
 * single-choice poll, nor slip in after it closed.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { SlidingWindow } from "../platform/rate-limit";
import type { RouteRegistrar } from "../api/router";
import { membership } from "./streams";

const P = schema.streamPolls, O = schema.streamPollOptions, V = schema.streamPollVotes;
export const MIN_OPTIONS = 2, MAX_OPTIONS = 10;
const uuid = z.string().uuid();

const pollInput = z.object({
  question: z.string().trim().min(1, "Write the poll's question").max(300, "A poll's question can be at most 300 characters"),
  options: z.array(z.string().trim().max(200, "A poll's option can be at most 200 characters")).max(MAX_OPTIONS, "A poll can have 2 to 10 options"),
  multiple: z.boolean().default(false),
  closesAt: z.string().datetime({ offset: true }).nullish(),
});
export type PollInput = z.input<typeof pollInput>;
const votes = new SlidingWindow(60_000);
const VOTES_PER_MINUTE = 30;

const closed = (p: { closedAt: Date | null; closesAt: Date | null }, now = Date.now()) => !!p.closedAt || (!!p.closesAt && p.closesAt.getTime() <= now);
const changed = (groupId: string) => publish({ type: "stream.changed", groupId });

async function postFor(userId: string, postId: string) {
  const post = await getDb().query.streamPosts.findFirst({ where: eq(schema.streamPosts.id, postId) });
  if (!post) throw notFound("Post");
  const member = await membership(userId, post.groupId).catch(() => null);
  if (!member) throw notFound("Post");
  return { post, member };
}

async function pollFor(userId: string, pollId: string) {
  const poll = await getDb().query.streamPolls.findFirst({ where: eq(P.id, pollId) });
  if (!poll) throw notFound("Post");
  return { poll, ...(await postFor(userId, poll.postId)) };
}

export type ParsedPoll = { question: string; options: string[]; multiple: boolean; closesAt: Date | null };

/** Checks a poll as sent: a question, 2 to 10 different options (empty ones left out), a closing time ahead. */
export function parsePoll(raw: PollInput): ParsedPoll {
  const parsed = pollInput.safeParse(raw);
  if (!parsed.success) throw new AppError("invalid_input", parsed.error.issues[0]?.message ?? "A poll can have 2 to 10 options");
  const input = parsed.data;
  const options = input.options.filter(Boolean);
  if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) throw new AppError("invalid_input", "A poll can have 2 to 10 options");
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new AppError("invalid_input", "Each option of a poll must be different");
  const closesAt = input.closesAt ? new Date(input.closesAt) : null;
  if (closesAt && closesAt.getTime() <= Date.now()) throw new AppError("invalid_input", "The closing time must be in the future");
  return { question: input.question, options, multiple: input.multiple, closesAt };
}

/** Stores a checked poll on the post, in the caller's transaction ("conflict" when the post has one). */
export async function insertPoll(tx: DBOrTx, postId: string, userId: string, poll: ParsedPoll) {
  const [row] = await tx.insert(P).values({ postId, question: poll.question, multiple: poll.multiple, closesAt: poll.closesAt, createdBy: userId }).onConflictDoNothing().returning({ id: P.id });
  if (!row) throw new AppError("conflict", "This post has a poll already");
  await tx.insert(O).values(poll.options.map((label, position) => ({ pollId: row.id, position, label })));
}

/** The post's author or a group moderator adds a poll to the post (one per post). */
export async function createPoll(userId: string, postId: string, raw: PollInput) {
  const poll = parsePoll(raw);
  const { post, member } = await postFor(userId, postId);
  if (post.authorId !== userId && member.role !== "moderator") throw new AppError("forbidden", "Only the post's author or a moderator can add a poll");
  await getDb().transaction((tx) => insertPoll(tx, postId, userId, poll));
  await changed(post.groupId);
  return (await pollsOfPosts(userId, [postId])).get(postId)!;
}

/** The person's choice, replacing any earlier one; no options takes the vote back. */
export async function vote(userId: string, pollId: string, optionIds: string[]) {
  if (!votes.take(userId, VOTES_PER_MINUTE)) throw new AppError("rate_limited", "You're doing that too often. Wait a moment and try again.");
  const { post } = await pollFor(userId, pollId);
  const chosen = [...new Set(optionIds)];
  const valid = chosen.length ? await getDb().select({ id: O.id }).from(O).where(and(eq(O.pollId, pollId), inArray(O.id, chosen))) : [];
  if (valid.length !== chosen.length) throw new AppError("invalid_input", "Choose one of the poll's options");
  await getDb().transaction(async (tx) => {
    // The poll's row, locked: votes on it go one at a time, each seeing it as it is now (closed, removed).
    const [poll] = await tx.select().from(P).where(eq(P.id, pollId)).for("update");
    if (!poll) throw notFound("Post");
    if (closed(poll)) throw new AppError("invalid_input", "This poll is closed");
    if (!poll.multiple && chosen.length > 1) throw new AppError("invalid_input", "Choose one option");
    await tx.delete(V).where(and(eq(V.pollId, pollId), eq(V.userId, userId)));
    if (chosen.length) await tx.insert(V).values(chosen.map((optionId) => ({ pollId, optionId, userId })));
  });
  await changed(post.groupId);
  return (await pollsOfPosts(userId, [post.id])).get(post.id)!;
}

/** Closes the poll now: whoever added it, the post's author or a moderator. */
export async function closePoll(userId: string, pollId: string) {
  const { poll, post, member } = await pollFor(userId, pollId);
  if (poll.createdBy !== userId && post.authorId !== userId && member.role !== "moderator") throw new AppError("forbidden", "Only the poll's author or a moderator can close it");
  if (!closed(poll)) await getDb().update(P).set({ closedAt: new Date() }).where(eq(P.id, pollId));
  await changed(post.groupId);
  return (await pollsOfPosts(userId, [post.id])).get(post.id)!;
}

/** Removes the poll and its votes (same people as closing it). */
export async function deletePoll(userId: string, pollId: string) {
  const { poll, post, member } = await pollFor(userId, pollId);
  if (poll.createdBy !== userId && post.authorId !== userId && member.role !== "moderator") throw new AppError("forbidden", "Only the poll's author or a moderator can remove it");
  await getDb().delete(P).where(eq(P.id, pollId));
  await changed(post.groupId);
  return { ok: true };
}

export type PollView = {
  id: string; question: string; multiple: boolean; closesAt: Date | null; closedAt: Date | null; closed: boolean; mineToClose: boolean;
  voters: number; options: { id: string; label: string; votes: number; mine: boolean; names: string[] }[];
};

/** The polls of these posts (by post id) as the person sees them; the caller has checked they may see the posts. */
export async function pollsOfPosts(userId: string, postIds: string[]): Promise<Map<string, PollView>> {
  const out = new Map<string, PollView>();
  if (!postIds.length) return out;
  const db = getDb();
  const polls = await db.select().from(P).where(inArray(P.postId, postIds));
  if (!polls.length) return out;
  const ids = polls.map((p) => p.id);
  const [options, votes] = await Promise.all([
    db.select().from(O).where(inArray(O.pollId, ids)).orderBy(asc(O.position)),
    db.select({ pollId: V.pollId, optionId: V.optionId, userId: V.userId, name: schema.users.displayName }).from(V)
      .innerJoin(schema.users, eq(schema.users.id, V.userId)).where(inArray(V.pollId, ids)).orderBy(asc(V.createdAt)),
  ]);
  const now = Date.now();
  for (const p of polls) {
    const mine = votes.filter((v) => v.pollId === p.id);
    out.set(p.postId, {
      id: p.id, question: p.question, multiple: p.multiple, closesAt: p.closesAt, closedAt: p.closedAt, closed: closed(p, now),
      mineToClose: p.createdBy === userId, voters: new Set(mine.map((v) => v.userId)).size,
      options: options.filter((o) => o.pollId === p.id).map((o) => {
        const of = mine.filter((v) => v.optionId === o.id);
        return { id: o.id, label: o.label, votes: of.length, mine: of.some((v) => v.userId === userId), names: of.map((v) => v.name) };
      }),
    });
  }
  return out;
}

export function registerStreamPollRoutes(route: RouteRegistrar) {
  route("POST", "streams/posts/:id/poll", ({ user, params, body }) => createPoll(user.userId, uuid.parse(params.id), body as PollInput));
  route("POST", "streams/polls/:id/vote", ({ user, params, body }) => vote(user.userId, uuid.parse(params.id), z.object({ optionIds: z.array(uuid).max(MAX_OPTIONS) }).parse(body).optionIds));
  route("POST", "streams/polls/:id/close", ({ user, params }) => closePoll(user.userId, uuid.parse(params.id)));
  route("DELETE", "streams/polls/:id", ({ user, params }) => deletePoll(user.userId, uuid.parse(params.id)));
}
