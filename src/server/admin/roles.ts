/**
 * Admin console permissions and custom admin roles.
 *
 * Built-in roles: super_admin has every permission and manages roles; admin
 * has every permission except eDiscovery (as before). A custom role is a
 * named set of permissions given to a regular user, such as "Help desk"
 * (users) or "Compliance" (audit, retention, eDiscovery).
 *
 * Enforcement is central: registerAdminRoutes wraps every admin/* route with
 * guardAdminRoute, which looks the route up in RULES. A route that isn't in
 * the table needs the super admin (fail closed). Custom-role holders can only
 * act on people without admin access, can't change anyone's role and can't
 * invite admins, so a role can never be used to gain more access.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import type { RouteRegistrar } from "../api/router";
import type { AdminCtx } from "./admin";

export const PERMISSIONS = [
  { key: "users", label: "Users", help: "Invite, suspend and delete people; quotas, sign-out, password reset links, two-factor resets." },
  { key: "groups", label: "Groups & email aliases", help: "Create groups, change members and who can post; manage aliases." },
  { key: "shared", label: "Shared mailboxes", help: "Create shared mailboxes and decide who can open them (which gives access to their mail).", sensitive: true },
  { key: "domains", label: "Domains", help: "Add and verify domains, DKIM keys." },
  { key: "policies", label: "Mail policies", help: "Who people can mail, sending limits, attachment rules." },
  { key: "spam", label: "Spam control", help: "Spam settings, allowed and blocked senders, quarantine (can read and release held mail).", sensitive: true },
  { key: "security", label: "Security policies", help: "Password and two-factor rules, sessions, allowed IP addresses, sign-in activity." },
  { key: "reports", label: "Reports", help: "Mail traffic, storage and sign-in reports." },
  { key: "audit", label: "Audit log", help: "The history of admin and security actions." },
  { key: "retention", label: "Retention & legal hold", help: "Rules that permanently delete old mail, minimum retention, legal holds.", sensitive: true },
  { key: "ediscovery", label: "eDiscovery", help: "Search, read and export anyone's mail. Only the super admin can grant this.", sensitive: true },
  { key: "migration", label: "Migration", help: "Copy mail from other servers into people's mailboxes." },
  { key: "org", label: "Organization", help: "Organization name." },
  { key: "directory", label: "Directory sync", help: "Connect LDAP / Active Directory; creates, links and suspends accounts from the directory.", sensitive: true },
] as const;
export type Permission = (typeof PERMISSIONS)[number]["key"];
export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key) as Permission[];
const ADMIN_PERMISSIONS = PERMISSION_KEYS.filter((p) => p !== "ediscovery");

export type Access = { full: boolean; permissions: Set<Permission>; customRoleId: string | null; customRoleName: string | null };

/** What a member may do in the admin console. */
export async function accessFor(m: { orgId: string; role: string; customRoleId: string | null }): Promise<Access> {
  if (m.role === "super_admin") return { full: true, permissions: new Set(PERMISSION_KEYS), customRoleId: null, customRoleName: null };
  if (m.role === "admin") return { full: true, permissions: new Set(ADMIN_PERMISSIONS), customRoleId: null, customRoleName: null };
  if (!m.customRoleId) return { full: false, permissions: new Set(), customRoleId: null, customRoleName: null };
  const r = await getDb().query.adminRoles.findFirst({ where: and(eq(schema.adminRoles.id, m.customRoleId), eq(schema.adminRoles.orgId, m.orgId)) });
  return { full: false, permissions: new Set((r?.permissions ?? []).filter((p): p is Permission => (PERMISSION_KEYS as string[]).includes(p))), customRoleId: r?.id ?? null, customRoleName: r?.name ?? null };
}

// ---------------------------------------------------------------- route guard
type Need = Permission[] | "console" | "full" | "super";
const RULES: { method?: string; re: RegExp; need: Need }[] = [
  { re: /^admin\/overview$/, need: "console" },
  // People and domain lists feed the pickers in every section.
  { method: "GET", re: /^admin\/users$/, need: "console" },
  { method: "GET", re: /^admin\/domains$/, need: "console" },
  { re: /^admin\/users\/:id\/admin-role$/, need: "full" },
  { re: /^admin\/users\/:id\/aliases/, need: ["users", "groups"] },
  { re: /^admin\/(users|invitations)(\/|$)/, need: ["users"] },
  { re: /^admin\/groups(\/|$)/, need: ["groups"] },
  { re: /^admin\/shared-mailboxes(\/|$)/, need: ["shared"] },
  { re: /^admin\/domains(\/|$)/, need: ["domains"] },
  { re: /^admin\/mail-policies(\/|$)/, need: ["policies"] },
  { re: /^admin\/(spam|quarantine)(\/|$)/, need: ["spam"] },
  { re: /^admin\/security(\/|$)/, need: ["security"] },
  { re: /^admin\/reports(\/|$)/, need: ["reports"] },
  { re: /^admin\/audit(\/|$)/, need: ["audit"] },
  { re: /^admin\/retention(\/|$)/, need: ["retention"] },
  { re: /^admin\/ediscovery(\/|$)/, need: ["ediscovery"] },
  { re: /^admin\/migrations(\/|$)/, need: ["migration"] },
  { re: /^admin\/org(\/|$)/, need: ["org"] },
  { re: /^admin\/directory(\/|$)/, need: ["directory"] },
  // Whoever controls the identity provider can sign in as anyone, so only the super admin changes SSO.
  { method: "GET", re: /^admin\/sso$/, need: "full" },
  { re: /^admin\/sso(\/|$)/, need: "super" },
  { re: /^admin\/roles(\/|$)/, need: "full" },
];

export function ruleFor(method: string, pattern: string): Need {
  return RULES.find((r) => (!r.method || r.method === method) && r.re.test(pattern))?.need ?? "super";
}

export function assertAllowed(ctx: AdminCtx, need: Need) {
  const ok = need === "console" ? ctx.permissions.size > 0
    : need === "full" ? ctx.full
      : need === "super" ? ctx.role === "super_admin"
        : need.some((p) => ctx.permissions.has(p));
  if (!ok) throw new AppError("forbidden", need === "full" || need === "super" ? "Only administrators can do this" : "Your admin role doesn't include this");
}

/** Extra rules for custom-role holders acting on people. */
export async function assertCustomRoleTarget(ctx: AdminCtx, method: string, pattern: string, params: Record<string, string>, body: unknown) {
  if (ctx.full || method === "GET") return;
  const b = (body ?? {}) as Record<string, unknown>;
  if (pattern === "admin/invitations" && b.role === "admin") throw new AppError("forbidden", "Only administrators can invite administrators");
  if (!/^admin\/users\/:id/.test(pattern) || !params.id) return;
  if (pattern === "admin/users/:id" && b.role !== undefined) throw new AppError("forbidden", "Only administrators can change roles");
  const target = await getDb().query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, params.id)) });
  if (target && (target.role !== "user" || target.customRoleId)) throw new AppError("forbidden", "Your admin role can only manage people who don't have admin access");
}

// ---------------------------------------------------------------- roles CRUD + assignment
const roleInput = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).default(""),
  permissions: z.array(z.enum(PERMISSION_KEYS as [Permission, ...Permission[]])).min(1, "Choose at least one permission").max(PERMISSION_KEYS.length),
});
const rolePatch = z.object({ name: z.string().trim().min(1).max(60), description: z.string().trim().max(300), permissions: roleInput.shape.permissions }).partial();
const uuid = z.string().uuid();
const R = schema.adminRoles;

const superOnly = (ctx: AdminCtx, perms: string[]) => {
  if (perms.includes("ediscovery") && ctx.role !== "super_admin") throw new AppError("forbidden", "Only the super admin can give out eDiscovery access");
};

async function orgRole(ctx: AdminCtx, id: string) {
  const r = await getDb().query.adminRoles.findFirst({ where: and(eq(R.id, id), eq(R.orgId, ctx.orgId)) });
  if (!r) throw notFound("Role");
  return r;
}

export async function listRoles(ctx: AdminCtx) {
  const db = getDb();
  const roles = await db.select().from(R).where(eq(R.orgId, ctx.orgId)).orderBy(asc(R.name));
  const counts = await db.select({ id: schema.orgMembers.customRoleId, n: sql<number>`count(*)::int` }).from(schema.orgMembers)
    .where(and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.role, "user"))).groupBy(schema.orgMembers.customRoleId);
  return { catalog: PERMISSIONS, roles: roles.map((r) => ({ ...r, members: counts.find((c) => c.id === r.id)?.n ?? 0 })) };
}

export async function createRole(ctx: AdminCtx, raw: unknown) {
  const v = roleInput.parse(raw);
  superOnly(ctx, v.permissions);
  try {
    const [r] = await getDb().insert(R).values({ orgId: ctx.orgId, name: v.name, description: v.description, permissions: [...new Set(v.permissions)] }).returning();
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.role.create", targetType: "admin_role", targetId: r!.id, meta: { name: v.name, permissions: v.permissions } });
    return r!;
  } catch (e) {
    if (String((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "23505") throw new AppError("conflict", "A role with this name already exists");
    throw e;
  }
}

export async function updateRole(ctx: AdminCtx, id: string, raw: unknown) {
  const r = await orgRole(ctx, id);
  const v = rolePatch.parse(raw);
  superOnly(ctx, r.permissions);
  if (v.permissions) superOnly(ctx, v.permissions);
  await getDb().update(R).set({ ...v, ...(v.permissions ? { permissions: [...new Set(v.permissions)] } : {}), updatedAt: new Date() }).where(eq(R.id, r.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.role.update", targetType: "admin_role", targetId: r.id, meta: { name: v.name ?? r.name, permissions: v.permissions } });
}

export async function deleteRole(ctx: AdminCtx, id: string) {
  const r = await orgRole(ctx, id);
  superOnly(ctx, r.permissions);
  await getDb().delete(R).where(eq(R.id, r.id)); // holders lose the role (custom_role_id → null)
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.role.delete", targetType: "admin_role", targetId: r.id, meta: { name: r.name } });
}

export async function assignRole(ctx: AdminCtx, userId: string, roleId: string | null) {
  const db = getDb();
  if (userId === ctx.userId) throw new AppError("invalid_input", "You can't change your own admin role");
  const m = await db.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, userId)) });
  if (!m) throw notFound("User");
  if (m.role !== "user") throw new AppError("invalid_input", "Administrators already have full access. Make them a regular user first.");
  const current = m.customRoleId ? await db.query.adminRoles.findFirst({ where: eq(R.id, m.customRoleId) }) : null;
  if (current) superOnly(ctx, current.permissions);
  const role = roleId ? await orgRole(ctx, roleId) : null;
  if (role) superOnly(ctx, role.permissions);
  await db.update(schema.orgMembers).set({ customRoleId: role?.id ?? null }).where(and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, userId)));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.role.assign", targetType: "user", targetId: userId, meta: { role: role?.name ?? null, previous: current?.name ?? null } });
}

export function registerRoleRoutes(route: RouteRegistrar, ctxOf: (userId: string) => Promise<AdminCtx>) {
  route("GET", "admin/roles", async ({ user }) => listRoles(await ctxOf(user.userId)));
  route("POST", "admin/roles", async ({ user, body }) => createRole(await ctxOf(user.userId), body));
  route("PATCH", "admin/roles/:id", async ({ user, params, body }) => { await updateRole(await ctxOf(user.userId), uuid.parse(params.id), body); return { ok: true }; });
  route("DELETE", "admin/roles/:id", async ({ user, params }) => { await deleteRole(await ctxOf(user.userId), uuid.parse(params.id)); return { ok: true }; });
  route("PUT", "admin/users/:id/admin-role", async ({ user, params, body }) => {
    await assignRole(await ctxOf(user.userId), uuid.parse(params.id), z.object({ roleId: uuid.nullable() }).parse(body).roleId);
    return { ok: true };
  });
}
