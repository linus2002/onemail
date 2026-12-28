/**
 * Organization administration console (server).
 * Every admin/* route is checked against the permission table in roles.ts
 * (built-in super_admin / admin, or a custom admin role);
 * every mutation is written to the audit log.
 */
import { journalSettings, mayChangeJournalAddress, setJournalSettings } from "../mail/journal";
import { aiAdminStatus, setAiSettings } from "../mail/ai";
import * as resources from "../apps/resources";
import { NextResponse } from "next/server";
import { and, desc, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { env } from "../env";
import { hashPassword, hashToken, randomToken } from "../security/crypto";
import { passwordSchema, createSession } from "../auth/service";
import { assertDomainUsable, createMailbox } from "../org/provisioning";
import { composeMime, sendSystemMessage } from "../mail/system-send";
import { primaryMailbox } from "../apps/calendar-service";
import { clientInfo, readFormLimited, setSessionCookie } from "../api/http";
import type { RouteRegistrar } from "../api/router";
import { registerAliasAndGroupRoutes } from "./groups";
import { registerDomainRoutingRoutes } from "./domain-routing";
import { auditSettings, exportAudit, setAuditSettings } from "./audit-log";
import { publicBranding, setAnnouncement, setLogo } from "./branding";
import { registerPolicyRoutes } from "./policies";
import { registerPhishingReportRoutes } from "../mail/phishing-reports";
import { registerSignatureRoutes } from "./signatures";
import { profileSchema, profileValues, type ProfilePatch } from "../mail/org-signatures";
import { registerSecurityRoutes } from "./security";
import { registerReportRoutes } from "./reports";
import { registerRetentionRoutes } from "./retention";
import { registerMigrationRoutes } from "./migration";
import { registerSharedRoutes } from "./shared";
import { registerEdiscoveryRoutes } from "./ediscovery";
import { registerMailLogRoutes } from "./mail-log";
import { assertPasswordAllowed, passwordRules, securityForOrg } from "../auth/security-policy";
import { adminResetLink, adoptInvitationEmail } from "../auth/recovery";
import { accessFor, assertAllowed, assertCustomRoleTarget, assertMayActOnAccount, registerRoleRoutes, roleBeyondActor, ROLE_BEYOND_ACTOR_ERROR, ruleFor, scopedUserIds, unlinkFromDirectory } from "./roles";
import { previewImport, runImport } from "./user-import";
import { exportUsers } from "./user-export";
import { cancelDkimRotation, claimUnverifiedDomain, dkimState, generateDkim, recordsFor, setMtaSts, verifyDomain } from "./domain-dns";
import { reportSummary } from "./mail-reports";
import * as backups from "./backups";
import { systemStatus } from "./status";
import { setWarmup, warmupCap } from "../mail/reputation";
import { addTrustedCa, listTrustedCas, removeTrustedCa } from "../mail/smime";
import { registerDirectoryRoutes } from "../directory/routes";
import { bimiLogoUrl } from "../mail/bimi";
import { registerSsoRoutes } from "../sso/routes";
import { dropDelegatedForwarding, dropDelegatedForwardingForUser } from "../auth/authz";
import { chatAccessChanged, removeFromOrgChats } from "../chat/service";

const uuid = z.string().uuid();
const INVITE_TTL_MS = 7 * 86400_000;
type Role = "super_admin" | "admin" | "user";

/** The caller's organization and admin access. Anyone with at least one admin permission gets a context; routes check the specific permission. */
export async function adminContext(userId: string) {
  const m = await getDb().query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.status, "active")) });
  if (!m) throw new AppError("forbidden", "Administrator privileges are required");
  const access = await accessFor(m);
  if (!access.permissions.size) throw new AppError("forbidden", "Administrator privileges are required");
  return { orgId: m.orgId, role: m.role as Role, userId, full: access.full, permissions: access.permissions, readOnly: access.readOnly, scope: access.scope, customRoleName: access.customRoleName };
}
export type AdminCtx = Awaited<ReturnType<typeof adminContext>>;

/**
 * Actions on another administrator's account (signing them out, forcing a password change, …) are for the super
 * administrator only; the super administrator's own account is off limits to everyone else; so is the account of
 * someone whose custom admin role reaches beyond the actor's own access (roles.ts assertMayActOnAccount).
 */
export async function assertMayActOnAdmin(ctx: AdminCtx, target: { userId: string; role: string; customRoleId?: string | null }, what: string) {
  await assertMayActOnAccount(ctx, target, what);
}

/**
 * Pending invitations that give admin access (an administrator, or a custom role) made by someone who just lost
 * admin access (demoted, suspended, deleted): revoked, so they don't hand out access their maker no longer has.
 */
async function revokeAdminInvitationsBy(tx: Pick<ReturnType<typeof getDb>, "execute">, orgId: string, inviterId: string) {
  await tx.execute(sql`delete from auth_tokens where kind = 'org_invite' and org_id = ${orgId} and used_at is null
    and meta->>'invitedBy' = ${inviterId} and (meta->>'role' = 'admin' or meta->>'customRoleId' is not null)`);
}

export async function memberOf(ctx: AdminCtx, userId: string) {
  const m = await getDb().query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, userId)) });
  if (!m) throw notFound("User");
  return m;
}

/** Address must be unused as a login, mailbox, alias, group, or pending invitation. */
export async function assertAddressFree(address: string) {
  const db = getDb();
  const taken = (await db.query.users.findFirst({ where: eq(schema.users.email, address) }))
    ?? (await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, address) }))
    ?? (await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, address) }))
    ?? (await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.address, address) }))
    ?? (await db.query.authTokens.findFirst({ where: and(eq(schema.authTokens.kind, "org_invite"), eq(schema.authTokens.email, address), isNull(schema.authTokens.usedAt), gt(schema.authTokens.expiresAt, new Date())) }));
  if (taken) throw new AppError("conflict", `${address} is already in use or has a pending invitation`);
  // name@alias-domain is name@target: an alias domain can't hold addresses of its own.
  const domain = await db.query.domains.findFirst({ where: eq(schema.domains.name, address.slice(address.lastIndexOf("@") + 1)) });
  if (domain?.aliasOfDomainId) {
    const target = await db.query.domains.findFirst({ where: eq(schema.domains.id, domain.aliasOfDomainId) });
    throw new AppError("invalid_input", `${domain.name} is an alias of ${target?.name ?? "another domain"}. Add the address on ${target?.name ?? "that domain"} instead.`);
  }
}

// ================================================================ invitations
export const inviteSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  localPart: z.string().trim().toLowerCase().regex(/^[a-z0-9._+-]{1,64}$/, "Use letters, numbers, dots, dashes or underscores"),
  domainId: uuid,
  role: z.enum(["admin", "user"]).default("user"),
  notifyEmail: z.string().trim().toLowerCase().email().optional().or(z.literal("").transform(() => undefined)),
});
/** quotaBytes / customRoleId come from bulk import and are applied when the invitation is accepted. */
type InviteMeta = { displayName: string; role: "admin" | "user"; domainId: string; invitedBy: string; notifyEmail?: string; quotaBytes?: number; customRoleId?: string };

function inviteUrl(token: string) {
  return `${env().APP_ORIGIN.replace(/\/$/, "")}/invite/${token}`;
}

/**
 * Resending (which hands out a fresh link) or revoking an invitation that gives a custom admin role: only someone
 * who could give that role today. Otherwise an administrator could resend the super admin's invitation for an
 * eDiscovery role, take the new link and accept it as someone they control. (Custom-role holders are kept off any
 * invitation with admin access in roles.ts assertCustomRoleTarget.)
 */
export async function assertMayManageInvitation(ctx: AdminCtx, meta: InviteMeta) {
  if (await roleBeyondActor(ctx, meta.customRoleId)) throw new AppError("forbidden", "Only the super admin can manage an invitation that gives eDiscovery access");
}

/**
 * At acceptance: the custom role an invitation carries still applies only if whoever made the invitation could give
 * it now (the role may have gained eDiscovery since, or the inviter may have lost admin access). Otherwise the
 * person joins without it, and an administrator can give them a role afterwards.
 */
async function grantableRole(tx: Pick<ReturnType<typeof getDb>, "query">, orgId: string, meta: InviteMeta) {
  if (!meta.customRoleId) return null;
  const role = await tx.query.adminRoles.findFirst({ where: and(eq(schema.adminRoles.id, meta.customRoleId), eq(schema.adminRoles.orgId, orgId)) });
  if (!role) return null;
  const inviter = meta.invitedBy ? await tx.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.userId, meta.invitedBy), eq(schema.orgMembers.status, "active")) }) : null;
  if (inviter?.role === "super_admin") return role;
  if (inviter?.role === "admin" && !role.permissions.includes("ediscovery")) return role;
  return null;
}

async function sendInviteEmail(ctx: AdminCtx, to: string, orgName: string, address: string, url: string) {
  const mb = await primaryMailbox(ctx.userId);
  if (!mb) return false;
  const raw = await composeMime({
    from: { name: mb.displayName, address: mb.address }, to, subject: `You're invited to join ${orgName} on Bishnoi`,
    text: [`${mb.displayName} invited you to join ${orgName}.`, "", `Your new email address: ${address}`, "", `Accept the invitation and set your password:`, url, "", "This link expires in 7 days and can be used once."].join("\n"),
    headers: { "Auto-Submitted": "auto-generated" },
  });
  await sendSystemMessage(mb.id, raw, mb.address, [to], { subject: `Invitation to ${orgName}`, snippet: `Invitation for ${address}` });
  return true;
}

export async function createInvitation(ctx: AdminCtx, input: z.infer<typeof inviteSchema>, extras: { quotaBytes?: number; customRoleId?: string; sendEmail?: boolean } = {}) {
  const db = getDb();
  const domain = await db.query.domains.findFirst({ where: and(eq(schema.domains.id, input.domainId), eq(schema.domains.orgId, ctx.orgId)) });
  if (!domain) throw notFound("Domain");
  await assertDomainUsable(db, domain.id);
  const address = `${input.localPart}@${domain.name}`.toLowerCase();
  await assertAddressFree(address);
  const token = randomToken(32);
  const meta: InviteMeta = { displayName: input.displayName, role: input.role, domainId: domain.id, invitedBy: ctx.userId, notifyEmail: input.notifyEmail,
    ...(extras.quotaBytes ? { quotaBytes: extras.quotaBytes } : {}), ...(extras.customRoleId && input.role === "user" ? { customRoleId: extras.customRoleId } : {}) };
  const [row] = await db.insert(schema.authTokens).values({ kind: "org_invite", tokenHash: hashToken(token), orgId: ctx.orgId, email: address, meta, expiresAt: new Date(Date.now() + INVITE_TTL_MS) }).returning();
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) });
  const emailed = input.notifyEmail && extras.sendEmail !== false ? await sendInviteEmail(ctx, input.notifyEmail, org!.name, address, inviteUrl(token)) : false;
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.invite", targetType: "invitation", targetId: row!.id, meta: { address, role: input.role, emailed } });
  return { id: row!.id, address, url: inviteUrl(token), emailed };
}

export async function lookupInvitation(token: string) {
  const db = getDb();
  const row = await db.query.authTokens.findFirst({ where: and(eq(schema.authTokens.tokenHash, hashToken(token)), eq(schema.authTokens.kind, "org_invite")) });
  if (!row || !row.orgId) throw notFound("Invitation");
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, row.orgId) });
  const meta = row.meta as InviteMeta;
  return { row, org: org!, meta, state: row.usedAt ? "used" as const : row.expiresAt < new Date() ? "expired" as const : "valid" as const };
}

export async function acceptInvitation(token: string, input: { password: string; displayName?: string }) {
  passwordSchema.parse(input.password);
  const { row, org, meta, state } = await lookupInvitation(token);
  if (state !== "valid") throw new AppError("invalid_input", state === "used" ? "This invitation has already been used" : "This invitation has expired. Ask your administrator for a new one.");
  await assertPasswordAllowed(await securityForOrg(org.id), input.password);
  const db = getDb();
  const passwordHash = await hashPassword(input.password);
  const result = await db.transaction(async (tx) => {
    // Atomic single-use claim: a concurrent accept loses here.
    const claimed = await tx.update(schema.authTokens).set({ usedAt: new Date() })
      .where(and(eq(schema.authTokens.id, row.id), isNull(schema.authTokens.usedAt), gt(schema.authTokens.expiresAt, new Date()))).returning();
    if (!claimed.length) throw new AppError("invalid_input", "This invitation is no longer valid");
    if (await tx.query.users.findFirst({ where: eq(schema.users.email, row.email) })) throw new AppError("conflict", "This address is already in use");
    const displayName = input.displayName?.trim() || meta.displayName;
    const [user] = await tx.insert(schema.users).values({ email: row.email, passwordHash, displayName, emailVerifiedAt: new Date() }).returning();
    // An admin role chosen at import time still applies only if it exists when the invitation is accepted, and
    // whoever invited could still give it (grantableRole).
    const customRole = await grantableRole(tx, org.id, meta);
    // An administrator invitation still makes an administrator only if whoever made it is still an active
    // administrator; otherwise the person joins as a regular user.
    const inviter = meta.role === "admin" && meta.invitedBy ? await tx.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, org.id), eq(schema.orgMembers.userId, meta.invitedBy), eq(schema.orgMembers.status, "active")) }) : null;
    const role = meta.role === "admin" && (inviter?.role === "admin" || inviter?.role === "super_admin") ? "admin" as const : "user" as const;
    await tx.insert(schema.orgMembers).values({ orgId: org.id, userId: user!.id, role, customRoleId: role === "user" ? customRole?.id ?? null : null });
    const mailbox = await createMailbox(tx, { orgId: org.id, domainId: meta.domainId, address: row.email, displayName, quotaBytes: meta.quotaBytes ?? org.defaultQuotaBytes, ownerUserId: user!.id });
    await audit({ orgId: org.id, actorUserId: user!.id, action: "user.invite_accept", targetType: "user", targetId: user!.id, meta: { address: row.email } }, tx);
    return { user: user!, mailbox };
  });
  // The invitation reached this address, so offer it as the recovery email (it still has to be confirmed).
  await adoptInvitationEmail(result.user.id, meta.notifyEmail);
  return result;
}

// ================================================================ users
export async function updateUser(ctx: AdminCtx, targetId: string, patch: { role?: "admin" | "user"; status?: "active" | "suspended"; displayName?: string; quotaBytes?: number } & ProfilePatch) {
  const db = getDb();
  const member = await memberOf(ctx, targetId);
  if (targetId === ctx.userId && (patch.role || patch.status)) throw new AppError("invalid_input", "You cannot change your own role or status");
  if (member.role === "super_admin" && ctx.role !== "super_admin") throw new AppError("forbidden", "Only the super administrator can change this account");
  if (member.role === "super_admin" && patch.role) throw new AppError("invalid_input", "The super administrator's role cannot be changed here");
  // A demoted or suspended administrator could then have their password or two-factor reset by any admin, so
  // only the super admin changes another administrator's role or status.
  if (member.role === "admin" && ctx.role !== "super_admin" && (patch.role || patch.status)) throw new AppError("forbidden", "Only the super administrator can change another administrator's role or status");
  // Someone whose admin role reaches beyond the actor's own access (eDiscovery): only the super admin.
  if (targetId !== ctx.userId && await roleBeyondActor(ctx, member.customRoleId)) throw new AppError("forbidden", ROLE_BEYOND_ACTOR_ERROR);
  await db.transaction(async (tx) => {
    // Losing admin access (demoted or suspended): their pending invitations that give admin access go too.
    if ((patch.role === "user" && member.role !== "user") || (patch.status === "suspended" && (member.role !== "user" || member.customRoleId))) await revokeAdminInvitationsBy(tx, ctx.orgId, targetId);
    if (patch.role) await tx.update(schema.orgMembers).set({ role: patch.role, ...(patch.role === "admin" ? { customRoleId: null } : {}) }).where(and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, targetId)));
    // An administrator signs in with a Bishnoi password, never the directory's (see checkDirectoryPassword).
    if (patch.role === "admin") await unlinkFromDirectory(targetId, tx);
    if (patch.status) {
      await tx.update(schema.orgMembers).set({ status: patch.status }).where(and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, targetId)));
      await tx.update(schema.users).set({ status: patch.status }).where(eq(schema.users.id, targetId));
      if (patch.status === "suspended") {
        await tx.update(schema.sessions).set({ revokedAt: new Date() }).where(and(eq(schema.sessions.userId, targetId), isNull(schema.sessions.revokedAt)));
        // No more mail leaving shared mailboxes on their behalf while suspended.
        await dropDelegatedForwardingForUser(tx, targetId);
        // Calendar subscription links end too (apps/calendar-feed.ts also refuses them while suspended).
        await tx.update(schema.calendars).set({ feedTokenHash: null, feedDetail: null }).where(eq(schema.calendars.userId, targetId));
      }
      // Their open events streams reload what chats they may follow (suspended: none of this organization's).
      await chatAccessChanged([targetId], tx);
    }
    if (patch.displayName) await tx.update(schema.users).set({ displayName: patch.displayName }).where(eq(schema.users.id, targetId));
    const profile = profileValues(patch);
    if (Object.keys(profile).length) await tx.update(schema.users).set(profile).where(eq(schema.users.id, targetId));
    if (patch.quotaBytes !== undefined) {
      const mb = await primaryMailbox(targetId);
      if (mb) await tx.update(schema.mailboxes).set({ quotaBytes: patch.quotaBytes }).where(eq(schema.mailboxes.id, mb.id));
    }
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.update", targetType: "user", targetId, meta: patch }, tx);
  });
}

/** Deletion keeps data for retention but disables sign-in and mail delivery to the mailbox. */
export async function deleteUser(ctx: AdminCtx, targetId: string) {
  const db = getDb();
  const member = await memberOf(ctx, targetId);
  if (targetId === ctx.userId) throw new AppError("invalid_input", "You cannot delete your own account");
  if (member.role === "super_admin") throw new AppError("invalid_input", "The super administrator cannot be deleted");
  if (member.role === "admin" && ctx.role !== "super_admin") throw new AppError("forbidden", "Only the super administrator can delete another administrator");
  if (await roleBeyondActor(ctx, member.customRoleId)) throw new AppError("forbidden", ROLE_BEYOND_ACTOR_ERROR);
  await db.transaction(async (tx) => {
    await revokeAdminInvitationsBy(tx, ctx.orgId, targetId);
    await tx.update(schema.users).set({ status: "deleted" }).where(eq(schema.users.id, targetId));
    await tx.update(schema.orgMembers).set({ status: "suspended" }).where(and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, targetId)));
    await tx.update(schema.sessions).set({ revokedAt: new Date() }).where(and(eq(schema.sessions.userId, targetId), isNull(schema.sessions.revokedAt)));
    await tx.update(schema.calendars).set({ feedTokenHash: null, feedDetail: null }).where(eq(schema.calendars.userId, targetId));
    const owned = await tx.select({ id: schema.mailboxAccess.mailboxId }).from(schema.mailboxAccess).where(and(eq(schema.mailboxAccess.userId, targetId), eq(schema.mailboxAccess.permission, "owner")));
    if (owned.length) await tx.update(schema.mailboxes).set({ disabledAt: new Date() }).where(inArray(schema.mailboxes.id, owned.map((o) => o.id)));
    await tx.delete(schema.streamMembers).where(eq(schema.streamMembers.userId, targetId));
    // Out of the organization's team chats (suspended people only drop out of view, so their place is kept); groups
    // and channels get a new owner where needed, and those left empty go as when the last member leaves.
    await removeFromOrgChats(tx, targetId, ctx.orgId);
    // Nothing keeps flowing to someone who left: shared-mailbox access, devices, webhooks, app passwords, tokens.
    const lost = await tx.delete(schema.mailboxAccess).where(and(eq(schema.mailboxAccess.userId, targetId), ne(schema.mailboxAccess.permission, "owner"))).returning({ id: schema.mailboxAccess.mailboxId });
    await dropDelegatedForwarding(tx, targetId, lost.map((l) => l.id));
    await tx.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, targetId));
    await tx.update(schema.webhooks).set({ disabledAt: new Date() }).where(and(eq(schema.webhooks.userId, targetId), isNull(schema.webhooks.disabledAt)));
    await tx.delete(schema.appPasswords).where(eq(schema.appPasswords.userId, targetId));
    await tx.delete(schema.apiTokens).where(eq(schema.apiTokens.userId, targetId));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.delete", targetType: "user", targetId }, tx);
  });
}

// ================================================================ domains
// DNS records, checks and DKIM keys: ./domain-dns.ts
export { verifyDomain, generateDkim } from "./domain-dns";
export type { TxtResolver, MxResolver } from "./domain-dns";

// ================================================================ routes
export function registerAdminRoutes(baseRoute: RouteRegistrar) {
  const db = () => getDb();
  // Every admin/* route passes the permission table first (fails closed: unknown routes need the super admin).
  const route: RouteRegistrar = (method, pattern, handler, opts) => baseRoute(method, pattern, !pattern.startsWith("admin/") ? handler : async (c) => {
    const ctx = await adminContext(c.user.userId);
    assertAllowed(ctx, ruleFor(method, pattern), method);
    await assertCustomRoleTarget(ctx, method, pattern, c.params, c.body);
    // Every change to someone's account (aliases, devices, admin role, …): never someone whose admin role reaches
    // beyond the actor's own access, unless the actor is the super admin.
    if (method !== "GET" && /^admin\/users\/:id(\/|$)/.test(pattern) && c.params.id && uuid.safeParse(c.params.id).success && c.params.id !== ctx.userId) {
      const target = await getDb().query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, c.params.id)) });
      if (target && await roleBeyondActor(ctx, target.customRoleId)) throw new AppError("forbidden", ROLE_BEYOND_ACTOR_ERROR);
    }
    return handler(c);
  }, opts);

  route("GET", "admin/overview", async ({ user }) => {
    const ctx = await adminContext(user.userId);
    const [org, members, storage, domains, pending, recent] = await Promise.all([
      db().query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) }),
      db().select({ status: schema.orgMembers.status, role: schema.orgMembers.role, n: sql<number>`count(*)::int` }).from(schema.orgMembers).where(eq(schema.orgMembers.orgId, ctx.orgId)).groupBy(schema.orgMembers.status, schema.orgMembers.role),
      db().select({ used: sql<number>`coalesce(sum(used_bytes),0)::float8`, quota: sql<number>`coalesce(sum(quota_bytes),0)::float8`, n: sql<number>`count(*)::int` }).from(schema.mailboxes).where(and(eq(schema.mailboxes.orgId, ctx.orgId), isNull(schema.mailboxes.disabledAt))),
      db().select().from(schema.domains).where(eq(schema.domains.orgId, ctx.orgId)),
      db().select({ n: sql<number>`count(*)::int` }).from(schema.authTokens).where(and(eq(schema.authTokens.orgId, ctx.orgId), eq(schema.authTokens.kind, "org_invite"), isNull(schema.authTokens.usedAt), gt(schema.authTokens.expiresAt, new Date()))),
      db().select({ log: schema.auditLogs, actor: schema.users.displayName }).from(schema.auditLogs).leftJoin(schema.users, eq(schema.users.id, schema.auditLogs.actorUserId))
        .where(eq(schema.auditLogs.orgId, ctx.orgId)).orderBy(desc(schema.auditLogs.createdAt)).limit(8),
    ]);
    const count = (f: (m: (typeof members)[number]) => boolean) => members.filter(f).reduce((s, m) => s + m.n, 0);
    return {
      org, role: ctx.role,
      users: { active: count((m) => m.status === "active"), suspended: count((m) => m.status === "suspended"), admins: count((m) => m.status === "active" && m.role !== "user"), invited: pending[0]?.n ?? 0 },
      storage: storage[0], domains: domains.map((d) => ({ id: d.id, name: d.name, verified: Boolean(d.verifiedAt), dkim: dkimState(d).status, isPrimary: d.isPrimary })),
      recent: ctx.permissions.has("audit") ? recent.map((r) => ({ ...r.log, actor: r.actor })) : [],
      access: { full: ctx.full, permissions: [...ctx.permissions], roleName: ctx.full ? null : ctx.customRoleName },
    };
  });

  // Compliance journaling (mail/journal.ts).
  // canChangeAddress: whether this administrator may choose the archive address (mayChangeJournalAddress).
  route("GET", "admin/retention/journal", async ({ user }) => { const ctx = await adminContext(user.userId); return { ...(await journalSettings(ctx.orgId)), canChangeAddress: mayChangeJournalAddress(ctx) }; });
  route("PUT", "admin/retention/journal", async ({ user, body }) => {
    const ctx = await adminContext(user.userId);
    // Audited inside, with the change and before the super admin is told (mail/journal.ts).
    const v = await setJournalSettings(ctx, body);
    return { ...v, canChangeAddress: mayChangeJournalAddress(ctx) };
  });
  // AI help (mail/ai.ts): the server's provider, and the organization's switch.
  route("GET", "admin/security/ai", async ({ user }) => aiAdminStatus((await adminContext(user.userId)).orgId));
  route("PUT", "admin/security/ai", async ({ user, body }) => {
    const ctx = await adminContext(user.userId);
    const v = await setAiSettings(ctx, body);
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ai.update", targetType: "org", targetId: ctx.orgId, meta: v });
    return aiAdminStatus(ctx.orgId);
  });
  // Rooms and equipment (apps/resources.ts).
  route("GET", "admin/resources", async ({ user }) => resources.listResources((await adminContext(user.userId)).orgId, true));
  route("POST", "admin/resources", async ({ user, body }) => resources.createResource(await adminContext(user.userId), body));
  route("PATCH", "admin/resources/:id", async ({ user, params, body }) => resources.updateResource(await adminContext(user.userId), z.string().uuid().parse(params.id), body));
  route("DELETE", "admin/resources/:id", async ({ user, params }) => { await resources.archiveResource(await adminContext(user.userId), z.string().uuid().parse(params.id)); return { ok: true }; });

  route("PATCH", "admin/org", async ({ user, body }) => {
    const ctx = await adminContext(user.userId);
    const v = z.object({ name: z.string().trim().min(2).max(100) }).parse(body);
    await db().update(schema.organizations).set({ name: v.name, updatedAt: new Date() }).where(eq(schema.organizations.id, ctx.orgId));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.org.update", meta: v });
    return { ok: true };
  });

  route("PUT", "admin/org/logo", async ({ user, req }) => {
    const ctx = await adminContext(user.userId);
    const file = (await readFormLimited(req, 5 * 1024 * 1024, "The logo can be at most 5 MB")).get("file");
    if (!(file instanceof File)) throw new AppError("invalid_input", "No file uploaded");
    return setLogo(ctx, Buffer.from(await file.arrayBuffer()));
  });
  route("DELETE", "admin/org/logo", async ({ user }) => setLogo(await adminContext(user.userId), null));
  route("PUT", "admin/org/announcement", async ({ user, body }) => setAnnouncement(await adminContext(user.userId), (body as { announcement?: unknown } | null)?.announcement ?? null));
  route("GET", "admin/org/branding", async ({ user }) => publicBranding((await adminContext(user.userId)).orgId));

  route("GET", "admin/users", async ({ user }) => {
    const ctx = await adminContext(user.userId);
    const rows = await db().execute<Record<string, unknown>>(sql`
      select u.id, u.email, u.display_name, u.job_title, u.department, u.mobile_phone, u.office_phone, u.status as user_status, u.totp_enabled_at is not null as mfa, u.created_at,
             u.recovery_email_verified_at is not null as recovery, u.directory_managed,
             (mb.forward_enabled and exists (select 1 from forwarding_addresses fa where fa.mailbox_id = mb.id and fa.verified_at is not null)) as forwarding,
             m.role, m.status, m.custom_role_id, (select name from admin_roles ar where ar.id = m.custom_role_id) as custom_role_name,
             mb.id as mailbox_id, mb.used_bytes, mb.quota_bytes,
             coalesce((select array_agg(al.address::text order by al.address) from mailbox_aliases al where al.mailbox_id = mb.id), '{}') as aliases,
             (select max(created_at) from login_events le where le.user_id = u.id and le.success and le.reason is distinct from 'password_reset') as last_login
      from org_members m join users u on u.id = m.user_id
      left join lateral (select b.* from mailbox_access a join mailboxes b on b.id = a.mailbox_id where a.user_id = u.id and a.permission = 'owner' order by b.created_at limit 1) mb on true
      where m.org_id = ${ctx.orgId}
      order by (u.status = 'deleted'), lower(u.display_name)`);
    // A scoped admin role sees only the people it covers.
    const inScope = await scopedUserIds(ctx);
    const visible = rows.rows.filter((r) => !inScope || inScope.has(r.id as string));
    // The list also feeds the people pickers of every admin area; a role without the Users permission gets only
    // what a picker needs, not phone numbers, two-factor, recovery or forwarding details.
    if (!ctx.permissions.has("users")) {
      return visible.map((r) => ({
        id: r.id, email: r.email, displayName: r.display_name, role: r.role, status: r.user_status === "deleted" ? "deleted" : r.status,
        mailboxId: r.mailbox_id, isSelf: r.id === ctx.userId, aliases: (r.aliases as string[] | null) ?? [],
      }));
    }
    return visible.map((r) => ({
      id: r.id, email: r.email, displayName: r.display_name, role: r.role, customRoleId: r.custom_role_id ?? null, customRoleName: r.custom_role_name ?? null, status: r.user_status === "deleted" ? "deleted" : r.status, mfa: r.mfa,
      createdAt: r.created_at, lastLogin: r.last_login, mailboxId: r.mailbox_id, usedBytes: Number(r.used_bytes ?? 0), quotaBytes: Number(r.quota_bytes ?? 0), isSelf: r.id === ctx.userId,
      aliases: (r.aliases as string[] | null) ?? [], recovery: Boolean(r.recovery), forwarding: Boolean(r.forwarding), directory: Boolean(r.directory_managed),
      jobTitle: r.job_title ?? null, department: r.department ?? null, mobilePhone: r.mobile_phone ?? null, officePhone: r.office_phone ?? null,
    }));
  });
  route("POST", "admin/users/:id/password-reset", async ({ user, params }) => adminResetLink(await adminContext(user.userId), uuid.parse(params.id)));
  route("PATCH", "admin/users/:id", async ({ user, params, body }) => {
    const ctx = await adminContext(user.userId);
    const patch = z.object({
      role: z.enum(["admin", "user"]).optional(), status: z.enum(["active", "suspended"]).optional(),
      displayName: z.string().trim().min(1).max(100).optional(), quotaBytes: z.number().int().min(100 * 1024 ** 2).max(10 * 1024 ** 4).optional(),
    }).merge(profileSchema).parse(body);
    await updateUser(ctx, uuid.parse(params.id), patch);
    return { ok: true };
  });
  route("POST", "admin/users/:id/sign-out", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    const id = uuid.parse(params.id);
    await assertMayActOnAdmin(ctx, await memberOf(ctx, id), "sign out");
    // "Signed out everywhere" includes mail apps and scripts: app passwords and API tokens stop working too.
    await db().transaction(async (tx) => {
      await tx.update(schema.sessions).set({ revokedAt: new Date() }).where(and(eq(schema.sessions.userId, id), isNull(schema.sessions.revokedAt)));
      await tx.delete(schema.appPasswords).where(eq(schema.appPasswords.userId, id));
      await tx.delete(schema.apiTokens).where(eq(schema.apiTokens.userId, id));
    });
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.sign_out", targetType: "user", targetId: id });
    return { ok: true };
  });
  // The person's phones and apps syncing with Exchange ActiveSync: list, remove, block or wipe (access/eas/server.ts).
  route("GET", "admin/users/:id/devices", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    const id = uuid.parse(params.id);
    await memberOf(ctx, id);
    return (await import("../access/eas/server")).listDevices(id);
  });
  route("POST", "admin/users/:id/devices/:device", async ({ user, params, body }) => {
    const ctx = await adminContext(user.userId);
    const id = uuid.parse(params.id);
    await assertMayActOnAdmin(ctx, await memberOf(ctx, id), "manage the devices of");
    const { action } = z.object({ action: z.enum(["remove", "block", "wipe"]) }).parse(body);
    await (await import("../access/eas/server")).deviceAction(id, z.string().min(1).max(64).parse(params.device), action, ctx.userId);
    return { ok: true };
  });
  route("POST", "admin/users/:id/reset-mfa", async ({ user, params }) => {
    const { adminResetMfa } = await import("../auth/mfa");
    await adminResetMfa(await adminContext(user.userId), uuid.parse(params.id));
    return { ok: true };
  });
  route("DELETE", "admin/users/:id", async ({ user, params }) => {
    await deleteUser(await adminContext(user.userId), uuid.parse(params.id));
    return { ok: true };
  });

  route("GET", "admin/invitations", async ({ user }) => {
    const ctx = await adminContext(user.userId);
    const rows = await db().select().from(schema.authTokens)
      .where(and(eq(schema.authTokens.orgId, ctx.orgId), eq(schema.authTokens.kind, "org_invite"), isNull(schema.authTokens.usedAt))).orderBy(desc(schema.authTokens.createdAt)).limit(200);
    // A scoped admin role sees invitations on its own domains only.
    const scopeDomains = ctx.scope ? new Set((await db().select({ name: schema.domains.name }).from(schema.domains).where(inArray(schema.domains.id, ctx.scope.domainIds.length ? ctx.scope.domainIds : ["00000000-0000-0000-0000-000000000000"]))).map((d) => d.name.toLowerCase())) : null;
    return rows.filter((r) => !scopeDomains || scopeDomains.has(r.email.split("@")[1]?.toLowerCase() ?? "")).map((r) => { const m = r.meta as InviteMeta; return { id: r.id, address: r.email, displayName: m.displayName, role: m.role, notifyEmail: m.notifyEmail ?? null, createdAt: r.createdAt, expiresAt: r.expiresAt, expired: r.expiresAt < new Date() }; });
  });
  route("POST", "admin/invitations", async ({ user, body }) => createInvitation(await adminContext(user.userId), inviteSchema.parse(body)));
  route("POST", "admin/invitations/:id/resend", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    const row = await db().query.authTokens.findFirst({ where: and(eq(schema.authTokens.id, uuid.parse(params.id)), eq(schema.authTokens.orgId, ctx.orgId), eq(schema.authTokens.kind, "org_invite"), isNull(schema.authTokens.usedAt)) });
    if (!row) throw notFound("Invitation");
    await assertMayManageInvitation(ctx, row.meta as InviteMeta);
    const token = randomToken(32); // rotate: the previous link stops working
    await db().update(schema.authTokens).set({ tokenHash: hashToken(token), expiresAt: new Date(Date.now() + INVITE_TTL_MS) }).where(eq(schema.authTokens.id, row.id));
    const meta = row.meta as InviteMeta;
    const org = await db().query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) });
    const emailed = meta.notifyEmail ? await sendInviteEmail(ctx, meta.notifyEmail, org!.name, row.email, inviteUrl(token)) : false;
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.invite_resend", targetType: "invitation", targetId: row.id });
    return { url: inviteUrl(token), emailed };
  });
  route("DELETE", "admin/invitations/:id", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    const where = and(eq(schema.authTokens.id, uuid.parse(params.id)), eq(schema.authTokens.orgId, ctx.orgId), eq(schema.authTokens.kind, "org_invite"));
    // Revoking only takes access away, so any administrator may (resending, which hands out a new link, is checked).
    const res = await db().delete(schema.authTokens).where(where).returning();
    if (!res.length) throw notFound("Invitation");
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.invite_revoke", targetType: "invitation", targetId: res[0]!.id, meta: { address: res[0]!.email } });
    return { ok: true };
  });

  // Public: invitation landing + acceptance (token is the credential).
  route("GET", "invite/:token", async ({ params }) => {
    const { org, meta, row, state } = await lookupInvitation(params.token!);
    // The organization's password rules, so the page can show them before the person picks one.
    const rules = passwordRules((await securityForOrg(org.id)).password);
    return { orgName: org.name, address: row.email, displayName: meta.displayName, state, expiresAt: row.expiresAt, passwordRules: rules };
  }, { public: true });
  route("POST", "invite/:token/accept", async ({ req, params, body }) => {
    const v = z.object({ password: z.string(), displayName: z.string().trim().max(100).optional() }).parse(body);
    const { user } = await acceptInvitation(params.token!, v);
    const { token } = await createSession(user.id, clientInfo(req), false);
    const res = NextResponse.json({ ok: true });
    setSessionCookie(res, token);
    return res;
  }, { public: true });

  route("GET", "admin/domains", async ({ user }) => {
    const ctx = await adminContext(user.userId);
    const rows = await db().select().from(schema.domains).where(eq(schema.domains.orgId, ctx.orgId)).orderBy(desc(schema.domains.isPrimary), schema.domains.name);
    const counts = await db().select({ domainId: schema.mailboxes.domainId, n: sql<number>`count(*)::int` }).from(schema.mailboxes).where(eq(schema.mailboxes.orgId, ctx.orgId)).groupBy(schema.mailboxes.domainId);
    const catchAllIds = rows.map((d) => d.catchAllMailboxId).filter((x): x is string => Boolean(x));
    const catchAll = catchAllIds.length ? await db().select({ id: schema.mailboxes.id, address: schema.mailboxes.address, disabledAt: schema.mailboxes.disabledAt }).from(schema.mailboxes).where(inArray(schema.mailboxes.id, catchAllIds)) : [];
    const catchAllOf = (id: string) => { const m = catchAll.find((x) => x.id === id); return { mailboxId: id, address: m?.address ?? "", disabled: Boolean(m?.disabledAt) }; };
    return rows.map((d) => ({
      id: d.id, name: d.name, isPrimary: d.isPrimary, verifiedAt: d.verifiedAt, dkim: dkimState(d),
      aliasOf: d.aliasOfDomainId ? { id: d.aliasOfDomainId, name: rows.find((t) => t.id === d.aliasOfDomainId)?.name ?? "" } : null,
      aliases: rows.filter((a) => a.aliasOfDomainId === d.id).map((a) => a.name),
      catchAll: d.catchAllMailboxId ? catchAllOf(d.catchAllMailboxId) : null,
      disclaimer: d.disclaimer ?? null,
      bimi: d.bimi ? { url: bimiLogoUrl(d.id), certUrl: d.bimi.certUrl, sha256: d.bimi.sha256, updatedAt: d.bimi.updatedAt } : null,
      mtaSts: d.mtaSts ? { mode: d.mtaSts.mode } : null,
      warmup: d.warmup ? { startedAt: d.warmup.startedAt, startPerDay: d.warmup.startPerDay, capToday: warmupCap(d.warmup) } : null,
      lastDnsCheck: d.lastDnsCheck, mailboxes: counts.find((c) => c.domainId === d.id)?.n ?? 0, records: recordsFor(d),
    }));
  });
  route("POST", "admin/domains", async ({ user, body }) => {
    const ctx = await adminContext(user.userId);
    const { name } = z.object({ name: z.string().trim().toLowerCase().regex(/^(?!-)[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63})+$/, "Enter a valid domain such as example.com") }).parse(body);
    const held = await db().query.domains.findFirst({ where: eq(schema.domains.name, name) });
    // Held by another organization that never verified it: proving ownership in DNS takes it over (domain-dns.ts).
    if (held && held.orgId !== ctx.orgId && !held.verifiedAt) return claimUnverifiedDomain(ctx, name);
    if (held) throw new AppError("conflict", "This domain is already registered");
    // The check above can race another request adding the same name: the unique index decides, as a conflict.
    const [d] = await db().insert(schema.domains).values({ orgId: ctx.orgId, name, verificationToken: `bishnoi-verify=${randomToken(16)}` }).returning().catch((e: unknown) => {
      const code = (e as { code?: string; cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code;
      if (code === "23505") throw new AppError("conflict", "This domain is already registered");
      throw e;
    });
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.add", targetType: "domain", targetId: d!.id, meta: { name } });
    return d;
  });
  route("POST", "admin/domains/:id/verify", async ({ user, params }) => verifyDomain(await adminContext(user.userId), uuid.parse(params.id)));
  route("POST", "admin/domains/:id/dkim", async ({ user, params }) => generateDkim(await adminContext(user.userId), uuid.parse(params.id)));
  route("DELETE", "admin/domains/:id/dkim/next", async ({ user, params }) => { await cancelDkimRotation(await adminContext(user.userId), uuid.parse(params.id)); return { ok: true }; });
  // S/MIME authorities the organization trusts (mail/smime.ts); part of security policies.
  route("GET", "admin/security/smime-cas", async ({ user }) => listTrustedCas((await adminContext(user.userId)).orgId));
  route("POST", "admin/security/smime-cas", async ({ user, body }) => addTrustedCa(await adminContext(user.userId), z.object({ pem: z.string().max(20_000) }).parse(body).pem));
  route("DELETE", "admin/security/smime-cas/:id", async ({ user, params }) => { await removeTrustedCa(await adminContext(user.userId), uuid.parse(params.id)); return { ok: true }; });
  route("GET", "admin/status", async ({ user }) => systemStatus(await adminContext(user.userId)));
  // ---------------- backups and restore (./backups.ts)
  route("GET", "admin/backups", async ({ user }) => backups.backupOverview(await adminContext(user.userId)));
  route("GET", "admin/backups/:mailboxId/snapshots", async ({ user, params }) => backups.listSnapshots(await adminContext(user.userId), uuid.parse(params.mailboxId)));
  route("POST", "admin/backups/:mailboxId/now", async ({ user, params }) => backups.backupNow(await adminContext(user.userId), uuid.parse(params.mailboxId)));
  route("POST", "admin/backups/restore", async ({ user, body }) => {
    const v = z.object({ snapshotId: uuid, parts: z.object({ mail: z.boolean(), contacts: z.boolean(), calendar: z.boolean() }) }).parse(body);
    return backups.startRestore(await adminContext(user.userId), v.snapshotId, v.parts);
  });
  route("POST", "admin/backups/deleted-users/:id/restore", async ({ user, params }) => backups.restoreDeletedUser(await adminContext(user.userId), uuid.parse(params.id)));
  route("PUT", "admin/domains/:id/warmup", async ({ user, params, body }) => {
    const v = z.object({ on: z.boolean(), startPerDay: z.number().int().min(10).max(1000).default(50) }).parse(body);
    return setWarmup(await adminContext(user.userId), uuid.parse(params.id), v.on, v.startPerDay);
  });
  route("PUT", "admin/domains/:id/mta-sts", async ({ user, params, body }) => setMtaSts(await adminContext(user.userId), uuid.parse(params.id), z.object({ mode: z.enum(["off", "testing", "enforce"]) }).parse(body).mode));
  /** DMARC aggregate and TLS reports received for the domain (admin/mail-reports.ts). */
  route("GET", "admin/domains/:id/reports", async ({ user, params, query }) => {
    const ctx = await adminContext(user.userId);
    return reportSummary(ctx.orgId, uuid.parse(params.id), z.coerce.number().int().min(1).max(400).default(30).parse(query.get("days") ?? undefined));
  });
  route("POST", "admin/domains/:id/primary", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    const id = uuid.parse(params.id);
    const d = await db().query.domains.findFirst({ where: and(eq(schema.domains.id, id), eq(schema.domains.orgId, ctx.orgId)) });
    if (!d) throw notFound("Domain");
    if (!d.verifiedAt) throw new AppError("invalid_input", "Verify the domain before making it primary");
    if (d.aliasOfDomainId) throw new AppError("invalid_input", "An alias domain can't be primary. Remove the alias first.");
    await db().transaction(async (tx) => {
      await tx.update(schema.domains).set({ isPrimary: false }).where(eq(schema.domains.orgId, ctx.orgId));
      await tx.update(schema.domains).set({ isPrimary: true }).where(eq(schema.domains.id, id));
    });
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.primary", targetType: "domain", targetId: id });
    return { ok: true };
  });
  route("DELETE", "admin/domains/:id", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    const d = await db().query.domains.findFirst({ where: and(eq(schema.domains.id, uuid.parse(params.id)), eq(schema.domains.orgId, ctx.orgId)) });
    if (!d) throw notFound("Domain");
    if (d.isPrimary) throw new AppError("invalid_input", "The primary domain cannot be removed");
    const aliased = await db().select({ name: schema.domains.name }).from(schema.domains).where(eq(schema.domains.aliasOfDomainId, d.id));
    if (aliased.length) throw new AppError("invalid_input", `Remove the domain aliases that point here first: ${aliased.map((a) => a.name).join(", ")}`);
    if (await db().query.mailboxes.findFirst({ where: eq(schema.mailboxes.domainId, d.id) })) throw new AppError("invalid_input", "Remove or move the mailboxes on this domain first");
    if (await db().query.mailGroups.findFirst({ where: eq(schema.mailGroups.domainId, d.id) })) throw new AppError("invalid_input", "Delete the groups on this domain first");
    if ((await db().execute(sql`select 1 from mailbox_aliases a join mailboxes b on b.id = a.mailbox_id where b.org_id = ${ctx.orgId} and a.address like ${"%@" + d.name}`)).rows.length) throw new AppError("invalid_input", "Remove the aliases on this domain first");
    await db().delete(schema.domains).where(eq(schema.domains.id, d.id));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.remove", targetType: "domain", targetId: d.id, meta: { name: d.name } });
    return { ok: true };
  });

  registerAliasAndGroupRoutes(route);
  registerDomainRoutingRoutes(route);
  registerRoleRoutes(route, adminContext);
  registerDirectoryRoutes(route);
  registerSsoRoutes(route);
  route("GET", "admin/users/export", async ({ user, query }) => {
    const ctx = await adminContext(user.userId);
    const { csv } = await exportUsers(ctx, { invitations: query.get("invitations") === "1" });
    const day = new Date().toISOString().slice(0, 10);
    return new NextResponse(csv, { headers: {
      "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="users-${day}.csv"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    } });
  }, { raw: true });
  route("POST", "admin/users/import/preview", async ({ user, body }) => previewImport(await adminContext(user.userId), body));
  route("POST", "admin/users/import", async ({ user, body }) => runImport(await adminContext(user.userId), body));
  registerPolicyRoutes(route);
  // Reported phishing (mail/phishing-reports.ts): the reader's report, and Spam control → Reported.
  registerPhishingReportRoutes(route, adminContext);
  registerSignatureRoutes(route);
  registerSecurityRoutes(route);
  registerReportRoutes(route);
  registerRetentionRoutes(route);
  registerMigrationRoutes(route);
  registerSharedRoutes(route);
  registerEdiscoveryRoutes(route);
  registerMailLogRoutes(route);

  route("GET", "admin/audit/export", async ({ user, query }) => {
    const ctx = await adminContext(user.userId);
    const d = (k: string) => { const v = query.get(k); return v && !Number.isNaN(Date.parse(v)) ? new Date(v) : null; };
    const { csv } = await exportAudit(ctx, { action: query.get("action"), from: d("from"), to: d("to") });
    return new NextResponse(csv, { headers: {
      "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`,
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    } });
  }, { raw: true });
  route("GET", "admin/audit/settings", async ({ user }) => { const ctx = await adminContext(user.userId); return { ...(await auditSettings(ctx.orgId)), canChange: ctx.role === "super_admin" }; });
  route("PUT", "admin/audit/settings", async ({ user, body }) => setAuditSettings(await adminContext(user.userId), body));
  route("GET", "admin/audit", async ({ user, query }) => {
    const ctx = await adminContext(user.userId);
    const before = z.string().datetime({ offset: true }).optional().parse(query.get("before") ?? undefined);
    const action = query.get("action")?.slice(0, 100);
    const rows = await db().select({ log: schema.auditLogs, actor: schema.users.displayName, actorEmail: schema.users.email }).from(schema.auditLogs)
      .leftJoin(schema.users, eq(schema.users.id, schema.auditLogs.actorUserId))
      .where(and(eq(schema.auditLogs.orgId, ctx.orgId), before ? lt(schema.auditLogs.createdAt, new Date(before)) : undefined, action ? sql`${schema.auditLogs.action} like ${`${action.replace(/[%_\\]/g, "")}%`}` : undefined))
      .orderBy(desc(schema.auditLogs.createdAt)).limit(100);
    return rows.map((r) => ({ ...r.log, actor: r.actor, actorEmail: r.actorEmail }));
  });
}
