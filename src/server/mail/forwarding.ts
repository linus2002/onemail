/**
 * Account forwarding: every message that arrives in a mailbox is also sent,
 * unchanged, to up to 3 addresses.
 *
 * - An address must confirm (link emailed to it) before anything is sent to
 *   it, so forwarding can't be used to flood someone who didn't agree.
 * - The organization's mail policy decides whether outside addresses are
 *   allowed (checked when adding and again when sending).
 * - The original message is passed on as-is (a "redirect"), so it keeps its
 *   sender, attachments and DKIM signature. We add Resent-* headers and an
 *   X-Relaymail-Loop header; a message that already passed through this
 *   mailbox, or through too many forwards, isn't forwarded again.
 * - Spam, quarantined, refused and imported mail is never forwarded.
 * - This mailbox's copy is kept, kept as read, or moved to Trash (never
 *   deleted outright, so retention and legal holds still apply).
 */
import { and, count, eq, gt, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type Tx } from "../db";
import { env } from "../env";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { hashToken, randomToken } from "../security/crypto";
import { normalizeEmail, domainOf } from "./address";
import { addressInScope, orgDomainNames, policyForMailbox } from "./policy";
import { queueAccountEmail } from "../auth/recovery";
import type { MailboxContext } from "../auth/authz";

export const REDIRECT_QUEUE = "mail.redirect";
export const MAX_FORWARDS = 3;
export const MAX_LOOP_HOPS = 5;
export const LOOP_HEADER = "x-relaymail-loop";
const VERIFY_TTL_MS = 3 * 86400_000;
const MAX_CONFIRMATIONS_PER_DAY = 10;
const F = schema.forwardingAddresses, T = schema.authTokens;
const settingsSchema = z.object({ enabled: z.boolean(), mode: z.enum(["keep", "read", "trash"]) }).partial();
const appUrl = (path: string) => `${env().APP_ORIGIN.replace(/\/$/, "")}${path}`;

async function isOutside(orgId: string, address: string) {
  return !(await orgDomainNames(orgId)).has(domainOf(address));
}

/** Policy for one destination: null when allowed, else the reason. */
export async function forwardingBlocked(mailboxId: string, address: string): Promise<string | null> {
  const { orgId, rules } = await policyForMailbox(mailboxId);
  const outside = await isOutside(orgId, address);
  if (outside && !rules.externalForwarding) return "Your organization doesn't allow forwarding to addresses outside it";
  if (!addressInScope(rules.sending, address, await orgDomainNames(orgId))) return "Your organization's mail policy doesn't allow sending to this address";
  return null;
}

export async function forwardingOverview(ctx: MailboxContext) {
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, ctx.mailboxId) });
  const rows = await db.select().from(F).where(eq(F.mailboxId, ctx.mailboxId)).orderBy(F.createdAt);
  const { rules } = await policyForMailbox(ctx.mailboxId);
  return {
    enabled: mb?.forwardEnabled ?? false, mode: (mb?.forwardMode ?? "keep") as "keep" | "read" | "trash", externalAllowed: rules.externalForwarding, max: MAX_FORWARDS,
    addresses: await Promise.all(rows.map(async (r) => ({ id: r.id, address: r.address, verified: Boolean(r.verifiedAt), verifiedAt: r.verifiedAt, blocked: await forwardingBlocked(ctx.mailboxId, r.address) }))),
  };
}

async function sendConfirmation(ctx: MailboxContext, userId: string, row: { id: string; address: string }) {
  const db = getDb();
  const [{ n }] = await db.select({ n: count() }).from(T).where(and(eq(T.kind, "forward_verify"), eq(T.userId, userId), gt(T.createdAt, new Date(Date.now() - 86400_000)))) as [{ n: number }];
  if (n >= MAX_CONFIRMATIONS_PER_DAY) throw new AppError("rate_limited", "Too many confirmation emails today. Try again tomorrow.");
  // Only the newest link for this address works.
  await db.update(T).set({ usedAt: new Date() }).where(and(eq(T.kind, "forward_verify"), eq(T.email, row.address), isNull(T.usedAt), eq(T.userId, userId)));
  const token = randomToken(32);
  await db.insert(T).values({ kind: "forward_verify", tokenHash: hashToken(token), userId, orgId: ctx.orgId, email: row.address, meta: { forwardingId: row.id, mailboxId: ctx.mailboxId }, expiresAt: new Date(Date.now() + VERIFY_TTL_MS) });
  await queueAccountEmail(ctx.orgId, row.address, `Confirm forwarding from ${ctx.address}`, [
    `${ctx.displayName} <${ctx.address}> wants to forward all of their incoming mail to this address.`, "",
    "If you agree, confirm here:", appUrl(`/confirm-forwarding/${token}`), "",
    "Nothing is forwarded until you confirm. The link expires in 3 days. If you don't know about this, ignore this email.",
  ]);
}

export async function addForwardingAddress(ctx: MailboxContext, userId: string, raw: string) {
  const address = normalizeEmail(z.string().trim().toLowerCase().email("Enter a valid email address").max(320).parse(raw));
  const db = getDb();
  if (address === ctx.address) throw new AppError("invalid_input", "A mailbox can't forward to itself");
  const aliases = await db.select({ a: schema.mailboxAliases.address }).from(schema.mailboxAliases).where(eq(schema.mailboxAliases.mailboxId, ctx.mailboxId));
  if (aliases.some((x) => x.a === address)) throw new AppError("invalid_input", "That's one of this mailbox's own addresses");
  const blocked = await forwardingBlocked(ctx.mailboxId, address);
  if (blocked) throw new AppError("forbidden", blocked);
  const existing = await db.select({ address: F.address }).from(F).where(eq(F.mailboxId, ctx.mailboxId));
  if (existing.some((e) => e.address === address)) throw new AppError("conflict", "This address is already in the list");
  if (existing.length >= MAX_FORWARDS) throw new AppError("invalid_input", `You can forward to at most ${MAX_FORWARDS} addresses`);
  // createdBy in the same insert: a delegate's forwarding ends with their access (auth/authz.ts dropDelegatedForwarding).
  const [row] = await db.insert(F).values({ mailboxId: ctx.mailboxId, address, createdBy: userId }).returning();
  await sendConfirmation(ctx, userId, row!);
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.forwarding_add", targetType: "mailbox", targetId: ctx.mailboxId, meta: { address, mailbox: ctx.address, outside: await isOutside(ctx.orgId, address) } });
  return { id: row!.id, address };
}

export async function resendConfirmation(ctx: MailboxContext, userId: string, id: string) {
  const row = await getDb().query.forwardingAddresses.findFirst({ where: and(eq(F.id, id), eq(F.mailboxId, ctx.mailboxId)) });
  if (!row) throw notFound("Forwarding address");
  if (row.verifiedAt) throw new AppError("conflict", "This address is already confirmed");
  await sendConfirmation(ctx, userId, row);
}

export async function removeForwardingAddress(ctx: MailboxContext, userId: string, id: string) {
  const db = getDb();
  const [row] = await db.delete(F).where(and(eq(F.id, id), eq(F.mailboxId, ctx.mailboxId))).returning();
  if (!row) throw notFound("Forwarding address");
  await db.update(T).set({ usedAt: new Date() }).where(and(eq(T.kind, "forward_verify"), eq(T.email, row.address), isNull(T.usedAt)));
  // Nothing left to forward to: turn forwarding off so the "Trash after forwarding" setting can't silently bin mail.
  const left = await db.select({ id: F.id }).from(F).where(and(eq(F.mailboxId, ctx.mailboxId), isNotNull(F.verifiedAt)));
  if (!left.length) await db.update(schema.mailboxes).set({ forwardEnabled: false }).where(eq(schema.mailboxes.id, ctx.mailboxId));
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.forwarding_remove", targetType: "mailbox", targetId: ctx.mailboxId, meta: { address: row.address, mailbox: ctx.address } });
}

export async function updateForwarding(ctx: MailboxContext, userId: string, raw: unknown) {
  const v = settingsSchema.parse(raw);
  const db = getDb();
  if (v.enabled) {
    const ok = await db.select({ address: F.address }).from(F).where(and(eq(F.mailboxId, ctx.mailboxId), isNotNull(F.verifiedAt)));
    if (!ok.length) throw new AppError("invalid_input", "Add an address and confirm it before turning forwarding on");
  }
  const set: Partial<typeof schema.mailboxes.$inferInsert> = {};
  if (v.enabled !== undefined) set.forwardEnabled = v.enabled;
  if (v.mode) set.forwardMode = v.mode;
  if (!Object.keys(set).length) return;
  await db.update(schema.mailboxes).set(set).where(eq(schema.mailboxes.id, ctx.mailboxId));
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: v.enabled === true ? "mail.forwarding_on" : v.enabled === false ? "mail.forwarding_off" : "mail.forwarding_update", targetType: "mailbox", targetId: ctx.mailboxId, meta: { mailbox: ctx.address, mode: v.mode } });
}

/** Public: the recipient opens the emailed link. */
export async function lookupConfirmation(token: string) {
  const row = await getDb().query.authTokens.findFirst({ where: and(eq(T.kind, "forward_verify"), eq(T.tokenHash, hashToken(token))) });
  if (!row) return { state: "invalid" as const };
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, String((row.meta as { mailboxId?: string } | null)?.mailboxId ?? "")) });
  const state = row.usedAt ? "used" as const : row.expiresAt < new Date() ? "expired" as const : "valid" as const;
  return { state, to: row.email, from: mb ? { address: mb.address, displayName: mb.displayName } : null };
}

export async function confirmForwarding(token: string) {
  const db = getDb();
  const [row] = await db.update(T).set({ usedAt: new Date() })
    .where(and(eq(T.kind, "forward_verify"), eq(T.tokenHash, hashToken(token)), isNull(T.usedAt), gt(T.expiresAt, new Date()))).returning();
  if (!row) throw new AppError("invalid_input", "This link is no longer valid. Ask for a new confirmation email.");
  const meta = row.meta as { forwardingId?: string; mailboxId?: string } | null;
  const [fwd] = await db.update(F).set({ verifiedAt: new Date() }).where(and(eq(F.id, String(meta?.forwardingId ?? "")), eq(F.address, row.email))).returning();
  if (!fwd) throw new AppError("invalid_input", "This forwarding request was cancelled");
  await audit({ orgId: row.orgId, actorUserId: row.userId, action: "mail.forwarding_confirm", targetType: "mailbox", targetId: fwd.mailboxId, meta: { address: fwd.address } });
  return { address: fwd.address };
}

// ================================================================ delivery hook (called inside ingest)
/**
 * The addresses a message was already forwarded or relayed through. Account forwarding adds one header line per hop
 * and filter forwarding one line listing them all (comma-separated), so both forms are read.
 */
export function loopHops(headerLines: readonly { key: string; line: string }[]): string[] {
  return headerLines.filter((h) => h.key.toLowerCase() === LOOP_HEADER)
    .flatMap((h) => h.line.replace(/^[^:]*:\s*/, "").split(",")).map((a) => a.trim().toLowerCase()).filter(Boolean);
}

export function loopsThrough(headerLines: readonly { key: string; line: string }[], mailboxAddress: string): boolean {
  const hops = loopHops(headerLines);
  return hops.length >= MAX_LOOP_HOPS || hops.includes(mailboxAddress.toLowerCase());
}

/** Destinations for a new message, or null when this mailbox doesn't forward it. */
export async function forwardPlan(tx: Tx, mailbox: { id: string; address: string; forwardEnabled: boolean; forwardMode: string }, headerLines: readonly { key: string; line: string }[]) {
  if (!mailbox.forwardEnabled || loopsThrough(headerLines, mailbox.address)) return null;
  const rows = await tx.select({ address: F.address }).from(F).where(and(eq(F.mailboxId, mailbox.id), isNotNull(F.verifiedAt)));
  if (!rows.length) return null;
  return { to: rows.map((r) => r.address), mode: mailbox.forwardMode as "keep" | "read" | "trash" };
}

/** The forwarded copy: the original bytes with Resent-* and loop headers on top. */
export function redirectedRaw(raw: Buffer, mailboxAddress: string, to: string[]): Buffer {
  const host = env().SMTP_HOSTNAME;
  const head = [
    `${LOOP_HEADER.replace(/(^|-)([a-z])/g, (_m, d: string, c: string) => d + c.toUpperCase())}: ${mailboxAddress}`,
    `Resent-From: ${mailboxAddress}`,
    `Resent-To: ${to.join(", ")}`,
    `Resent-Date: ${new Date().toUTCString()}`,
    `Resent-Message-ID: <${crypto.randomUUID()}@${host}>`,
  ].join("\r\n");
  return Buffer.concat([Buffer.from(`${head}\r\n`, "latin1"), raw]);
}
