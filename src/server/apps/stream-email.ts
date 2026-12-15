/**
 * Post to a Streams group by email. A moderator turns it on and the group gets its own
 * address (streams.<random>@<the organization's primary domain>). Mail sent to it by a member
 * of the group, from their own mailbox, becomes a post by that member:
 * - the subject (if any) is the post's first line, in bold, then the text of the message
 *   without quoted replies or the signature; "@Name" mentions of members notify them;
 * - attachments (not inline pictures) become the post's files: virus-scanned, 25 MB and 20 at most.
 * The sender must be proven: mail from this server's own people (submitted by them), or mail that
 * passes DMARC for their address. Anyone else is refused, so knowing the address isn't enough.
 * Turning it off, or making a new address, ends the old one at once.
 */
import { and, eq, isNotNull } from "drizzle-orm";
import type { ParsedMail } from "mailparser";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { randomToken } from "../security/crypto";
import { addFile, MAX_APP_FILE_BYTES, MAX_FILES_PER_ITEM } from "./app-files";
import { releaseOnce } from "../mail/once";
import { AlreadyPosted, createPost, membership } from "./streams";

async function requireModerator(userId: string, groupId: string) {
  const m = await membership(userId, groupId);
  if (m.role !== "moderator") throw new AppError("forbidden", "Only group moderators can do this");
}

/** On (a new address, replacing any old one) or off. */
export async function setPostByEmail(userId: string, groupId: string, on: boolean) {
  await requireModerator(userId, groupId);
  const db = getDb();
  const group = (await db.query.streamGroups.findFirst({ where: eq(schema.streamGroups.id, groupId) }))!;
  if (!on) {
    await db.update(schema.streamGroups).set({ postAddress: null }).where(eq(schema.streamGroups.id, groupId));
    return { postAddress: null };
  }
  const domains = await db.select().from(schema.domains)
    .where(and(eq(schema.domains.orgId, group.orgId), isNotNull(schema.domains.verifiedAt)));
  const domain = domains.find((d) => d.isPrimary && !d.aliasOfDomainId) ?? domains.find((d) => !d.aliasOfDomainId);
  if (!domain) throw new AppError("invalid_input", "Your organization needs a verified domain first");
  const token = randomToken(9).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10).padEnd(10, "0");
  const postAddress = `streams.${token}@${domain.name}`;
  await db.update(schema.streamGroups).set({ postAddress }).where(eq(schema.streamGroups.id, groupId));
  return { postAddress };
}

/** The text of a message without quoted replies, the "On … wrote:" line before them, or the signature. */
export function postTextFromMail(subject: string, body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    if (line === "-- " || line === "--") break; // signature separator
    if (/^>/.test(line)) continue;
    kept.push(line);
  }
  // Drop a trailing "On <date>, <name> wrote:" (it may wrap onto two lines) and "---- Original message ----".
  let text = kept.join("\n").replace(/(^|\n)On [^\n]*(\n[^\n]*)?\bwrote:\s*$/, "").replace(/\n-{2,}\s*(Original Message|Forwarded message)[\s\S]*$/i, "");
  text = text.replace(/\n{3,}/g, "\n\n").trim();
  const head = subject.trim().replace(/^(re|fwd?|aw|sv):\s*/i, "");
  return (head ? `**${head.replace(/\*/g, "")}**${text ? `\n\n${text}` : ""}` : text).slice(0, 20_000);
}

export type StreamMailOutcome = { ok: true; postId: string } | { ok: false; reason: string; duplicate?: true };

/**
 * Called by delivery for mail to a group's posting address. `senderMailboxId` is the mailbox
 * that owns the From address; `proven` says the sender is authenticated (local or DMARC pass). `onceKey` makes it
 * post at most once per message (claimed with the post, see createPost).
 */
export async function postFromMail(groupId: string, parsed: ParsedMail, senderMailboxId: string | null, proven: boolean, onceKey?: string): Promise<StreamMailOutcome> {
  const refused: StreamMailOutcome = { ok: false, reason: "550 5.7.1 Only members of this Streams group can post to it by email" };
  if (!proven || !senderMailboxId) return refused;
  const db = getDb();
  const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, senderMailboxId), eq(schema.mailboxAccess.permission, "owner")) });
  if (!owner) return refused;
  const member = await db.query.streamMembers.findFirst({ where: and(eq(schema.streamMembers.groupId, groupId), eq(schema.streamMembers.userId, owner.userId)) });
  if (!member) return refused;

  const text = postTextFromMail(parsed.subject ?? "", parsed.text ?? "");
  const files = parsed.attachments.filter((a) => !(a.contentDisposition === "inline" && a.cid) && a.content.length > 0 && a.content.length <= MAX_APP_FILE_BYTES).slice(0, MAX_FILES_PER_ITEM);
  if (!text && !files.length) return { ok: false, reason: "550 5.6.0 The message is empty: nothing to post" };

  // "@Display Name" of a member is a mention.
  const members = await db.select({ id: schema.users.id, displayName: schema.users.displayName }).from(schema.streamMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.streamMembers.userId)).where(eq(schema.streamMembers.groupId, groupId));
  const mentions = members.filter((m) => m.id !== owner.userId && text.includes(`@${m.displayName}`)).map((m) => m.id);

  let post: Awaited<ReturnType<typeof createPost>>;
  try { post = await createPost(owner.userId, { groupId, text, mentions, withFiles: files.length > 0 }, { onceKey }); } catch (e) {
    if (e instanceof AlreadyPosted) return { ok: false, reason: "duplicate", duplicate: true };
    throw e;
  }
  let added = 0;
  for (const a of files) {
    // A file the scanner refuses is left out; the rest of the post stays.
    await addFile({ userId: owner.userId }, "post", post.id, { name: a.filename ?? "attachment", type: a.contentType, data: a.content })
      .then(() => added++, (e: unknown) => console.warn("[streams email] file left out:", e instanceof Error ? e.message : e));
  }
  if (!text && !added) {
    await db.delete(schema.streamPosts).where(eq(schema.streamPosts.id, post.id));
    if (onceKey) await releaseOnce(onceKey).catch(() => undefined);
    return { ok: false, reason: "550 5.7.1 None of the attachments could be posted" };
  }
  return { ok: true, postId: post.id };
}

/** The group a posting address belongs to (only while it's on). */
export async function streamGroupForAddress(address: string) {
  const g = await getDb().query.streamGroups.findFirst({ where: eq(schema.streamGroups.postAddress, address), columns: { id: true, orgId: true } });
  return g ?? null;
}

export async function postAddressOf(userId: string, groupId: string) {
  await membership(userId, groupId);
  const g = await getDb().query.streamGroups.findFirst({ where: eq(schema.streamGroups.id, groupId), columns: { postAddress: true } });
  if (!g) throw notFound("Group");
  return g.postAddress;
}
