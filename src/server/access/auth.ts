/**
 * Sign-in for mail apps (IMAP, POP, SMTP submission).
 *
 * - App passwords always work (they are the only option when two-factor is
 *   on, because a mail app can't ask for a code). The account password works
 *   only for accounts without two-factor.
 * - The same protections as the web apply: failed-attempt throttling (its own
 *   counters, separate from web sign-in: auth/throttle.ts), suspended accounts, the organization's allowed IPs,
 *   and "must change password" (finish that on the web first).
 * - The person's own switch (Settings → Mail apps) and the organization's
 *   mail policy decide whether IMAP / POP is allowed. SMTP sending is allowed
 *   when IMAP or POP is.
 */
import { randomInt } from "node:crypto";
import { hasSecondFactor } from "../auth/mfa";
import { and, count, desc, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { sha256Hex, verifyPassword } from "../security/crypto";
import { ipAllowed, membershipOf, parseSecurity, requiredActions, securityForOrg } from "../auth/security-policy";
import { groupRequiresMfa, groupRequiresMfaSql } from "../mail/group-policy";
import { policyForMailbox } from "../mail/policy";
import { checkDirectoryPassword } from "../directory/sync";
import { passwordSignInBlocked } from "../sso/saml";
import { beginSignInAttempt, TOO_MANY_SIGNIN_ATTEMPTS } from "../auth/throttle";

/** dav: CalDAV / CardDAV (src/server/dav). Not mail, so the IMAP / POP switches don't apply to it. jmap: access/jmap.ts and eas: Exchange ActiveSync (access/eas), both allowed with IMAP. */
export type Protocol = "imap" | "pop" | "smtp" | "dav" | "jmap" | "eas";
/** appPasswordId: the app password that signed in, null for the account password (lets a session re-check it without keeping the password). */
export type ClientUser = { userId: string; email: string; displayName: string; mailboxId: string; orgId: string; appPasswordId?: string | null };

const MAX_APP_PASSWORDS = 20;
const LETTERS = "abcdefghijklmnopqrstuvwxyz";
const normalizeAppPassword = (p: string) => p.replace(/[\s-]/g, "").toLowerCase();
const hashAppPassword = (p: string) => sha256Hex(`app:${normalizeAppPassword(p)}`);

/** Thrown for every sign-in failure; the message is safe to show in a mail app. */
export class ClientAuthError extends Error {}

export const MFA_REQUIRED_MESSAGE = "Your organization requires two-factor authentication. Sign in on the web to turn it on, then create an app password in Settings → Mail apps and use it here.";
export const PASSWORD_EXPIRED_MESSAGE = "Your password has expired. Sign in on the web and choose a new password first.";

const recordedRecently = new Map<string, number>();

export async function authenticateClient(login: string, password: string, protocol: Protocol, ip: string | null): Promise<ClientUser> {
  const db = getDb();
  const email = login.trim().toLowerCase();
  // Recorded before the password is checked so parallel guesses count against each other; mail apps
  // have their own counters, separate from web sign-in (auth/throttle.ts).
  const attempt = await beginSignInAttempt({ email, ip, channel: "mail", userAgent: `mail app (${protocol.toUpperCase()})` });
  if (!attempt.allowed) throw new ClientAuthError(TOO_MANY_SIGNIN_ATTEMPTS);
  const record = (userId: string | null, success: boolean, reason: string, keep = true) => attempt.finish({ userId, success, reason: `${protocol}:${reason}`, keep });

  const user = await db.query.users.findFirst({ where: eq(schema.users.email, email) });
  // Check an app password first (fast, high entropy), else the account password (always hashed, so timing doesn't reveal accounts).
  const app = user ? await db.query.appPasswords.findFirst({ where: and(eq(schema.appPasswords.userId, user.id), eq(schema.appPasswords.passwordHash, hashAppPassword(password))) }) : undefined;
  let accountOk = false;
  if (!app && user?.directoryManaged) {
    try { accountOk = await checkDirectoryPassword(user, password); } catch (e) { await record(user.id, false, "directory_unavailable"); throw new ClientAuthError((e as Error).message); }
  } else if (!app) accountOk = await verifyPassword(password, user?.passwordHash ?? "scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA");
  if (!user || (!app && !accountOk)) { await record(user?.id ?? null, false, "bad_credentials"); throw new ClientAuthError("Incorrect email address or password"); }
  if (!app && (await hasSecondFactor(user))) { await record(user.id, false, "app_password_required"); throw new ClientAuthError("Two-factor authentication is on for this account. Create an app password in Settings → Mail apps and use it here."); }
  if (user.status !== "active") { await record(user.id, false, `status_${user.status}`); throw new ClientAuthError("This account is suspended. Contact your administrator."); }
  if (!app && user.mustChangePassword) { await record(user.id, false, "password_change_required"); throw new ClientAuthError("Sign in on the web and choose a new password first."); }
  const member = await membershipOf(user.id);
  if (!member) { await record(user.id, false, "no_membership"); throw new ClientAuthError("Incorrect email address or password"); }
  if (!app && await passwordSignInBlocked(member.orgId, member.role)) { await record(user.id, false, "sso_required"); throw new ClientAuthError("Your organization uses single sign-on. Create an app password in Settings → Mail apps and use it here."); }
  const security = await securityForOrg(member.orgId);
  if (!ipAllowed(security.ipRestriction, ip)) { await record(user.id, false, "ip_blocked"); throw new ClientAuthError("Your organization doesn't allow sign-in from this network."); }
  // The organization's account rules (required two-factor, password expiry) bind the account password here
  // too, as they do API tokens. App passwords stay allowed: they are the sanctioned way in for mail apps.
  if (!app) {
    const actions = requiredActions(security, { role: member.role, mfaEnabled: false, groupMfa: await groupRequiresMfa(user.id),
      mustChangePassword: user.directoryManaged ? false : user.mustChangePassword, passwordChangedAt: user.directoryManaged ? new Date() : user.passwordChangedAt ?? user.createdAt });
    if (actions.includes("password_change")) { await record(user.id, false, "password_expired"); throw new ClientAuthError(PASSWORD_EXPIRED_MESSAGE); }
    if (actions.includes("mfa_setup")) { await record(user.id, false, "mfa_required"); throw new ClientAuthError(MFA_REQUIRED_MESSAGE); }
  }
  if (protocol === "dav" && !security.integrations.dav) { await record(user.id, false, "disabled"); throw new ClientAuthError("Calendar and contacts sync is turned off for your organization."); }

  const mb = (await db.select({ id: schema.mailboxes.id }).from(schema.mailboxAccess).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, user.id), eq(schema.mailboxAccess.permission, "owner"), sql`${schema.mailboxes.disabledAt} is null`)).limit(1))[0];
  if (!mb) { await record(user.id, false, "no_mailbox"); throw new ClientAuthError("This account has no mailbox"); }
  const { rules } = await policyForMailbox(mb.id);
  const allowed = protocol === "dav" ? true
    : protocol === "imap" || protocol === "jmap" || protocol === "eas" ? user.imapEnabled && rules.imapAccess
      : protocol === "pop" ? user.popEnabled && rules.popAccess
        : (user.imapEnabled && rules.imapAccess) || (user.popEnabled && rules.popAccess);
  if (!allowed) {
    await record(user.id, false, "disabled");
    const orgOff = protocol === "imap" || protocol === "jmap" || protocol === "eas" ? !rules.imapAccess : protocol === "pop" ? !rules.popAccess : !rules.imapAccess && !rules.popAccess;
    throw new ClientAuthError(orgOff ? `Your organization doesn't allow ${protocol.toUpperCase()} access.` : `${protocol === "smtp" ? "Mail app" : protocol.toUpperCase()} access is turned off. Turn it on in Settings → Mail apps.`);
  }

  if (app) await db.update(schema.appPasswords).set({ lastUsedAt: new Date(), lastUsedIp: ip }).where(eq(schema.appPasswords.id, app.id));
  // Mail apps reconnect constantly: log a successful sign-in at most once an hour per protocol.
  const key = `${user.id}:${protocol}`;
  const log = (recordedRecently.get(key) ?? 0) < Date.now() - 3600_000;
  if (log) recordedRecently.set(key, Date.now());
  await record(user.id, true, app ? "app_password" : "password", log);
  return { userId: user.id, email: user.email, displayName: user.displayName, mailboxId: mb.id, orgId: member.orgId, appPasswordId: app?.id ?? null };
}

/**
 * A fingerprint of what decides whether a cached mail-app sign-in still holds: the account's status, password
 * change, forced password change, mail-app access, membership status, and whether the app password that signed in
 * still exists. Profile edits don't change it, so they don't sign mail apps out. One cheap query, so JMAP and
 * ActiveSync can cache a sign-in (no password hashing per request) and still notice at once a revoked app
 * password, a new password or a suspension. null: the account is gone.
 *
 * `cred` is the password itself (callers that have it on every request) or `{ appPasswordId }` from
 * authenticateClient, so a long session (IMAP) need not keep the plaintext password in memory.
 */
export async function clientCredentialStamp(userId: string, cred: string | { appPasswordId: string | null | undefined }): Promise<string | null> {
  const app = typeof cred === "string"
    ? sql`exists(select 1 from app_passwords a where a.user_id = u.id and a.password_hash = ${hashAppPassword(cred)})`
    : cred.appPasswordId ? sql`exists(select 1 from app_passwords a where a.user_id = u.id and a.id = ${cred.appPasswordId})` : sql`false`;
  const { rows } = await getDb().execute(sql`select u.status, u.password_changed_at, u.created_at, u.must_change_password, u.imap_enabled, u.directory_managed,
      (select string_agg(m.status::text, ',') from org_members m where m.user_id = u.id) as member,
      pm.role, pm.policies,
      (u.totp_enabled_at is not null or exists (select 1 from webauthn_credentials w where w.user_id = u.id)) as mfa,
      ${groupRequiresMfaSql(sql`u.id`)} as group_mfa,
      ${app} as app
    from users u
    -- The same membership as membershipOf (oldest first), so role and policies always come from one organization.
    left join lateral (select m.role::text as role, o.policies from org_members m join organizations o on o.id = m.org_id
      where m.user_id = u.id order by m.created_at, m.org_id limit 1) pm on true
    where u.id = ${userId}`);
  const r = rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  // Signed in with the account password: what the organization requires of the account (two-factor, password
  // expiry) and whether two-factor got turned on both end the sign-in, so open sessions and caches notice too.
  let account: unknown = null;
  if (!r.app) {
    const security = parseSecurity((r.policies as { security?: unknown } | null)?.security);
    const changed = r.password_changed_at ?? r.created_at;
    account = [Boolean(r.mfa), requiredActions(security, { role: (r.role as string | null) ?? null, mfaEnabled: false, groupMfa: Boolean(r.group_mfa),
      mustChangePassword: false, passwordChangedAt: r.directory_managed ? new Date() : new Date(changed as string | Date) })];
  }
  return JSON.stringify([r.status, String(r.password_changed_at), r.must_change_password, r.imap_enabled, r.member, r.app, account]);
}

const requestWindows = new Map<string, { start: number; n: number }>();
export const CLIENT_REQUESTS_PER_MINUTE = Number(process.env.API_TOKEN_RATE_PER_MINUTE || 600);
/** A per-minute request budget for a signed-in mail app (JMAP, ActiveSync), checked on every request. */
export function clientRequestAllowed(key: string, perMinute = CLIENT_REQUESTS_PER_MINUTE): boolean {
  const now = Date.now();
  let w = requestWindows.get(key);
  if (!w || now - w.start >= 60_000) {
    w = { start: now, n: 0 };
    requestWindows.set(key, w);
    if (requestWindows.size > 20_000) for (const [k, v] of requestWindows) if (now - v.start >= 60_000) requestWindows.delete(k);
  }
  w.n++;
  return w.n <= perMinute;
}

// ================================================================ settings + app passwords
export async function clientSettings(userId: string) {
  const db = getDb();
  const u = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  if (!u) throw new AppError("not_found", "User not found");
  const mb = (await db.select({ id: schema.mailboxes.id }).from(schema.mailboxAccess).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner"))).limit(1))[0];
  const { rules } = mb ? await policyForMailbox(mb.id) : { rules: { imapAccess: false, popAccess: false } };
  const passwords = await db.select({ id: schema.appPasswords.id, name: schema.appPasswords.name, createdAt: schema.appPasswords.createdAt, lastUsedAt: schema.appPasswords.lastUsedAt, lastUsedIp: schema.appPasswords.lastUsedIp })
    .from(schema.appPasswords).where(eq(schema.appPasswords.userId, userId)).orderBy(desc(schema.appPasswords.createdAt));
  const { clientServers } = await import("./autoconfig");
  const cs = clientServers();
  const { davUrl } = await import("../dav/server");
  return {
    imapEnabled: u.imapEnabled, popEnabled: u.popEnabled, popDeleteAction: u.popDeleteAction,
    orgAllows: { imap: rules.imapAccess, pop: rules.popAccess }, twoFactor: await hasSecondFactor(u), username: u.email,
    servers: {
      imap: cs.imap, pop: cs.pop, smtp: cs.smtp, sieve: cs.sieve,
      /** CalDAV / CardDAV: one address for both (apps find calendars and contacts under it). */
      dav: { url: davUrl(), allowed: (await securityForOrg((await membershipOf(userId))?.orgId)).integrations.dav },
      /** JMAP (access/jmap.ts): the session address; allowed with IMAP. */
      jmap: { url: `${(process.env.APP_ORIGIN || "http://localhost:3000").replace(/\/+$/, "")}/.well-known/jmap` },
      /** Exchange ActiveSync (access/eas): the "Exchange" account type of phones; allowed with IMAP. */
      eas: { url: cs.eas },
    },
    appPasswords: passwords,
  };
}

export async function updateClientSettings(userId: string, v: { imapEnabled?: boolean; popEnabled?: boolean; popDeleteAction?: "keep" | "read" | "trash" }) {
  await getDb().update(schema.users).set({ ...v, updatedAt: new Date() }).where(eq(schema.users.id, userId));
  await audit({ orgId: (await membershipOf(userId))?.orgId, actorUserId: userId, action: "user.mail_apps_update", targetType: "user", targetId: userId, meta: v });
}

/** Returns the password once, as 4 groups of 4 letters (spaces and dashes are ignored when typed). */
export async function createAppPassword(userId: string, name: string, from?: { sessionId: string; password?: string }) {
  const db = getDb();
  const clean = name.trim().slice(0, 60);
  if (!clean) throw new AppError("invalid_input", "Give the app password a name, such as \"iPhone Mail\"");
  // Mail-app access that skips two-factor and outlives the session: needs the password or a fresh sign-in.
  if (from) {
    const user = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
    if (!user) throw new AppError("not_found", "User not found");
    const { assertReauthenticated } = await import("../auth/service");
    await assertReauthenticated(user, from);
  }
  const [{ n }] = await db.select({ n: count() }).from(schema.appPasswords).where(eq(schema.appPasswords.userId, userId)) as [{ n: number }];
  if (n >= MAX_APP_PASSWORDS) throw new AppError("invalid_input", `You can have at most ${MAX_APP_PASSWORDS} app passwords. Revoke one you no longer use.`);
  const raw = Array.from({ length: 16 }, () => LETTERS[randomInt(LETTERS.length)]).join("");
  const [row] = await db.insert(schema.appPasswords).values({ userId, name: clean, passwordHash: hashAppPassword(raw) }).returning({ id: schema.appPasswords.id });
  await audit({ orgId: (await membershipOf(userId))?.orgId, actorUserId: userId, action: "user.app_password_create", targetType: "user", targetId: userId, meta: { name: clean } });
  return { id: row!.id, name: clean, password: raw.match(/.{4}/g)!.join(" ") };
}

export async function revokeAppPassword(userId: string, id: string) {
  const [row] = await getDb().delete(schema.appPasswords).where(and(eq(schema.appPasswords.id, id), eq(schema.appPasswords.userId, userId))).returning();
  if (!row) throw new AppError("not_found", "App password not found");
  await audit({ orgId: (await membershipOf(userId))?.orgId, actorUserId: userId, action: "user.app_password_revoke", targetType: "user", targetId: userId, meta: { name: row.name } });
}
