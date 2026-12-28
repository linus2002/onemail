/**
 * Account recovery: a verified recovery email (outside the account) and
 * password reset.
 *
 * - Recovery email: changing it requires the current password, and the old
 *   verified address is told. It is only used once its link has been opened.
 * - Forgot password: the response never reveals whether an account exists or
 *   has a recovery email. Links are single-use (claimed atomically), expire
 *   after 1 hour, and only their SHA-256 is stored. A new request cancels
 *   older links. A reset signs out every device; two-factor still applies.
 * - Admin reset link: for people without a recovery email. Plain admins can't
 *   reset other admins, and nobody can reset the super admin this way.
 */
import { and, count, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { env, outboundUnconfigured } from "../env";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { enqueue } from "../platform/jobs";
import { encryptSecret, hashPassword, hashToken, randomToken, verifyPassword } from "../security/crypto";
import { composeMime } from "../mail/system-send";
import { ACCOUNT_EMAIL_QUEUE } from "../mail/delivery";
import { normalizeEmail } from "../mail/address";
import { assertPasswordAllowed, membershipOf, passwordRules, securityForOrg } from "./security-policy";
import { passwordSchema, type ClientInfo } from "./service";
import { hasSecondFactor } from "./mfa";
import { checkCurrentPassword } from "./throttle";
import type { AdminCtx } from "../admin/admin";
import { formatForUser } from "../settings/preferences";

const RESET_TTL_MS = 3600_000;
const ADMIN_RESET_TTL_MS = 24 * 3600_000;
const VERIFY_TTL_MS = 24 * 3600_000;
const MAX_RESETS_PER_HOUR = 3;
const MAX_RESETS_PER_IP_HOUR = 20;
const MAX_VERIFY_PER_HOUR = 5;

const T = schema.authTokens, U = schema.users;
export const emailSchema = z.string().trim().toLowerCase().email("Enter a valid email address").max(320);

const appUrl = (path: string) => `${env().APP_ORIGIN.replace(/\/$/, "")}${path}`;

async function senderFor(orgId: string | null | undefined) {
  if (process.env.SYSTEM_MAIL_FROM) return process.env.SYSTEM_MAIL_FROM;
  const domain = orgId ? await getDb().query.domains.findFirst({ where: and(eq(schema.domains.orgId, orgId), eq(schema.domains.isPrimary, true)) }) : undefined;
  return `no-reply@${domain?.name ?? env().SMTP_HOSTNAME}`;
}

/**
 * The person is always told "check your email" (the answer never reveals whether an account
 * exists), so when outbound mail can't leave this server the operator is told in the log instead.
 */
async function warnIfUndeliverable(to: string, subject: string) {
  if (!outboundUnconfigured()) return;
  const domain = normalizeEmail(to).split("@")[1] ?? "";
  const local = await getDb().query.domains.findFirst({ where: eq(schema.domains.name, domain), columns: { id: true } });
  if (!local) console.warn(`[account-email] "${subject}" to an outside address (@${domain}) can't be delivered: OUTBOUND_MODE=relay but SMTP_RELAY_HOST is not set.`);
}

/** Queue an account email. The rendered message is encrypted in the job payload because it may contain a live link. */
export async function queueAccountEmail(orgId: string | null | undefined, to: string, subject: string, lines: string[]) {
  const from = await senderFor(orgId);
  await warnIfUndeliverable(to, subject);
  const raw = await composeMime({ from: { name: "Bishnoi", address: from }, to, subject, text: lines.join("\n"), headers: { "Auto-Submitted": "auto-generated" } });
  await enqueue(ACCOUNT_EMAIL_QUEUE, { from, to, orgId: orgId ?? null, rawEnc: encryptSecret(raw.toString("base64")) }, { maxAttempts: 6 });
}

const since = (ms: number) => new Date(Date.now() - ms);
async function tokensSince(kind: "password_reset" | "email_verify", userId: string, ms: number) {
  const [r] = await getDb().select({ n: count() }).from(T).where(and(eq(T.kind, kind), eq(T.userId, userId), gt(T.createdAt, since(ms))));
  return r?.n ?? 0;
}

/** Links (reset, verify, invitation…) are kept this long after they expire, so a late click still says "expired". */
const TOKEN_KEEP_AFTER_EXPIRY_MS = 30 * 86400_000;

/** Removes links long past their expiry (otherwise auth_tokens only ever grows). Returns how many went. */
export async function purgeAuthTokens(keepMs = TOKEN_KEEP_AFTER_EXPIRY_MS): Promise<number> {
  const { rowCount } = await getDb().execute(sql`delete from auth_tokens where id in (select id from auth_tokens where expires_at < ${new Date(Date.now() - keepMs)} limit 5000)`);
  return rowCount ?? 0;
}

async function issueToken(kind: "password_reset" | "email_verify", user: { id: string }, email: string, ttl: number, meta: Record<string, unknown>) {
  const db = getDb();
  // Tidied up now and then as new links are made (there's no job of its own for it).
  if (Math.random() < 0.05) void purgeAuthTokens().catch(() => undefined);
  const orgId = (await membershipOf(user.id))?.orgId ?? null;
  // Only the newest link of each kind works.
  await db.update(T).set({ usedAt: new Date() }).where(and(eq(T.kind, kind), eq(T.userId, user.id), isNull(T.usedAt)));
  const token = randomToken(32);
  await db.insert(T).values({ kind, tokenHash: hashToken(token), userId: user.id, orgId, email, meta, expiresAt: new Date(Date.now() + ttl) });
  return { token, orgId };
}

/** Single-use claim: returns the row only to the first caller while the link is valid. */
async function claimToken(kind: "password_reset" | "email_verify", token: string) {
  const [row] = await getDb().update(T).set({ usedAt: new Date() })
    .where(and(eq(T.kind, kind), eq(T.tokenHash, hashToken(token)), isNull(T.usedAt), gt(T.expiresAt, new Date()))).returning();
  return row;
}

async function tokenState(kind: "password_reset" | "email_verify", token: string) {
  const row = await getDb().query.authTokens.findFirst({ where: and(eq(T.kind, kind), eq(T.tokenHash, hashToken(token))) });
  if (!row) return { row: undefined, state: "invalid" as const };
  return { row, state: row.usedAt ? "used" as const : row.expiresAt < new Date() ? "expired" as const : "valid" as const };
}

/** Addresses that deliver into this person's own mailboxes can't recover the account. */
async function ownsAddress(userId: string, email: string) {
  const r = await getDb().execute<{ n: number }>(sql`
    select count(*)::int as n from mailbox_access ma join mailboxes mb on mb.id = ma.mailbox_id
    left join mailbox_aliases al on al.mailbox_id = mb.id
    where ma.user_id = ${userId} and ma.permission = 'owner' and (mb.address = ${email} or al.address = ${email})`);
  return (r.rows[0]?.n ?? 0) > 0;
}

// ================================================================ recovery email
export async function recoveryStatus(userId: string) {
  const u = await getDb().query.users.findFirst({ where: eq(U.id, userId), columns: { recoveryEmail: true, recoveryEmailVerifiedAt: true } });
  return { email: u?.recoveryEmail ?? null, verified: Boolean(u?.recoveryEmailVerifiedAt), verifiedAt: u?.recoveryEmailVerifiedAt ?? null };
}

async function sendVerification(user: { id: string; displayName: string }, email: string) {
  if ((await tokensSince("email_verify", user.id, 3600_000)) >= MAX_VERIFY_PER_HOUR) throw new AppError("rate_limited", "Too many verification emails. Try again in an hour.");
  const { token, orgId } = await issueToken("email_verify", user, email, VERIFY_TTL_MS, {});
  await queueAccountEmail(orgId, email, "Confirm your recovery email", [
    `Hello ${user.displayName},`, "", "Confirm that this address can be used to reset your Bishnoi password:", appUrl(`/verify-email/${token}`), "",
    "The link expires in 24 hours. If you didn't ask for this, ignore this email and the address won't be used.",
  ]);
}

export async function setRecoveryEmail(userId: string, rawEmail: string, password: string) {
  const email = normalizeEmail(emailSchema.parse(rawEmail));
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(U.id, userId) });
  if (!user || !(await checkCurrentPassword(user, () => verifyPassword(password, user.passwordHash)))) throw new AppError("invalid_input", "Current password is incorrect");
  if (email === user.email || (await ownsAddress(userId, email))) throw new AppError("invalid_input", "Use an address outside this account, such as a personal email, so you can still get the link when you can't sign in");
  const previous = user.recoveryEmailVerifiedAt ? user.recoveryEmail : null;
  await db.update(U).set({ recoveryEmail: email, recoveryEmailVerifiedAt: null, updatedAt: new Date() }).where(eq(U.id, userId));
  await sendVerification(user, email);
  if (previous && previous !== email) {
    await queueAccountEmail((await membershipOf(userId))?.orgId, previous, "Your recovery email was changed", [
      `Hello ${user.displayName},`, "", `The recovery email for ${user.email} was changed to ${email}. This address will no longer receive password reset links.`, "",
      "If you didn't make this change, sign in and change your password, or contact your administrator.",
    ]);
  }
  await audit({ orgId: (await membershipOf(userId))?.orgId, actorUserId: userId, action: "user.recovery_email_set", targetType: "user", targetId: userId, meta: { email } });
  return recoveryStatus(userId);
}

export async function resendVerification(userId: string) {
  const user = await getDb().query.users.findFirst({ where: eq(U.id, userId) });
  if (!user?.recoveryEmail) throw new AppError("invalid_input", "Add a recovery email first");
  if (user.recoveryEmailVerifiedAt) throw new AppError("conflict", "This address is already verified");
  await sendVerification(user, user.recoveryEmail);
}

export async function removeRecoveryEmail(userId: string, password: string) {
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(U.id, userId) });
  if (!user || !(await checkCurrentPassword(user, () => verifyPassword(password, user.passwordHash)))) throw new AppError("invalid_input", "Current password is incorrect");
  await db.update(U).set({ recoveryEmail: null, recoveryEmailVerifiedAt: null, updatedAt: new Date() }).where(eq(U.id, userId));
  await db.update(T).set({ usedAt: new Date() }).where(and(eq(T.kind, "email_verify"), eq(T.userId, userId), isNull(T.usedAt)));
  await audit({ orgId: (await membershipOf(userId))?.orgId, actorUserId: userId, action: "user.recovery_email_remove", targetType: "user", targetId: userId });
}

export async function verifyRecoveryEmail(token: string) {
  const row = await claimToken("email_verify", token);
  if (!row?.userId) {
    const { state } = await tokenState("email_verify", token);
    throw new AppError("invalid_input", state === "expired" ? "This link has expired. Send a new one from Settings → Security." : "This link is no longer valid. Use the newest email, or send a new one from Settings → Security.");
  }
  const db = getDb();
  const updated = await db.update(U).set({ recoveryEmailVerifiedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(U.id, row.userId), eq(U.recoveryEmail, row.email))).returning({ id: U.id });
  if (!updated.length) throw new AppError("invalid_input", "This address is no longer your recovery email");
  await audit({ orgId: row.orgId, actorUserId: row.userId, action: "user.recovery_email_verify", targetType: "user", targetId: row.userId, meta: { email: row.email } });
  return { email: row.email };
}

/** Invitations: the address the invitation was emailed to becomes the (unverified) recovery email, and a confirmation is sent. */
export async function adoptInvitationEmail(userId: string, email: string | undefined) {
  if (!email) return;
  const user = await getDb().query.users.findFirst({ where: eq(U.id, userId) });
  if (!user || user.recoveryEmail || (await ownsAddress(userId, email))) return;
  await getDb().update(U).set({ recoveryEmail: email }).where(eq(U.id, userId));
  await sendVerification(user, email).catch(() => undefined);
}

// ================================================================ password reset
const MASK = (e: string) => e.replace(/^(.)(.*)(.@)/, (_m, a: string, b: string, c: string) => `${a}${"•".repeat(Math.min(6, b.length))}${c}`);

/** Always resolves the same way, whether or not the account exists. */
export async function requestPasswordReset(rawEmail: string, client: ClientInfo): Promise<void> {
  const parsed = emailSchema.safeParse(rawEmail);
  if (!parsed.success) return;
  const db = getDb();
  if (client.ip) {
    const [r] = await db.select({ n: count() }).from(schema.auditLogs).where(and(eq(schema.auditLogs.action, "user.password_reset_request"), eq(schema.auditLogs.ip, client.ip), gt(schema.auditLogs.createdAt, since(3600_000))));
    if ((r?.n ?? 0) >= MAX_RESETS_PER_IP_HOUR) return;
  }
  const user = await db.query.users.findFirst({ where: eq(U.email, normalizeEmail(parsed.data)) });
  if (!user || user.status !== "active" || !user.recoveryEmail || !user.recoveryEmailVerifiedAt || user.directoryManaged) return; // directory passwords are reset in the directory
  if ((await tokensSince("password_reset", user.id, 3600_000)) >= MAX_RESETS_PER_HOUR) return;
  const { token, orgId } = await issueToken("password_reset", user, user.recoveryEmail, RESET_TTL_MS, { via: "email" });
  await queueAccountEmail(orgId, user.recoveryEmail, "Reset your Bishnoi password", [
    `Hello ${user.displayName},`, "", `Someone asked to reset the password for ${user.email}. To choose a new password, open:`, appUrl(`/reset-password/${token}`), "",
    "The link works once and expires in 1 hour. If you didn't ask for this, you can ignore this email; your password stays the same.",
  ]);
  await audit({ orgId, actorUserId: user.id, action: "user.password_reset_request", targetType: "user", targetId: user.id, ip: client.ip });
}

export async function lookupReset(token: string) {
  const { row, state } = await tokenState("password_reset", token);
  if (!row?.userId || state !== "valid") return { state: state === "valid" ? "invalid" as const : state };
  const user = await getDb().query.users.findFirst({ where: eq(U.id, row.userId) });
  if (!user || user.status !== "active" || user.directoryManaged) return { state: "invalid" as const };
  const security = await securityForOrg(row.orgId);
  return { state, email: user.email, expiresAt: row.expiresAt, passwordRules: passwordRules(security.password), twoFactor: await hasSecondFactor(user) };
}

export async function resetPassword(token: string, password: string, client: ClientInfo) {
  passwordSchema.parse(password);
  const look = await tokenState("password_reset", token);
  if (look.state !== "valid" || !look.row?.userId) throw new AppError("invalid_input", look.state === "expired" ? "This link has expired. Ask for a new one." : "This link is no longer valid. Ask for a new one.");
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(U.id, look.row.userId) });
  if (!user || user.status !== "active") throw new AppError("invalid_input", "This link is no longer valid");
  if (user.directoryManaged) throw new AppError("invalid_input", "Your password is managed by your organization's directory. Change it there.");
  // Check the policy before using up the link, so a rejected password can be retried.
  await assertPasswordAllowed(await securityForOrg(look.row.orgId), password, [user.passwordHash, ...user.passwordHistory]);
  const passwordHash = await hashPassword(password);
  await db.transaction(async (tx) => {
    const [claimed] = await tx.update(T).set({ usedAt: new Date() })
      .where(and(eq(T.id, look.row!.id), isNull(T.usedAt), gt(T.expiresAt, new Date()))).returning();
    if (!claimed) throw new AppError("invalid_input", "This link is no longer valid. Ask for a new one.");
    await tx.update(U).set({ passwordHash, passwordChangedAt: new Date(), mustChangePassword: false, passwordHistory: [user.passwordHash, ...user.passwordHistory].slice(0, 10), updatedAt: new Date() }).where(eq(U.id, user.id));
    await tx.update(schema.sessions).set({ revokedAt: new Date() }).where(and(eq(schema.sessions.userId, user.id), isNull(schema.sessions.revokedAt)));
    // A reset usually follows a lost or taken-over account: what else could get in (mail-app passwords,
    // API tokens) stops working too.
    await tx.delete(schema.appPasswords).where(eq(schema.appPasswords.userId, user.id));
    await tx.delete(schema.apiTokens).where(eq(schema.apiTokens.userId, user.id));
    await tx.update(T).set({ usedAt: new Date() }).where(and(eq(T.kind, "password_reset"), eq(T.userId, user.id), isNull(T.usedAt)));
    // A completed reset clears the failed sign-in counter (see login throttling).
    await tx.insert(schema.loginEvents).values({ userId: user.id, email: user.email, success: true, reason: "password_reset", ip: client.ip, userAgent: client.userAgent?.slice(0, 500) ?? null });
    await audit({ orgId: look.row!.orgId, actorUserId: user.id, action: "user.password_reset", targetType: "user", targetId: user.id, ip: client.ip, meta: { via: (look.row!.meta as { via?: string } | null)?.via ?? "email" } }, tx);
  });
  const notice = [`Hello ${user.displayName},`, "", `The password for ${user.email} was reset on ${await formatForUser(user.id, new Date(), "full")}${client.ip ? ` from ${client.ip}` : ""}. All devices were signed out, and app passwords and API tokens were revoked.`, "", "If this wasn't you, contact your administrator right away."];
  await queueAccountEmail(look.row.orgId, user.email, "Your password was reset", notice);
  if (user.recoveryEmail && user.recoveryEmailVerifiedAt) await queueAccountEmail(look.row.orgId, user.recoveryEmail, "Your password was reset", notice);
  return { email: user.email };
}

/** Admin console: a reset link for someone who can't use "Forgot password". Also emailed to their verified recovery address. */
export async function adminResetLink(ctx: AdminCtx, userId: string) {
  const db = getDb();
  if (userId === ctx.userId) throw new AppError("invalid_input", "Change your own password in Settings → Security");
  const member = await db.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, userId)) });
  if (!member) throw notFound("User");
  if (member.role === "super_admin") throw new AppError("forbidden", "The super administrator's password can only be reset by the super administrator");
  if (member.role === "admin" && ctx.role !== "super_admin") throw new AppError("forbidden", "Only the super administrator can reset another administrator's password");
  // A custom role with access the actor lacks (eDiscovery): resetting its holder's password would hand it over.
  const { roleBeyondActor, ROLE_BEYOND_ACTOR_ERROR } = await import("../admin/roles");
  if (await roleBeyondActor(ctx, member.customRoleId)) throw new AppError("forbidden", ROLE_BEYOND_ACTOR_ERROR);
  const user = await db.query.users.findFirst({ where: eq(U.id, userId) });
  if (!user || user.status !== "active") throw new AppError("invalid_input", "Only active users can have their password reset");
  if (user.directoryManaged) throw new AppError("invalid_input", "This person's password is managed by your directory. Reset it there.");
  const toRecovery = user.recoveryEmailVerifiedAt ? user.recoveryEmail : null;
  const { token } = await issueToken("password_reset", user, toRecovery ?? user.email, ADMIN_RESET_TTL_MS, { via: "admin", by: ctx.userId });
  const url = appUrl(`/reset-password/${token}`);
  if (toRecovery) {
    await queueAccountEmail(ctx.orgId, toRecovery, "Reset your Bishnoi password", [
      `Hello ${user.displayName},`, "", `Your administrator started a password reset for ${user.email}. Choose a new password here:`, url, "", "The link works once and expires in 24 hours.",
    ]);
  }
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.password_reset_link", targetType: "user", targetId: userId, meta: { address: user.email, emailedTo: toRecovery ? MASK(toRecovery) : null } });
  return { url, emailedTo: toRecovery ? MASK(toRecovery) : null };
}

/** For the Users list: who has a verified recovery address. */
export async function recoveryFlags(userIds: string[]) {
  if (!userIds.length) return new Map<string, boolean>();
  const rows = await getDb().select({ id: U.id, v: U.recoveryEmailVerifiedAt }).from(U).where(inArray(U.id, userIds));
  return new Map(rows.map((r) => [r.id, Boolean(r.v)]));
}
