/**
 * Personal API tokens: call the JSON API (API_DOCUMENTATION.md) from scripts and integrations with
 *   Authorization: Bearer rm_…
 * A token acts as the person who made it, with their mailbox permissions, and is either read-only
 * (GET) or read-write. It can never reach account security (password, two-factor, sessions, app
 * passwords, other tokens), the admin console or outside-account credentials: those stay behind a
 * signed-in session. The organization's allowed-IP list and required account actions apply as for
 * sign-in. Only the SHA-256 of a token is stored.
 */
import { and, count, desc, eq, isNull, or, gt, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { randomToken, sha256Hex } from "../security/crypto";
import { assertIntegration, parseSecurity, requiredActions, ipAllowed, ipBlockedError } from "../auth/security-policy";
import { secondFactorSql } from "../auth/mfa";
import { groupRequiresMfaSql } from "../mail/group-policy";
import type { SessionUser } from "../auth/service";
import { takeShared } from "../platform/shared-rate-limit";

const MAX_TOKENS = 25;
const PREFIX = "rm_";
const hash = (token: string) => sha256Hex(`api:${token}`);

export type TokenAccess = "read" | "write";
export type TokenUser = SessionUser & { apiToken: { id: string; access: TokenAccess } };

export async function createApiToken(userId: string, input: { name: string; access: TokenAccess; expiresInDays: number | null }, from?: { sessionId: string; password?: string }) {
  const db = getDb();
  await assertIntegration(userId, "apiTokens");
  // A token outlives the session that made it: the password or a fresh sign-in, as for an authenticator app.
  if (from) {
    const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
    if (!user) throw new AppError("not_found", "User not found");
    const { assertReauthenticated } = await import("../auth/service");
    await assertReauthenticated(user, from);
  }
  const name = input.name.trim().slice(0, 60);
  if (!name) throw new AppError("invalid_input", "Give the token a name, such as \"CRM sync\"");
  const [{ n }] = await db.select({ n: count() }).from(schema.apiTokens).where(eq(schema.apiTokens.userId, userId)) as [{ n: number }];
  if (n >= MAX_TOKENS) throw new AppError("invalid_input", `You can have at most ${MAX_TOKENS} API tokens. Revoke one you no longer use.`);
  const token = `${PREFIX}${randomToken(32)}`;
  const expiresAt = input.expiresInDays ? new Date(Date.now() + input.expiresInDays * 86400_000) : null;
  const [row] = await db.insert(schema.apiTokens).values({ userId, name, tokenHash: hash(token), prefix: token.slice(0, 10), access: input.access, expiresAt }).returning();
  const member = await db.query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) });
  await audit({ orgId: member?.orgId, actorUserId: userId, action: "user.api_token_create", targetType: "user", targetId: userId, meta: { name, access: input.access, expiresAt } });
  return { id: row!.id, name, access: input.access, expiresAt, token };
}

export async function listApiTokens(userId: string) {
  const t = schema.apiTokens;
  return getDb().select({ id: t.id, name: t.name, prefix: t.prefix, access: t.access, expiresAt: t.expiresAt, lastUsedAt: t.lastUsedAt, lastUsedIp: t.lastUsedIp, createdAt: t.createdAt })
    .from(t).where(eq(t.userId, userId)).orderBy(desc(t.createdAt));
}

export async function revokeApiToken(userId: string, id: string) {
  const [row] = await getDb().delete(schema.apiTokens).where(and(eq(schema.apiTokens.id, id), eq(schema.apiTokens.userId, userId))).returning();
  if (!row) throw new AppError("not_found", "Token not found");
  const member = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) });
  await audit({ orgId: member?.orgId, actorUserId: userId, action: "user.api_token_revoke", targetType: "user", targetId: userId, meta: { name: row.name } });
}

/** Routes a token may never use: account security, the admin console, sign-in, outside-account credentials. */
const TOKEN_DENIED = [
  /^auth\//, /^admin\//, /^scim\//, /^me\/(password|mfa|passkeys|recovery-codes|recovery-email|sessions|login-history|app-passwords|api-tokens|security|mail-apps|push|smime)/,
  /^mailboxes\/:mb\/external-accounts/, /^mailboxes\/:mb\/send-as/, /^mailboxes\/:mb\/forwarding/,
  // Filters can forward and auto-reply: changing them is as sensitive as forwarding.
  /^mailboxes\/:mb\/filters/, /^mailboxes\/:mb\/sieve/,
];
/**
 * Changes a token may not make (reading stays allowed): public message links, folder shares, webhooks, the
 * vacation reply, calendar feeds and calendar/note/bookmark shares all keep sending mail or data out after the
 * token itself is revoked. Removing one (DELETE) is fine.
 */
const TOKEN_DENIED_WRITES = [
  /^mailboxes\/:mb\/messages\/:id\/share$/, /^mailboxes\/:mb\/folders\/:id\/shares$/, /^mailboxes\/:mb\/folder-shares\/:id$/,
  /^webhooks(\/|$)/, /^mailboxes\/:mb\/vacation$/,
  // Calendar feeds publish a calendar at a public URL; calendar, note and bookmark shares hand data to others.
  /^calendars\/:id\/feed$/, /^calendars\/:id\/shares$/, /^notes\/:id\/shares$/, /^bookmarks\/collection-shares$/,
  // Booking pages are public scheduling links: outsiders see free/busy and add events.
  /^calendar\/booking-pages(\/|$)/,
  // Large attachments are downloaded through public links that outlive the token.
  /^mailboxes\/:mb\/large-files(\/|$)/,
];
export const tokenAllowedRoute = (pattern: string, method = "GET") =>
  !TOKEN_DENIED.some((re) => re.test(pattern))
  && (method === "GET" || method === "DELETE" || !TOKEN_DENIED_WRITES.some((re) => re.test(pattern)));

const RATE_PER_MINUTE = Number(process.env.API_TOKEN_RATE_PER_MINUTE || 600);

/** The person behind a bearer token, or an error explaining why it can't be used for this request. */
export async function tokenUser(authorization: string, ip: string | null, route: { pattern: string; method: string }): Promise<TokenUser> {
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!token.startsWith(PREFIX)) throw new AppError("unauthenticated", "Invalid API token");
  const db = getDb();
  const t = schema.apiTokens;
  const rows = await db.select({
    id: t.id, access: t.access, lastUsedAt: t.lastUsedAt, userId: schema.users.id, email: schema.users.email, displayName: schema.users.displayName, status: schema.users.status,
    mustChangePassword: schema.users.mustChangePassword, directoryManaged: schema.users.directoryManaged, passwordChangedAt: schema.users.passwordChangedAt, userCreatedAt: schema.users.createdAt,
    orgId: schema.orgMembers.orgId, role: schema.orgMembers.role, memberStatus: schema.orgMembers.status, policies: schema.organizations.policies, mfaEnabled: secondFactorSql, groupMfa: groupRequiresMfaSql(schema.users.id),
  }).from(t).innerJoin(schema.users, eq(schema.users.id, t.userId))
    .leftJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
    .leftJoin(schema.organizations, eq(schema.organizations.id, schema.orgMembers.orgId))
    .where(and(eq(t.tokenHash, hash(token)), or(isNull(t.expiresAt), gt(t.expiresAt, new Date())))).limit(1);
  const r = rows[0];
  if (!r || r.status !== "active" || r.memberStatus === "suspended") throw new AppError("unauthenticated", "Invalid or expired API token");
  if (!tokenAllowedRoute(route.pattern, route.method)) throw new AppError("forbidden", "API tokens can't be used for this; sign in on the web instead");
  // JMAP reads are POSTs too: a read-only token may call the JMAP API, whose methods then refuse anything that
  // changes data or sends (access/jmap.ts, readOnly).
  if (route.method !== "GET" && r.access !== "write" && !(route.pattern === "jmap" && route.method === "POST")) throw new AppError("forbidden", "This API token is read-only");
  const security = parseSecurity((r.policies as { security?: unknown } | null)?.security);
  if (!security.integrations.apiTokens) throw new AppError("forbidden", "API tokens are turned off for your organization");
  if (!ipAllowed(security.ipRestriction, ip)) throw ipBlockedError(ip);
  const actions = requiredActions(security, { role: r.role, mfaEnabled: Boolean(r.mfaEnabled), groupMfa: Boolean(r.groupMfa),
    mustChangePassword: r.directoryManaged ? false : r.mustChangePassword, passwordChangedAt: r.directoryManaged ? new Date() : r.passwordChangedAt ?? r.userCreatedAt });
  if (actions.length) throw new AppError("action_required", "Your organization requires you to secure your account on the web before API tokens work again", { requiredActions: actions });
  // A sliding one-minute window per token, counted across app instances (platform/shared-rate-limit.ts).
  const now = Date.now();
  if (!(await takeShared("api-token", r.id, RATE_PER_MINUTE, 60_000, now))) throw new AppError("rate_limited", "Too many requests with this API token; slow down");
  if (!r.lastUsedAt || now - r.lastUsedAt.getTime() > 5 * 60_000) await db.update(t).set({ lastUsedAt: new Date(), lastUsedIp: ip }).where(eq(t.id, r.id));
  return { sessionId: `token:${r.id}`, userId: r.userId, email: r.email, displayName: r.displayName, orgId: r.orgId, security, requiredActions: [], apiToken: { id: r.id, access: r.access } };
}

/** Maintenance: tokens that expired more than 30 days ago are deleted. */
export async function purgeExpiredTokens() {
  await getDb().execute(sql`delete from api_tokens where expires_at < now() - interval '30 days'`);
}
