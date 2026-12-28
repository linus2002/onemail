/**
 * Authentication engine: registration, login with brute-force throttling,
 * two-factor (see mfa.ts), session issuance/rotation/revocation, password changes.
 * Framework-agnostic (no Next.js imports) so it is unit/integration testable.
 */
import { and, count, desc, eq, gt, isNull, ne } from "drizzle-orm";
import { groupRequiresMfaSql } from "../mail/group-policy";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { encryptSecret, generateTotpSecret, hashPassword, hashToken, randomToken, totpUri, verifyPassword } from "../security/crypto";
import { completeWithCode, confirmTotp, hasSecondFactor, methodsFor, MFA_PENDING_TTL_MS, removeTotp, secondFactorSql, type MfaMethods } from "./mfa";
import { createOrganizationWithOwner } from "../org/provisioning";
import { notifyDomainLost, signupDomainClaim, type Resolvers } from "../admin/domain-dns";
import { checkDirectoryPassword } from "../directory/sync";
import { passwordSignInBlocked } from "../sso/saml";
import { allowPublicSignup } from "../env";
import { beginSignInAttempt, checkCurrentPassword, TOO_MANY_SIGNIN_ATTEMPTS } from "./throttle";
import {
  assertPasswordAllowed, DEFAULT_SECURITY, enforceSessionCap, ipAllowed, ipBlockedError, membershipOf, parseSecurity, requiredActions,
  securityForOrg, type RequiredAction, type SecuritySettings,
} from "./security-policy";

export const SESSION_TTL_MS = 30 * 24 * 3600_000;
/** New organizations from one client address per hour (public sign-up). */
const MAX_SIGNUPS_PER_IP_HOUR = 5;

/** Baseline shape only; each organization's password policy (security-policy.ts) adds its own rules. */
export const passwordSchema = z.string().min(8, "Password must be at least 8 characters").max(256);

export const registerSchema = z.object({
  orgName: z.string().trim().min(2).max(100),
  domain: z.string().trim().toLowerCase().regex(/^(?!-)[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/, "Enter a valid domain such as example.com"),
  localPart: z.string().trim().toLowerCase().regex(/^[a-z0-9._+-]{1,64}$/, "Use letters, numbers, dots, dashes or underscores"),
  displayName: z.string().trim().min(1).max(100),
  password: passwordSchema,
});

export interface ClientInfo {
  ip: string | null;
  userAgent: string | null;
}

/**
 * Public sign-up gate: ALLOW_PUBLIC_SIGNUP (off by default in production) and at most
 * MAX_SIGNUPS_PER_IP_HOUR new organizations per client address per hour. Requests whose address
 * is unknown (no trusted proxy, see TRUST_PROXY) share one allowance.
 */
export async function assertSignupAllowed(client: ClientInfo): Promise<void> {
  if (!allowPublicSignup()) throw new AppError("forbidden", "Sign-up is turned off on this server. Ask your administrator for an invitation.");
  const [r] = await getDb().select({ n: count() }).from(schema.auditLogs).where(and(
    eq(schema.auditLogs.action, "org.create"),
    client.ip ? eq(schema.auditLogs.ip, client.ip) : isNull(schema.auditLogs.ip),
    gt(schema.auditLogs.createdAt, new Date(Date.now() - 3600_000)),
  ));
  if ((r?.n ?? 0) >= MAX_SIGNUPS_PER_IP_HOUR) throw new AppError("rate_limited", "Too many new organizations were created from your network. Try again in an hour.");
}

/**
 * resolvers: DNS lookups for claiming a domain another organization added but never verified (tests replace them).
 */
export async function register(input: z.infer<typeof registerSchema>, client: ClientInfo, opts: { resolvers?: Pick<Resolvers, "txt"> } = {}) {
  await assertPasswordAllowed(DEFAULT_SECURITY, input.password);
  // The domain is held by another organization: refused when they verified it; when they didn't, this sign-up
  // takes it over once its TXT record proves ownership (the error says which record to publish).
  const claim = await signupDomainClaim({ domain: input.domain, email: `${input.localPart}@${input.domain}`, password: input.password }, opts.resolvers);
  const passwordHash = await hashPassword(input.password);
  const result = await createOrganizationWithOwner({ ...input, passwordHash }, claim ? { claim } : {});
  if (result.claimed) await notifyDomainLost(result.claimed);
  await audit({ orgId: result.org.id, actorUserId: result.user.id, action: "org.create", targetType: "organization", targetId: result.org.id, ip: client.ip });
  const session = await createSession(result.user.id, client, false);
  return { ...result, session };
}

export async function createSession(userId: string, client: ClientInfo, mfaPending: boolean) {
  const token = randomToken(32);
  const [row] = await getDb().insert(schema.sessions).values({
    userId, tokenHash: hashToken(token), mfaPending, ip: client.ip, userAgent: client.userAgent?.slice(0, 500) ?? null,
    // A sign-in waiting for two-factor is short-lived; completing it issues a new token with the full lifetime (mfa.ts).
    expiresAt: new Date(Date.now() + (mfaPending ? MFA_PENDING_TTL_MS : SESSION_TTL_MS)),
  }).returning();
  // A complete sign-in counts against the organization's device limit; one waiting for two-factor counts once it finishes.
  if (!mfaPending) await enforceSessionCap(userId, row!.id);
  return { token, session: row! };
}

export type LoginResult = { status: "ok"; token: string } | { status: "mfa_required"; token: string; methods: MfaMethods };

export async function login(email: string, password: string, client: ClientInfo): Promise<LoginResult> {
  const db = getDb();
  const normalized = email.trim().toLowerCase();
  // Recorded before the password is checked, so parallel guesses count against each other (throttle.ts).
  const attempt = await beginSignInAttempt({ email: normalized, ip: client.ip, channel: "web", userAgent: client.userAgent });
  if (!attempt.allowed) throw new AppError("rate_limited", TOO_MANY_SIGNIN_ATTEMPTS);

  const user = await db.query.users.findFirst({ where: eq(schema.users.email, normalized) });
  const record = (success: boolean, reason?: string) => attempt.finish({ success, reason, userId: user?.id ?? null });
  // Directory-managed accounts check the password with the directory; others run a hash comparison
  // (always, so response timing does not reveal whether the account exists).
  let ok: boolean;
  if (user?.directoryManaged) {
    try { ok = await checkDirectoryPassword(user, password); } catch (e) { await record(false, "directory_unavailable"); throw e; }
  } else ok = await verifyPassword(password, user?.passwordHash ?? "scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA");
  if (!user || !ok) {
    await record(false, "bad_credentials");
    throw new AppError("unauthenticated", "Incorrect email address or password");
  }
  if (user.status !== "active") {
    await record(false, `status_${user.status}`);
    throw new AppError("forbidden", "This account is suspended. Contact your administrator.");
  }
  const member = await membershipOf(user.id);
  // Checked after the password, so it doesn't reveal which account is the super admin.
  if (await passwordSignInBlocked(member?.orgId, member?.role)) {
    await record(false, "sso_required");
    throw new AppError("forbidden", "Your organization signs in with single sign-on. Choose “Sign in with single sign-on”.", { sso: true });
  }
  const security = await securityForOrg(member?.orgId);
  if (!ipAllowed(security.ipRestriction, client.ip)) {
    await record(false, "ip_blocked");
    throw ipBlockedError(client.ip);
  }
  const mfa = await hasSecondFactor(user);
  await record(true, mfa ? "password_ok_mfa_pending" : undefined);
  const { token } = await createSession(user.id, client, mfa);
  return mfa ? { status: "mfa_required", token, methods: await methodsFor(user.id) } : { status: "ok", token };
}

/** Second step with an authenticator-app code. Passkeys and recovery codes: see mfa.ts. */
/** Completes a sign-in waiting for two-factor. Returns the session's new token (the pending one stops working). */
export async function completeMfa(token: string, code: string): Promise<string> {
  return (await completeWithCode(token, code)).token;
}

export interface SessionUser {
  sessionId: string;
  userId: string;
  email: string;
  displayName: string;
  orgId?: string | null;
  /** Steps the organization's security policy requires before the app can be used. */
  requiredActions?: RequiredAction[];
  security?: SecuritySettings;
  /** Browser sessions: the latest moment the session can still be good without being used again. */
  validUntil?: Date;
}

/** touch = false: check a session without counting it as activity (account switching lists parked sessions). */
export async function resolveSession(token: string | undefined, opts: { touch?: boolean } = {}): Promise<SessionUser | null> {
  if (!token) return null;
  const db = getDb();
  const rows = await db.select({
    sessionId: schema.sessions.id, userId: schema.users.id, email: schema.users.email, displayName: schema.users.displayName,
    expiresAt: schema.sessions.expiresAt, mfaPending: schema.sessions.mfaPending, lastSeenAt: schema.sessions.lastSeenAt, status: schema.users.status,
    sessionCreatedAt: schema.sessions.createdAt, totpEnabledAt: schema.users.totpEnabledAt, passwordChangedAt: schema.users.passwordChangedAt,
    userCreatedAt: schema.users.createdAt, mustChangePassword: schema.users.mustChangePassword, directoryManaged: schema.users.directoryManaged,
    orgId: schema.orgMembers.orgId, role: schema.orgMembers.role, memberStatus: schema.orgMembers.status, policies: schema.organizations.policies, mfaEnabled: secondFactorSql, groupMfa: groupRequiresMfaSql(schema.users.id),
  }).from(schema.sessions).innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .leftJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
    .leftJoin(schema.organizations, eq(schema.organizations.id, schema.orgMembers.orgId))
    .where(and(eq(schema.sessions.tokenHash, hashToken(token)), isNull(schema.sessions.revokedAt))).limit(1);
  const r = rows[0];
  // A suspended membership counts too (as for API tokens), not only the account's own status.
  if (!r || r.mfaPending || r.expiresAt < new Date() || r.status !== "active" || (r.memberStatus && r.memberStatus !== "active")) return null;
  const security = parseSecurity((r.policies as { security?: unknown } | null)?.security);
  // Session limits from the organization's security policy. lastSeenAt is refreshed
  // at most every 5 minutes, so the idle timeout is accurate to within that.
  const now = Date.now();
  const idle = security.sessions.idleTimeoutMinutes;
  const life = security.sessions.maxLifetimeHours;
  if ((idle && now - r.lastSeenAt.getTime() > idle * 60_000) || (life && now - r.sessionCreatedAt.getTime() > life * 3600_000)) {
    await db.update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.id, r.sessionId));
    return null;
  }
  // The idle clock runs from the last recorded activity (refreshed at most every 5 minutes).
  let lastSeen = r.lastSeenAt.getTime();
  if (opts.touch !== false && now - lastSeen > 5 * 60_000) {
    await db.update(schema.sessions).set({ lastSeenAt: new Date() }).where(eq(schema.sessions.id, r.sessionId));
    lastSeen = now;
  }
  // The latest moment this session can still be good without being used again: its expiry, the organization's
  // maximum lifetime and idle timeout. The offline copy of mail isn't shown past it (public/sw.js).
  const validUntil = new Date(Math.min(r.expiresAt.getTime(), life ? r.sessionCreatedAt.getTime() + life * 3600_000 : Infinity, idle ? lastSeen + idle * 60_000 : Infinity));
  return {
    sessionId: r.sessionId, userId: r.userId, email: r.email, displayName: r.displayName, orgId: r.orgId, security, validUntil,
    requiredActions: requiredActions(security, {
      // The directory owns the password of directory-managed accounts: no Bishnoi expiry or forced change.
      role: r.role, mfaEnabled: Boolean(r.mfaEnabled), groupMfa: Boolean(r.groupMfa), mustChangePassword: r.directoryManaged ? false : r.mustChangePassword, passwordChangedAt: r.directoryManaged ? new Date() : r.passwordChangedAt ?? r.userCreatedAt,
    }),
  };
}

export async function logout(token: string): Promise<void> {
  await getDb().update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.tokenHash, hashToken(token)));
}

export async function listSessions(userId: string) {
  return getDb().select({
    id: schema.sessions.id, ip: schema.sessions.ip, userAgent: schema.sessions.userAgent,
    createdAt: schema.sessions.createdAt, lastSeenAt: schema.sessions.lastSeenAt,
  }).from(schema.sessions)
    .where(and(eq(schema.sessions.userId, userId), isNull(schema.sessions.revokedAt), gt(schema.sessions.expiresAt, new Date()), eq(schema.sessions.mfaPending, false)))
    .orderBy(desc(schema.sessions.lastSeenAt));
}

export async function revokeSession(userId: string, sessionId: string): Promise<void> {
  await getDb().update(schema.sessions).set({ revokedAt: new Date() }).where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.userId, userId)));
}

/** "Sign out everywhere else": every session but the current one. Returns how many were signed out. */
export async function revokeOtherSessions(userId: string, keepSessionId: string): Promise<number> {
  const rows = await getDb().update(schema.sessions).set({ revokedAt: new Date() })
    .where(and(eq(schema.sessions.userId, userId), ne(schema.sessions.id, keepSessionId), isNull(schema.sessions.revokedAt))).returning({ id: schema.sessions.id });
  if (rows.length) await audit({ orgId: (await membershipOf(userId))?.orgId ?? null, actorUserId: userId, action: "user.sessions_sign_out_others", targetType: "user", targetId: userId, meta: { count: rows.length } });
  return rows.length;
}

export async function loginHistory(userId: string, limit = 50) {
  return getDb().select().from(schema.loginEvents).where(eq(schema.loginEvents.userId, userId)).orderBy(desc(schema.loginEvents.createdAt)).limit(limit);
}

export async function changePassword(userId: string, current: string, next: string, keepSessionId: string): Promise<void> {
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  if (user?.directoryManaged) throw new AppError("invalid_input", "Your password is managed by your organization's directory. Change it there.");
  if (!user || !(await checkCurrentPassword(user, () => verifyPassword(current, user.passwordHash)))) throw new AppError("invalid_input", "Current password is incorrect");
  passwordSchema.parse(next);
  const orgId = (await membershipOf(userId))?.orgId ?? null;
  const security = await securityForOrg(orgId);
  await assertPasswordAllowed(security, next, [user.passwordHash, ...user.passwordHistory]);
  const passwordHash = await hashPassword(next);
  await db.transaction(async (tx) => {
    await tx.update(schema.users).set({
      passwordHash, passwordChangedAt: new Date(), mustChangePassword: false,
      passwordHistory: [user.passwordHash, ...user.passwordHistory].slice(0, 10),
    }).where(eq(schema.users.id, userId));
    // Sign out every other device after a password change.
    await tx.update(schema.sessions).set({ revokedAt: new Date() })
      .where(and(eq(schema.sessions.userId, userId), isNull(schema.sessions.revokedAt), ne(schema.sessions.id, keepSessionId)));
    // People change their password after a scare: whatever else signs in without it (mail-app passwords,
    // API tokens) stops too, as after a reset.
    await tx.delete(schema.appPasswords).where(eq(schema.appPasswords.userId, userId));
    await tx.delete(schema.apiTokens).where(eq(schema.apiTokens.userId, userId));
    await audit({ orgId, actorUserId: userId, action: "user.password_change", targetType: "user", targetId: userId }, tx);
  });
}

/** A sign-in this recent stands in for typing the password again (the setup asked for right after signing in). */
const RECENT_SIGN_IN_MS = 10 * 60_000;

/** Shown when an account without a password (single sign-on) needs a fresh sign-in for a sensitive change. */
export const SIGN_IN_AGAIN = "For your security, sign out and sign in again, then do this within 10 minutes.";

/**
 * Sensitive changes that hand out lasting access (an authenticator app, an app password, an API token) need the
 * person, not just their session: the password, or a sign-in in the last few minutes. An account with no password
 * (single sign-on, SCIM) can only show it with a fresh sign-in, so an old stolen session can't do these.
 * API tokens ("token:…") never count as a recent sign-in.
 */
export async function assertReauthenticated(user: typeof schema.users.$inferSelect, from: { sessionId: string; password?: string }) {
  const session = z.string().uuid().safeParse(from.sessionId).success
    ? await getDb().query.sessions.findFirst({ where: and(eq(schema.sessions.id, from.sessionId), eq(schema.sessions.userId, user.id)) }) : undefined;
  const recent = Boolean(session && Date.now() - session.createdAt.getTime() < RECENT_SIGN_IN_MS);
  const passwordless = !user.directoryManaged && user.passwordHash.startsWith("!");
  if (passwordless) {
    if (!recent) throw new AppError("forbidden", SIGN_IN_AGAIN);
    return;
  }
  if (recent && from.password === undefined) return;
  const { assertPassword } = await import("./mfa");
  await assertPassword(user, from.password);
}

/**
 * Starts authenticator app setup. Like adding a passkey it needs the password, so a stolen session can't plant its
 * own authenticator (and take the recovery codes): unless the session signed in within the last few minutes.
 */
export async function beginTotpSetup(userId: string, from?: { sessionId: string; password?: string }) {
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  if (!user) throw new AppError("not_found", "User not found");
  if (user.totpEnabledAt) throw new AppError("conflict", "Two-factor authentication is already enabled");
  // `from` is the signed-in request (the API always passes it); calls inside the server set up on the person's behalf.
  if (from) await assertReauthenticated(user, from);
  const secret = generateTotpSecret();
  await db.update(schema.users).set({ totpSecretEnc: encryptSecret(secret) }).where(eq(schema.users.id, userId));
  return { secret, uri: totpUri(secret, user.email) };
}

/** Turns the authenticator app on. The first two-factor method also returns recovery codes (shown once). */
export async function confirmTotpSetup(userId: string, code: string): Promise<{ recoveryCodes?: string[] }> {
  return confirmTotp(userId, code);
}

/** Removes the authenticator app (needs the password). Refused if it is the last method and the organization requires two-factor. */
export async function disableTotp(userId: string, password: string, sessionId?: string): Promise<void> {
  await removeTotp(userId, password, sessionId);
}
