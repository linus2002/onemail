/**
 * Authentication engine: registration, login with brute-force throttling,
 * TOTP two-factor, session issuance/rotation/revocation, password changes.
 * Framework-agnostic (no Next.js imports) so it is unit/integration testable.
 */
import { and, count, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import {
  decryptSecret, encryptSecret, generateTotpSecret, hashPassword, hashToken, randomToken, totpUri, verifyPassword, verifyTotp,
} from "../security/crypto";
import { createOrganizationWithOwner } from "../org/provisioning";
import { checkDirectoryPassword } from "../directory/sync";
import { passwordSignInBlocked } from "../sso/saml";
import {
  assertPasswordAllowed, DEFAULT_SECURITY, ipAllowed, ipBlockedError, membershipOf, mfaRequired, parseSecurity, requiredActions,
  securityForOrg, type RequiredAction, type SecuritySettings,
} from "./security-policy";

export const SESSION_TTL_MS = 30 * 24 * 3600_000;
const MAX_FAILED_LOGINS = 8;
const FAILED_WINDOW_MS = 15 * 60_000;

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

export async function register(input: z.infer<typeof registerSchema>, client: ClientInfo) {
  await assertPasswordAllowed(DEFAULT_SECURITY, input.password);
  const passwordHash = await hashPassword(input.password);
  const result = await createOrganizationWithOwner({ ...input, passwordHash });
  await audit({ orgId: result.org.id, actorUserId: result.user.id, action: "org.create", targetType: "organization", targetId: result.org.id, ip: client.ip });
  const session = await createSession(result.user.id, client, false);
  return { ...result, session };
}

export async function createSession(userId: string, client: ClientInfo, mfaPending: boolean) {
  const token = randomToken(32);
  const [row] = await getDb().insert(schema.sessions).values({
    userId, tokenHash: hashToken(token), mfaPending, ip: client.ip, userAgent: client.userAgent?.slice(0, 500) ?? null,
    expiresAt: new Date(Date.now() + SESSION_TTL_MS),
  }).returning();
  return { token, session: row! };
}

export type LoginResult = { status: "ok"; token: string } | { status: "mfa_required"; token: string };

export async function login(email: string, password: string, client: ClientInfo): Promise<LoginResult> {
  const db = getDb();
  const normalized = email.trim().toLowerCase();
  // Failures since the last success (a sign-in or a password reset) inside the window.
  const [recent] = await db.select({ n: count() }).from(schema.loginEvents).where(and(
    eq(schema.loginEvents.email, normalized), eq(schema.loginEvents.success, false),
    gt(schema.loginEvents.createdAt, new Date(Date.now() - FAILED_WINDOW_MS)),
    sql`${schema.loginEvents.createdAt} > coalesce((select max(le.created_at) from login_events le where le.email = ${normalized} and le.success), '-infinity'::timestamptz)`,
  ));
  if ((recent?.n ?? 0) >= MAX_FAILED_LOGINS) throw new AppError("rate_limited", "Too many failed sign-in attempts. Try again in 15 minutes.");

  const user = await db.query.users.findFirst({ where: eq(schema.users.email, normalized) });
  const record = (success: boolean, reason?: string) => db.insert(schema.loginEvents).values({
    userId: user?.id ?? null, email: normalized, success, reason, ip: client.ip, userAgent: client.userAgent?.slice(0, 500) ?? null,
  });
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
  const mfa = Boolean(user.totpEnabledAt);
  await record(true, mfa ? "password_ok_mfa_pending" : undefined);
  const { token } = await createSession(user.id, client, mfa);
  return { status: mfa ? "mfa_required" : "ok", token };
}

export async function completeMfa(token: string, code: string): Promise<void> {
  const db = getDb();
  const s = await db.query.sessions.findFirst({ where: and(eq(schema.sessions.tokenHash, hashToken(token)), isNull(schema.sessions.revokedAt)) });
  if (!s || !s.mfaPending || s.expiresAt < new Date()) throw new AppError("unauthenticated", "Session expired, sign in again");
  const user = await db.query.users.findFirst({ where: eq(schema.users.id, s.userId) });
  if (!user?.totpSecretEnc) throw new AppError("unauthenticated", "Two-factor is not configured");
  if (!verifyTotp(decryptSecret(user.totpSecretEnc), code.trim())) {
    await db.insert(schema.loginEvents).values({ userId: user.id, email: user.email, success: false, reason: "bad_totp", ip: s.ip });
    throw new AppError("unauthenticated", "Invalid verification code");
  }
  await db.update(schema.sessions).set({ mfaPending: false }).where(eq(schema.sessions.id, s.id));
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
}

export async function resolveSession(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  const db = getDb();
  const rows = await db.select({
    sessionId: schema.sessions.id, userId: schema.users.id, email: schema.users.email, displayName: schema.users.displayName,
    expiresAt: schema.sessions.expiresAt, mfaPending: schema.sessions.mfaPending, lastSeenAt: schema.sessions.lastSeenAt, status: schema.users.status,
    sessionCreatedAt: schema.sessions.createdAt, totpEnabledAt: schema.users.totpEnabledAt, passwordChangedAt: schema.users.passwordChangedAt,
    userCreatedAt: schema.users.createdAt, mustChangePassword: schema.users.mustChangePassword, directoryManaged: schema.users.directoryManaged,
    orgId: schema.orgMembers.orgId, role: schema.orgMembers.role, policies: schema.organizations.policies,
  }).from(schema.sessions).innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
    .leftJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
    .leftJoin(schema.organizations, eq(schema.organizations.id, schema.orgMembers.orgId))
    .where(and(eq(schema.sessions.tokenHash, hashToken(token)), isNull(schema.sessions.revokedAt))).limit(1);
  const r = rows[0];
  if (!r || r.mfaPending || r.expiresAt < new Date() || r.status !== "active") return null;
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
  if (now - r.lastSeenAt.getTime() > 5 * 60_000) {
    await db.update(schema.sessions).set({ lastSeenAt: new Date() }).where(eq(schema.sessions.id, r.sessionId));
  }
  return {
    sessionId: r.sessionId, userId: r.userId, email: r.email, displayName: r.displayName, orgId: r.orgId, security,
    requiredActions: requiredActions(security, {
      // The directory owns the password of directory-managed accounts: no Relaymail expiry or forced change.
      role: r.role, totpEnabled: Boolean(r.totpEnabledAt), mustChangePassword: r.directoryManaged ? false : r.mustChangePassword, passwordChangedAt: r.directoryManaged ? new Date() : r.passwordChangedAt ?? r.userCreatedAt,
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

export async function loginHistory(userId: string, limit = 50) {
  return getDb().select().from(schema.loginEvents).where(eq(schema.loginEvents.userId, userId)).orderBy(desc(schema.loginEvents.createdAt)).limit(limit);
}

export async function changePassword(userId: string, current: string, next: string, keepSessionId: string): Promise<void> {
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  if (user?.directoryManaged) throw new AppError("invalid_input", "Your password is managed by your organization's directory. Change it there.");
  if (!user || !(await verifyPassword(current, user.passwordHash))) throw new AppError("invalid_input", "Current password is incorrect");
  passwordSchema.parse(next);
  const security = await securityForOrg((await membershipOf(userId))?.orgId);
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
    await audit({ actorUserId: userId, action: "user.password_change", targetType: "user", targetId: userId }, tx);
  });
}

export async function beginTotpSetup(userId: string) {
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  if (!user) throw new AppError("not_found", "User not found");
  if (user.totpEnabledAt) throw new AppError("conflict", "Two-factor authentication is already enabled");
  const secret = generateTotpSecret();
  await db.update(schema.users).set({ totpSecretEnc: encryptSecret(secret) }).where(eq(schema.users.id, userId));
  return { secret, uri: totpUri(secret, user.email) };
}

export async function confirmTotpSetup(userId: string, code: string): Promise<void> {
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  if (!user?.totpSecretEnc) throw new AppError("invalid_input", "Start two-factor setup first");
  if (!verifyTotp(decryptSecret(user.totpSecretEnc), code.trim())) throw new AppError("invalid_input", "Invalid verification code");
  await db.update(schema.users).set({ totpEnabledAt: new Date() }).where(eq(schema.users.id, userId));
  await audit({ actorUserId: userId, action: "user.mfa_enable", targetType: "user", targetId: userId });
}

export async function disableTotp(userId: string, password: string): Promise<void> {
  const db = getDb();
  const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  if (!user || !(await verifyPassword(password, user.passwordHash))) throw new AppError("invalid_input", "Password is incorrect");
  const member = await membershipOf(userId);
  if (mfaRequired(await securityForOrg(member?.orgId), member?.role)) throw new AppError("forbidden", "Your organization requires two-factor authentication, so it cannot be turned off");
  await db.update(schema.users).set({ totpEnabledAt: null, totpSecretEnc: null }).where(eq(schema.users.id, userId));
  await audit({ actorUserId: userId, action: "user.mfa_disable", targetType: "user", targetId: userId });
}
