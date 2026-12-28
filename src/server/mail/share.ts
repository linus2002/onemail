/**
 * Message permalinks (Reader → Share link). A link opens a read-only copy of one message:
 * for signed-in people of the organization, or — if the mail policy allows — anyone with
 * the link. Links can expire and be revoked; only the token's hash is stored. The page is
 * the sanitized printable rendering (remote images blocked, inline images embedded);
 * attachments are offered only when the sharer chose to include them, and never infected ones.
 */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { env } from "../env";
import { hashToken, randomToken } from "../security/crypto";
import { permits, type MailboxContext } from "../auth/authz";
import { policyForMailbox } from "./policy";
import { printableHtml } from "./print";

const S = schema.messageShares;
const MAX_LINKS_PER_MESSAGE = 20;

export const shareInputSchema = z.object({
  access: z.enum(["org", "anyone"]).default("org"),
  /** Days until the link stops working; null = until revoked. */
  expiresInDays: z.number().int().min(1).max(365).nullable().default(7),
  includeAttachments: z.boolean().default(false),
});

const linkFor = (token: string) => `${env().APP_ORIGIN.replace(/\/$/, "")}/share/${token}`;

export async function createShare(ctx: MailboxContext, userId: string, messageId: string, raw: unknown) {
  if (!permits(ctx.permission, "send")) throw new AppError("forbidden", "You can't share messages from this mailbox");
  const v = shareInputSchema.parse(raw);
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(schema.messages.id, messageId), eq(schema.messages.mailboxId, ctx.mailboxId)) });
  if (!msg) throw notFound("Message");
  if (v.access === "anyone" && !(await policyForMailbox(ctx.mailboxId)).rules.publicLinks) {
    throw new AppError("forbidden", "Your organization only allows links for people in the organization");
  }
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(S).where(and(eq(S.messageId, messageId), isNull(S.revokedAt)))) as [{ n: number }];
  if (n >= MAX_LINKS_PER_MESSAGE) throw new AppError("invalid_input", "This message has too many active links. Revoke some first.");
  const token = randomToken(32);
  const [row] = await db.insert(S).values({
    messageId, mailboxId: ctx.mailboxId, orgId: ctx.orgId, createdBy: userId, tokenHash: hashToken(token), access: v.access,
    includeAttachments: v.includeAttachments, expiresAt: v.expiresInDays ? new Date(Date.now() + v.expiresInDays * 86400_000) : null,
  }).returning();
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.share_link", targetType: "message", targetId: messageId, meta: { access: v.access, expiresAt: row!.expiresAt, includeAttachments: v.includeAttachments } });
  return { id: row!.id, url: linkFor(token), access: row!.access, expiresAt: row!.expiresAt };
}

export async function listShares(ctx: MailboxContext, messageId: string) {
  return getDb().select({ id: S.id, access: S.access, includeAttachments: S.includeAttachments, expiresAt: S.expiresAt, revokedAt: S.revokedAt, viewCount: S.viewCount, lastViewedAt: S.lastViewedAt, createdAt: S.createdAt })
    .from(S).where(and(eq(S.messageId, messageId), eq(S.mailboxId, ctx.mailboxId))).orderBy(desc(S.createdAt));
}

export async function revokeShare(ctx: MailboxContext, userId: string, shareId: string) {
  if (!permits(ctx.permission, "send")) throw new AppError("forbidden", "You can't change links for this mailbox");
  const [row] = await getDb().update(S).set({ revokedAt: new Date() }).where(and(eq(S.id, shareId), eq(S.mailboxId, ctx.mailboxId), isNull(S.revokedAt))).returning();
  if (!row) throw notFound("Link");
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.share_revoke", targetType: "message", targetId: row.messageId });
}

/** Resolves a token for viewing; throws not_found for anything unusable (same answer, so tokens can't be probed). */
async function usableShare(token: string, viewer: { userId: string } | null) {
  const db = getDb();
  const share = await db.query.messageShares.findFirst({ where: eq(S.tokenHash, hashToken(token)) });
  if (!share || share.revokedAt || (share.expiresAt && share.expiresAt < new Date()) || !share.createdBy) throw notFound("Link");
  // A disabled mailbox, or a sharer who is suspended, deleted or no longer in the organization, ends their links.
  const { rows } = await db.execute<{ ok: boolean }>(sql`
    select (mb.disabled_at is null and u.status = 'active' and m.status = 'active') as ok
    from mailboxes mb, users u, org_members m
    where mb.id = ${share.mailboxId} and u.id = ${share.createdBy} and m.user_id = u.id and m.org_id = ${share.orgId}`);
  if (rows[0]?.ok !== true) throw notFound("Link");
  if (share.access === "org") {
    if (!viewer) throw new AppError("unauthenticated", "Sign in to open this link");
    const member = await db.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.userId, viewer.userId), eq(schema.orgMembers.orgId, share.orgId), eq(schema.orgMembers.status, "active")) });
    if (!member) throw notFound("Link");
  } else if (!(await policyForMailbox(share.mailboxId)).rules.publicLinks) {
    throw notFound("Link"); // the organization turned public links off after this one was made
  }
  return share;
}

export async function viewShare(token: string, viewer: { userId: string } | null): Promise<string> {
  const share = await usableShare(token, viewer);
  const { html } = await printableHtml(share.mailboxId, share.createdBy ?? viewer?.userId ?? "", share.messageId, { conversation: false });
  await getDb().update(S).set({ viewCount: sql`${S.viewCount} + 1`, lastViewedAt: new Date() }).where(eq(S.id, share.id));
  if (!share.includeAttachments) return html;
  const atts = await getDb().select({ id: schema.attachments.id, filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes })
    .from(schema.attachments).where(and(eq(schema.attachments.messageId, share.messageId), eq(schema.attachments.isInline, false), sql`${schema.attachments.scanStatus} <> 'infected'`));
  if (!atts.length) return html;
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const list = `<section class="msg"><h2>Attachments</h2><ul>${atts.map((a) => `<li><a href="${esc(`${token}/attachments/${a.id}`)}" download>${esc(a.filename)}</a> (${Math.ceil(a.sizeBytes / 1024)} KB)</li>`).join("")}</ul></section>`;
  return html.replace("</body>", `${list}</body>`);
}

export async function shareAttachment(token: string, attachmentId: string, viewer: { userId: string } | null) {
  const share = await usableShare(token, viewer);
  if (!share.includeAttachments) throw notFound("Attachment");
  const att = await getDb().query.attachments.findFirst({ where: and(eq(schema.attachments.id, attachmentId), eq(schema.attachments.messageId, share.messageId), eq(schema.attachments.isInline, false)) });
  if (!att || att.scanStatus === "infected") throw notFound("Attachment");
  return att;
}
