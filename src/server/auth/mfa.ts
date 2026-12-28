/**
 * Two-factor authentication: authenticator app (TOTP), passkeys and security keys (WebAuthn), and
 * one-time recovery codes for when neither is at hand.
 *
 * - Someone "has two-factor" when they have TOTP on or at least one passkey (hasSecondFactor / secondFactorSql).
 * - Turning on the first factor issues 10 recovery codes, shown once. Only keyed hashes are stored
 *   (crypto.keyedHash), and each code works once.
 * - A sign-in waiting for its second factor allows 5 attempts in all (code, recovery code or passkey);
 *   the 5th wrong one cancels it. Attempts are reserved atomically, so parallel guesses don't get extra tries.
 * - Adding a passkey, removing a factor, or making new recovery codes, needs the account password. Accounts created
 *   by single sign-on have no Bishnoi password; they need a sign-in in the last 10 minutes instead.
 * - A sign-in waiting for its second factor lasts 10 minutes; completing it issues a new session token.
 * - WebAuthn challenges are single-use, tied to the session, and expire after 5 minutes. The relying
 *   party is APP_ORIGIN (its hostname is the RP ID).
 */
import { randomBytes } from "node:crypto";
import { groupRequiresMfa } from "../mail/group-policy";
import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import { getDb, schema, type Tx } from "../db";
import { env } from "../env";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { decryptSecret, hashToken, keyedHash, matchTotpStep, randomToken, verifyPassword, verifyTotp } from "../security/crypto";
import { checkDirectoryPassword } from "../directory/sync";
import { enforceSessionCap, membershipOf, mfaRequired, securityForOrg } from "./security-policy";
import { checkCurrentPassword } from "./throttle";
import type { AdminCtx } from "../admin/admin";

/** The person's organization, so their own security changes show in Admin → Audit log. */
const orgIdOf = async (userId: string) => (await membershipOf(userId))?.orgId ?? null;

export const RECOVERY_CODE_COUNT = 10;
export const MAX_MFA_ATTEMPTS = 5;
export const MAX_PASSKEYS = 20;
const CHALLENGE_TTL_MS = 5 * 60_000;
/** Same as auth/service SESSION_TTL_MS (not imported: service imports this module). */
const FULL_SESSION_TTL_MS = 30 * 24 * 3600_000;
/** How long a sign-in may wait for its second factor. */
export const MFA_PENDING_TTL_MS = 10 * 60_000;
/** No 0/o, 1/l/i: easy to read back from paper. 31 symbols, 10 per code ≈ 49.5 bits. */
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const U = schema.users;
const C = schema.webauthnCredentials;
const CH = schema.webauthnChallenges;
type Db = ReturnType<typeof getDb> | Tx;

export const relyingParty = () => { const u = new URL(env().APP_ORIGIN); return { origin: u.origin, id: u.hostname, name: "Bishnoi" }; };
const tooMany = () => new AppError("unauthenticated", "Too many incorrect attempts. Sign in again.");
const expired = () => new AppError("unauthenticated", "Your sign-in expired. Sign in again.");

// ================================================================ who has two-factor
export async function hasSecondFactor(user: { id: string; totpEnabledAt: Date | null }, db: Db = getDb()): Promise<boolean> {
  if (user.totpEnabledAt) return true;
  const [r] = await db.select({ n: count() }).from(C).where(eq(C.userId, user.id));
  return (r?.n ?? 0) > 0;
}

/** SQL boolean for queries over users (admin lists, session checks). */
export const secondFactorSql = sql<boolean>`(${U.totpEnabledAt} is not null or exists (select 1 from webauthn_credentials w where w.user_id = ${U.id}))`;

export interface MfaMethods { totp: boolean; passkey: boolean; recoveryCode: boolean }

export async function methodsFor(userId: string): Promise<MfaMethods> {
  const user = await getDb().query.users.findFirst({ where: eq(U.id, userId) });
  if (!user) throw notFound("User");
  const [p] = await getDb().select({ n: count() }).from(C).where(eq(C.userId, userId));
  return { totp: Boolean(user.totpEnabledAt), passkey: (p?.n ?? 0) > 0, recoveryCode: (user.recoveryCodesHash?.length ?? 0) > 0 };
}

export async function mfaStatus(userId: string) {
  const user = await getDb().query.users.findFirst({ where: eq(U.id, userId) });
  if (!user) throw notFound("User");
  const passkeys = await getDb().select({
    id: C.id, name: C.name, deviceType: C.deviceType, backedUp: C.backedUp, createdAt: C.createdAt, lastUsedAt: C.lastUsedAt,
  }).from(C).where(eq(C.userId, userId)).orderBy(asc(C.createdAt));
  const member = await membershipOf(userId);
  return {
    enabled: Boolean(user.totpEnabledAt) || passkeys.length > 0,
    totp: Boolean(user.totpEnabledAt),
    passkeys,
    recoveryCodesLeft: user.recoveryCodesHash?.length ?? 0,
    required: mfaRequired(await securityForOrg(member?.orgId), member?.role) || (await groupRequiresMfa(userId)),
    /** Removing a factor asks for the password, unless the account has none (created by single sign-on). */
    passwordRequired: hasPassword(user),
  };
}

// ================================================================ re-authentication for sensitive changes
const hasPassword = (u: { passwordHash: string; directoryManaged: boolean }) => u.directoryManaged || !u.passwordHash.startsWith("!");

export async function assertPassword(user: typeof U.$inferSelect, password: string | undefined) {
  if (!hasPassword(user)) return;
  // Counted with sign-in failures (throttle.ts), so a signed-in session can't guess the password without limit.
  const ok = password ? await checkCurrentPassword(user, () => user.directoryManaged ? checkDirectoryPassword(user, password) : verifyPassword(password, user.passwordHash)) : false;
  if (!ok) throw new AppError("invalid_input", "Password is incorrect");
}

/**
 * Proof for adding or removing a second factor and for new recovery codes: the password, or for an account without
 * one (single sign-on) a sign-in in the last few minutes (assertReauthenticated), so an old stolen session can't.
 */
async function assertFactorChange(user: typeof U.$inferSelect, sessionId: string | undefined, password: string | undefined) {
  if (hasPassword(user)) return assertPassword(user, password);
  const { assertReauthenticated } = await import("./service");
  await assertReauthenticated(user, { sessionId: sessionId ?? "" });
}

async function loadUser(userId: string) {
  const user = await getDb().query.users.findFirst({ where: eq(U.id, userId) });
  if (!user) throw notFound("User");
  return user;
}

/** Removing a factor must not leave someone without two-factor when their organization requires it. */
async function assertMayRemoveLastFactor(userId: string) {
  const member = await membershipOf(userId);
  if (mfaRequired(await securityForOrg(member?.orgId), member?.role) || (await groupRequiresMfa(userId))) {
    throw new AppError("forbidden", "Your organization requires two-factor authentication. Add another method before removing this one.");
  }
}

// ================================================================ recovery codes
export function generateRecoveryCode(): string {
  let out = "";
  while (out.length < 10) {
    for (const b of randomBytes(16)) if (b < 248 && out.length < 10) out += ALPHABET[b % 31]; // 248 = 8 × 31: no bias
  }
  return `${out.slice(0, 5)}-${out.slice(5)}`;
}

/** "ABCDE-fghjk", "abcde fghjk" and "abcdefghjk" are the same code. Anything else is not a code. */
export function normalizeRecoveryCode(input: string): string | null {
  const v = input.toLowerCase().replace(/[\s-]/g, "");
  return v.length === 10 && [...v].every((c) => ALPHABET.includes(c)) ? v : null;
}
const hashCode = (normalized: string) => keyedHash("recovery-code", normalized);

async function issueRecoveryCodes(db: Db, userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
  await db.update(U).set({ recoveryCodesHash: codes.map((c) => hashCode(normalizeRecoveryCode(c)!)), updatedAt: new Date() }).where(eq(U.id, userId));
  return codes;
}

/** New set of codes (the old ones stop working). Needs two-factor on and the password. */
export async function regenerateRecoveryCodes(userId: string, password: string | undefined, sessionId?: string): Promise<string[]> {
  const user = await loadUser(userId);
  if (!(await hasSecondFactor(user))) throw new AppError("invalid_input", "Turn on two-factor authentication first");
  await assertFactorChange(user, sessionId, password);
  const codes = await issueRecoveryCodes(getDb(), userId);
  await audit({ orgId: await orgIdOf(userId), actorUserId: userId, action: "user.mfa_recovery_codes", targetType: "user", targetId: userId });
  return codes;
}

/** After a factor was added: the first one also gets recovery codes. */
async function afterFactorAdded(db: Db, userId: string, hadFactor: boolean): Promise<string[] | undefined> {
  return hadFactor ? undefined : issueRecoveryCodes(db, userId);
}

/** After a factor was removed: with none left, recovery codes are meaningless and are cleared. */
async function afterFactorRemoved(db: Db, userId: string) {
  const user = await db.query.users.findFirst({ where: eq(U.id, userId) });
  if (user && !(await hasSecondFactor(user, db))) await db.update(U).set({ recoveryCodesHash: null }).where(eq(U.id, userId));
}

// ================================================================ authenticator app
export async function confirmTotp(userId: string, code: string): Promise<{ recoveryCodes?: string[] }> {
  const user = await loadUser(userId);
  if (user.totpEnabledAt) throw new AppError("conflict", "The authenticator app is already set up");
  if (!user.totpSecretEnc) throw new AppError("invalid_input", "Start authenticator app setup first");
  if (!verifyTotp(decryptSecret(user.totpSecretEnc), code.trim())) throw new AppError("invalid_input", "Invalid verification code");
  const recoveryCodes = await getDb().transaction(async (tx) => {
    const had = await hasSecondFactor(user, tx);
    await tx.update(U).set({ totpEnabledAt: new Date() }).where(eq(U.id, userId));
    return afterFactorAdded(tx, userId, had);
  });
  await audit({ orgId: await orgIdOf(userId), actorUserId: userId, action: "user.mfa_enable", targetType: "user", targetId: userId, meta: { method: "totp" } });
  return { recoveryCodes };
}

export async function removeTotp(userId: string, password: string | undefined, sessionId?: string) {
  const user = await loadUser(userId);
  await assertFactorChange(user, sessionId, password);
  if (!user.totpEnabledAt) throw new AppError("invalid_input", "The authenticator app isn't set up");
  const [p] = await getDb().select({ n: count() }).from(C).where(eq(C.userId, userId));
  if (!p?.n) await assertMayRemoveLastFactor(userId);
  await getDb().transaction(async (tx) => {
    await tx.update(U).set({ totpEnabledAt: null, totpSecretEnc: null }).where(eq(U.id, userId));
    await afterFactorRemoved(tx, userId);
  });
  await audit({ orgId: await orgIdOf(userId), actorUserId: userId, action: "user.mfa_disable", targetType: "user", targetId: userId, meta: { method: "totp" } });
}

// ================================================================ challenges
async function storeChallenge(sessionId: string, purpose: "register" | "authenticate", challenge: string) {
  const expiresAt = new Date(Date.now() + CHALLENGE_TTL_MS);
  await getDb().insert(CH).values({ sessionId, purpose, challenge, expiresAt })
    .onConflictDoUpdate({ target: [CH.sessionId, CH.purpose], set: { challenge, expiresAt } });
}

/** Single use: the challenge is deleted as it is read, so a response can be checked against it only once. */
async function takeChallenge(sessionId: string, purpose: "register" | "authenticate"): Promise<string | null> {
  const [row] = await getDb().delete(CH).where(and(eq(CH.sessionId, sessionId), eq(CH.purpose, purpose))).returning();
  return row && row.expiresAt > new Date() ? row.challenge : null;
}

// ================================================================ passkeys: adding and managing (signed in)
/** A passkey signs in on its own, so adding one needs the password (a stolen session can't plant one to keep access). */
export async function passkeyRegistrationOptions(userId: string, sessionId: string, password: string | undefined) {
  const user = await loadUser(userId);
  await assertFactorChange(user, sessionId, password);
  const existing = await getDb().select({ id: C.credentialId, transports: C.transports }).from(C).where(eq(C.userId, userId));
  if (existing.length >= MAX_PASSKEYS) throw new AppError("invalid_input", `You can add up to ${MAX_PASSKEYS} passkeys and security keys`);
  const rp = relyingParty();
  const options = await generateRegistrationOptions({
    rpName: rp.name, rpID: rp.id, userName: user.email, userDisplayName: user.displayName,
    userID: new TextEncoder().encode(user.id),
    attestationType: "none",
    excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports })),
    authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
  });
  await storeChallenge(sessionId, "register", options.challenge);
  return options;
}

const passkeyName = z.string().trim().min(1, "Give it a name").max(60, "Names can be up to 60 characters");

export async function addPasskey(userId: string, sessionId: string, rawName: unknown, response: RegistrationResponseJSON): Promise<{ id: string; recoveryCodes?: string[] }> {
  const name = passkeyName.parse(rawName);
  const challenge = await takeChallenge(sessionId, "register");
  if (!challenge) throw new AppError("invalid_input", "That took too long. Try adding the passkey again.");
  const rp = relyingParty();
  let info;
  try {
    const v = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: false });
    if (!v.verified) throw new Error("not verified");
    info = v.registrationInfo;
  } catch {
    throw new AppError("invalid_input", "The passkey couldn't be verified. Try again.");
  }
  const user = await loadUser(userId);
  try {
    const result = await getDb().transaction(async (tx) => {
      const had = await hasSecondFactor(user, tx);
      const [row] = await tx.insert(C).values({
        userId, name, credentialId: info.credential.id, publicKey: Buffer.from(info.credential.publicKey).toString("base64url"),
        counter: info.credential.counter, transports: response.response.transports ?? [], deviceType: info.credentialDeviceType, backedUp: info.credentialBackedUp,
      }).returning({ id: C.id });
      return { id: row!.id, recoveryCodes: await afterFactorAdded(tx, userId, had) };
    });
    await audit({ orgId: await orgIdOf(userId), actorUserId: userId, action: "user.mfa_enable", targetType: "user", targetId: userId, meta: { method: "passkey", name } });
    return result;
  } catch (e) {
    if (String((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "23505") throw new AppError("conflict", "This passkey is already added");
    throw e;
  }
}

export async function renamePasskey(userId: string, id: string, rawName: unknown) {
  const rows = await getDb().update(C).set({ name: passkeyName.parse(rawName) }).where(and(eq(C.id, id), eq(C.userId, userId))).returning({ id: C.id });
  if (!rows.length) throw notFound("Passkey");
}

export async function removePasskey(userId: string, id: string, password: string | undefined, sessionId?: string) {
  const user = await loadUser(userId);
  await assertFactorChange(user, sessionId, password);
  const cred = await getDb().query.webauthnCredentials.findFirst({ where: and(eq(C.id, id), eq(C.userId, userId)) });
  if (!cred) throw notFound("Passkey");
  const [p] = await getDb().select({ n: count() }).from(C).where(eq(C.userId, userId));
  if (!user.totpEnabledAt && (p?.n ?? 0) <= 1) await assertMayRemoveLastFactor(userId);
  await getDb().transaction(async (tx) => {
    await tx.delete(C).where(eq(C.id, id));
    await afterFactorRemoved(tx, userId);
  });
  await audit({ orgId: await orgIdOf(userId), actorUserId: userId, action: "user.mfa_disable", targetType: "user", targetId: userId, meta: { method: "passkey", name: cred.name } });
}

// ================================================================ the second step of signing in
async function pendingSession(token: string) {
  const s = await getDb().query.sessions.findFirst({ where: and(eq(schema.sessions.tokenHash, hashToken(token)), isNull(schema.sessions.revokedAt)) });
  if (!s || !s.mfaPending || s.expiresAt < new Date()) throw expired();
  return s;
}

/**
 * Wrong second factors across every sign-in of one person. The per-sign-in limit alone could be reset by
 * signing in again with a known password; this one can't: after 10 in 15 minutes the account waits.
 */
export const MAX_MFA_FAILURES_PER_USER = 10;
async function assertMfaNotLocked(userId: string) {
  // Wrong answers in the last 15 minutes since the person last completed the second step.
  const [row] = await getDb().select({ n: count() }).from(schema.loginEvents).where(and(eq(schema.loginEvents.userId, userId), eq(schema.loginEvents.success, false),
    sql`${schema.loginEvents.reason} in ('bad_totp', 'bad_recovery_code', 'bad_passkey', 'totp_reused')`, sql`${schema.loginEvents.createdAt} > now() - interval '15 minutes'`,
    sql`${schema.loginEvents.createdAt} > coalesce((select max(created_at) from login_events where user_id = ${userId} and success and reason like 'mfa\_%'), '-infinity')`));
  if ((row?.n ?? 0) >= MAX_MFA_FAILURES_PER_USER) throw new AppError("rate_limited", "Too many incorrect verification attempts. Wait 15 minutes and try again.");
}

/** Uses up one of the 5 attempts before checking anything; at the limit the sign-in is cancelled. */
async function reserveAttempt(sessionId: string, userId: string) {
  await assertMfaNotLocked(userId);
  const rows = await getDb().update(schema.sessions).set({ mfaFailures: sql`${schema.sessions.mfaFailures} + 1` })
    .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.mfaPending, true), isNull(schema.sessions.revokedAt), sql`${schema.sessions.mfaFailures} < ${MAX_MFA_ATTEMPTS}`))
    .returning({ n: schema.sessions.mfaFailures });
  if (!rows.length) {
    await getDb().update(schema.sessions).set({ revokedAt: new Date() }).where(and(eq(schema.sessions.id, sessionId), isNull(schema.sessions.revokedAt)));
    throw tooMany();
  }
  return rows[0]!.n;
}

type Pending = Awaited<ReturnType<typeof pendingSession>>;
async function failed(s: Pending, used: number, email: string, reason: string, message: string): Promise<never> {
  await getDb().insert(schema.loginEvents).values({ userId: s.userId, email, success: false, reason, ip: s.ip, userAgent: s.userAgent });
  if (used >= MAX_MFA_ATTEMPTS) {
    await getDb().update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.id, s.id));
    throw tooMany();
  }
  throw new AppError("unauthenticated", `${message} (${MAX_MFA_ATTEMPTS - used} ${MAX_MFA_ATTEMPTS - used === 1 ? "try" : "tries"} left)`);
}

/**
 * The sign-in is complete: the session gets a new token (the one that waited for two-factor stops working, so a
 * token seen before the second step is worth nothing) and a full session lifetime. Returns the new token.
 */
async function succeeded(s: Pending, email: string, method: "totp" | "passkey" | "recovery_code"): Promise<string> {
  const token = randomToken(32);
  const rows = await getDb().update(schema.sessions).set({ mfaPending: false, mfaFailures: 0, lastSeenAt: new Date(), tokenHash: hashToken(token), expiresAt: new Date(Date.now() + FULL_SESSION_TTL_MS) })
    .where(and(eq(schema.sessions.id, s.id), eq(schema.sessions.mfaPending, true), isNull(schema.sessions.revokedAt))).returning({ id: schema.sessions.id });
  if (!rows.length) throw expired();
  await getDb().insert(schema.loginEvents).values({ userId: s.userId, email, success: true, reason: `mfa_${method}`, ip: s.ip, userAgent: s.userAgent });
  await enforceSessionCap(s.userId, s.id);
  return token;
}

export async function completeWithCode(token: string, code: string) {
  const s = await pendingSession(token);
  const used = await reserveAttempt(s.id, s.userId);
  const user = await loadUser(s.userId);
  if (!user.totpEnabledAt || !user.totpSecretEnc) return failed(s, used, user.email, "bad_totp", "Use another way to verify");
  const step = matchTotpStep(decryptSecret(user.totpSecretEnc), code.trim());
  if (step === null) return failed(s, used, user.email, "bad_totp", "Invalid verification code");
  // Each code works once: a code someone saw over your shoulder is already spent.
  const fresh = await getDb().update(schema.users).set({ totpLastStep: step })
    .where(and(eq(schema.users.id, user.id), sql`(${schema.users.totpLastStep} is null or ${schema.users.totpLastStep} < ${step})`)).returning({ id: schema.users.id });
  if (!fresh.length) return failed(s, used, user.email, "totp_reused", "That code was already used. Wait for the next one");
  return { token: await succeeded(s, user.email, "totp") };
}

export async function completeWithRecoveryCode(token: string, code: string) {
  const s = await pendingSession(token);
  const used = await reserveAttempt(s.id, s.userId);
  const user = await loadUser(s.userId);
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) return failed(s, used, user.email, "bad_recovery_code", "That isn't a recovery code");
  const h = hashCode(normalized);
  // Removes the code only if it is still there: two simultaneous uses of one code can't both succeed.
  const res = await getDb().execute<{ left: number }>(sql`
    update users set recovery_codes_hash = recovery_codes_hash - ${h}::text, updated_at = now()
    where id = ${user.id} and recovery_codes_hash ? ${h}::text
    returning jsonb_array_length(recovery_codes_hash)::int as "left"`);
  const row = res.rows[0];
  if (!row) return failed(s, used, user.email, "bad_recovery_code", "That recovery code is incorrect or already used");
  const newToken = await succeeded(s, user.email, "recovery_code");
  await audit({ orgId: await orgIdOf(user.id), actorUserId: user.id, action: "user.mfa_recovery_code_used", targetType: "user", targetId: user.id, ip: s.ip, meta: { left: row.left } });
  const { queueAccountEmail } = await import("./recovery");
  const member = await membershipOf(user.id);
  await queueAccountEmail(member?.orgId, user.email, "A recovery code was used to sign in", [
    `Hello ${user.displayName},`, "",
    `Someone signed in to ${user.email} with a two-factor recovery code${s.ip ? ` from ${s.ip}` : ""}. You have ${row.left} unused code${row.left === 1 ? "" : "s"} left.`,
    ...(row.left <= 3 ? ["", "Make a new set in Settings → Security & sessions before you run out."] : []),
    "", "If this wasn't you, change your password and contact your administrator right away.",
  ]);
  return { recoveryCodesLeft: row.left, token: newToken };
}

export async function passkeySignInOptions(token: string) {
  const s = await pendingSession(token);
  const creds = await getDb().select({ id: C.credentialId, transports: C.transports }).from(C).where(eq(C.userId, s.userId));
  if (!creds.length) throw new AppError("invalid_input", "No passkey is set up for this account");
  const options = await generateAuthenticationOptions({ rpID: relyingParty().id, allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports })), userVerification: "preferred" });
  await storeChallenge(s.id, "authenticate", options.challenge);
  return options;
}

export async function completeWithPasskey(token: string, response: AuthenticationResponseJSON) {
  const s = await pendingSession(token);
  const used = await reserveAttempt(s.id, s.userId);
  const user = await loadUser(s.userId);
  const challenge = await takeChallenge(s.id, "authenticate");
  if (!challenge) return failed(s, used, user.email, "bad_passkey", "That took too long. Try again");
  const cred = await getDb().query.webauthnCredentials.findFirst({ where: and(eq(C.credentialId, String(response?.id ?? "")), eq(C.userId, user.id)) });
  if (!cred) return failed(s, used, user.email, "bad_passkey", "That passkey isn't registered for this account");
  const rp = relyingParty();
  let newCounter: number;
  try {
    const v = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: false,
      credential: { id: cred.credentialId, publicKey: new Uint8Array(Buffer.from(cred.publicKey, "base64url")), counter: cred.counter, transports: cred.transports },
    });
    if (!v.verified) throw new Error("not verified");
    newCounter = v.authenticationInfo.newCounter;
  } catch {
    return failed(s, used, user.email, "bad_passkey", "The passkey couldn't be verified");
  }
  await getDb().update(C).set({ counter: newCounter, lastUsedAt: new Date() }).where(eq(C.id, cred.id));
  return { token: await succeeded(s, user.email, "passkey") };
}

export async function pendingMethods(token: string): Promise<MfaMethods> {
  return methodsFor((await pendingSession(token)).userId);
}

// ================================================================ administrators
/**
 * For someone who lost their phone, passkeys and recovery codes: removes every second factor and signs
 * them out everywhere. Same rules as admin password resets: not yourself, not the super administrator,
 * and only the super administrator can do it for another administrator.
 */
export async function adminResetMfa(ctx: AdminCtx, targetId: string) {
  const db = getDb();
  if (targetId === ctx.userId) throw new AppError("invalid_input", "Manage your own two-factor settings in Settings → Security & sessions");
  const member = await db.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, targetId)) });
  if (!member) throw notFound("User");
  if (member.role === "super_admin") throw new AppError("forbidden", "The super administrator's two-factor settings can only be changed by the super administrator");
  if (member.role === "admin" && ctx.role !== "super_admin") throw new AppError("forbidden", "Only the super administrator can reset another administrator's two-factor authentication");
  const { roleBeyondActor, ROLE_BEYOND_ACTOR_ERROR } = await import("../admin/roles");
  if (await roleBeyondActor(ctx, member.customRoleId)) throw new AppError("forbidden", ROLE_BEYOND_ACTOR_ERROR);
  const user = await loadUser(targetId);
  if (!(await hasSecondFactor(user))) throw new AppError("invalid_input", "This person doesn't have two-factor authentication on");
  await db.transaction(async (tx) => {
    await tx.update(U).set({ totpEnabledAt: null, totpSecretEnc: null, recoveryCodesHash: null, updatedAt: new Date() }).where(eq(U.id, targetId));
    await tx.delete(C).where(eq(C.userId, targetId));
    await tx.update(schema.sessions).set({ revokedAt: new Date() }).where(and(eq(schema.sessions.userId, targetId), isNull(schema.sessions.revokedAt)));
    // A reset usually means the factor was lost or taken: nothing that skipped it (app passwords, API tokens) survives.
    await tx.delete(schema.appPasswords).where(eq(schema.appPasswords.userId, targetId));
    await tx.delete(schema.apiTokens).where(eq(schema.apiTokens.userId, targetId));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.mfa_reset", targetType: "user", targetId }, tx);
  });
  const { queueAccountEmail } = await import("./recovery");
  await queueAccountEmail(ctx.orgId, user.email, "Your two-factor authentication was reset", [
    `Hello ${user.displayName},`, "", `An administrator removed the two-factor authentication on ${user.email} and signed you out everywhere. Mail-app passwords and API tokens were revoked.`,
    "Sign in with your password and set it up again in Settings → Security & sessions.", "", "If you didn't ask for this, contact your administrator right away.",
  ]);
}
