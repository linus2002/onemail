/**
 * Admin console: security policies (password rules, two-factor enforcement,
 * session limits, allowed IP addresses), organization sign-in activity, and
 * "require password change" for a user. Org admins only; audit-logged.
 */
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { secondFactorSql } from "../auth/mfa";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { clientInfo } from "../api/http";
import { ipAllowed, mfaRequired, passwordExpired, securityForOrg, securitySchema, type SecuritySettings } from "../auth/security-policy";
import { adminContext, assertMayActOnAdmin, memberOf, type AdminCtx } from "./admin";
import type { RouteRegistrar } from "../api/router";

export async function securityOverview(ctx: AdminCtx, currentIp: string | null) {
  const settings = await securityForOrg(ctx.orgId);
  const people = await getDb().select({
    userId: schema.users.id, displayName: schema.users.displayName, email: schema.users.email, role: schema.orgMembers.role,
    mfa: secondFactorSql, passwordChangedAt: sql<Date>`coalesce(${schema.users.passwordChangedAt}, ${schema.users.createdAt})`,
    mustChangePassword: schema.users.mustChangePassword,
  }).from(schema.orgMembers).innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
    .where(and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.users.status, "active"))).orderBy(schema.users.displayName);
  return {
    settings, currentIp, canChangeIp: ctx.role === "super_admin",
    people: people.map((p) => ({
      ...p, passwordChangedAt: new Date(p.passwordChangedAt),
      mfaRequired: mfaRequired(settings, p.role),
      passwordExpired: passwordExpired(settings.password, new Date(p.passwordChangedAt)),
    })),
  };
}

export async function updateSecurity(ctx: AdminCtx, raw: unknown, currentIp: string | null): Promise<SecuritySettings> {
  const next = securitySchema.parse(raw);
  next.ipRestriction.allowed = [...new Set(next.ipRestriction.allowed.map((s) => s.trim().toLowerCase()))];
  // The allowed-IP list applies to everyone, the super admin included: only the super admin changes it, so no other
  // administrator can lock them out (the check below only covers the address of whoever saves).
  const current = (await securityForOrg(ctx.orgId)).ipRestriction;
  const ipChanged = current.enabled !== next.ipRestriction.enabled
    || (next.ipRestriction.enabled && [...current.allowed].sort().join("\n") !== [...next.ipRestriction.allowed].sort().join("\n"));
  if (ipChanged && ctx.role !== "super_admin") throw new AppError("forbidden", "Only the super admin can change the allowed IP addresses");
  if (next.ipRestriction.enabled) {
    if (!next.ipRestriction.allowed.length) throw new AppError("invalid_input", "Add at least one allowed IP address or range before turning on the restriction");
    // Lock-out guard: the admin saving the policy must still be able to reach the app.
    if (!currentIp) throw new AppError("invalid_input", "Your current IP address could not be determined, so the restriction cannot be turned on safely from this connection");
    if (!ipAllowed(next.ipRestriction, currentIp)) throw new AppError("invalid_input", `Your current IP address (${currentIp}) is not in the allowed list. Add it first, or you would lose access.`);
  }
  const db = getDb();
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) });
  if (!org) throw notFound("Organization");
  await db.update(schema.organizations).set({ policies: { ...org.policies, security: next }, updatedAt: new Date() }).where(eq(schema.organizations.id, ctx.orgId));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.security.update", targetType: "org", targetId: ctx.orgId, meta: next });
  return next;
}

export async function orgSignIns(ctx: AdminCtx, opts: { failedOnly?: boolean; limit?: number } = {}) {
  const le = schema.loginEvents;
  const members = getDb().select({ id: schema.orgMembers.userId }).from(schema.orgMembers).where(eq(schema.orgMembers.orgId, ctx.orgId));
  return getDb().select({
    id: le.id, email: le.email, success: le.success, reason: le.reason, ip: le.ip, userAgent: le.userAgent, createdAt: le.createdAt, displayName: schema.users.displayName,
  }).from(le).innerJoin(schema.users, eq(schema.users.id, le.userId))
    .where(and(inArray(le.userId, members), opts.failedOnly ? eq(le.success, false) : undefined))
    .orderBy(desc(le.createdAt)).limit(Math.min(opts.limit ?? 200, 500));
}

export async function requirePasswordChange(ctx: AdminCtx, userId: string) {
  assertMayActOnAdmin(ctx, { userId, role: (await memberOf(ctx, userId)).role }, "require a new password from");
  await getDb().update(schema.users).set({ mustChangePassword: true }).where(eq(schema.users.id, userId));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.require_password_change", targetType: "user", targetId: userId });
}

export function registerSecurityRoutes(route: RouteRegistrar) {
  route("GET", "admin/security", async ({ user, req }) => securityOverview(await adminContext(user.userId), clientInfo(req).ip));
  route("PUT", "admin/security", async ({ user, req, body }) => updateSecurity(await adminContext(user.userId), body, clientInfo(req).ip));
  route("GET", "admin/security/sign-ins", async ({ user, query }) => orgSignIns(await adminContext(user.userId), { failedOnly: query.get("failed") === "1" }));
  /** Viruses found in the organization's mail and files, newest first. */
  route("GET", "admin/security/virus-detections", async ({ user }) => {
    const ctx = await adminContext(user.userId);
    const V = schema.virusDetections;
    return getDb().select({ id: V.id, source: V.source, signature: V.signature, filename: V.filename, sender: V.sender, subject: V.subject, createdAt: V.createdAt, mailbox: schema.mailboxes.address })
      .from(V).leftJoin(schema.mailboxes, eq(schema.mailboxes.id, V.mailboxId)).where(eq(V.orgId, ctx.orgId)).orderBy(desc(V.createdAt)).limit(200);
  });
  route("POST", "admin/users/:id/require-password-change", async ({ user, params }) => {
    await requirePasswordChange(await adminContext(user.userId), z.string().uuid().parse(params.id));
    return { ok: true };
  });
}
