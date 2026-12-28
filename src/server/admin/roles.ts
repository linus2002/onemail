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
 *
 * A custom role can also be:
 * - read-only for some of its areas: those areas can be opened, but every change (non-GET route) is refused;
 * - scoped to domains and/or groups: its holders see and manage only people whose own mailbox is on one
 *   of those domains or in one of those groups (Users list, every admin/users/:id action, invitations).
 *   CSV import and export work on the whole organization, so scoped roles can't use them.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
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
  { key: "backups", label: "Backups & restore", help: "See mailbox backups, restore lost mail, contacts and calendars, bring back deleted people." },
  { key: "migration", label: "Migration", help: "Copy mail from other servers into people's mailboxes." },
  { key: "org", label: "Organization", help: "Organization name." },
  { key: "directory", label: "Directory sync", help: "Connect LDAP / Active Directory; creates, links and suspends accounts from the directory.", sensitive: true },
] as const;
export type Permission = (typeof PERMISSIONS)[number]["key"];
export const PERMISSION_KEYS = PERMISSIONS.map((p) => p.key) as Permission[];
const ADMIN_PERMISSIONS = PERMISSION_KEYS.filter((p) => p !== "ediscovery");

/**
 * Areas that act on the whole organization whatever the role's scope (anyone's mail, every mailbox, org-wide
 * lists): a role limited to some domains or groups can't include them.
 */
export const WHOLE_ORG_PERMISSIONS: Permission[] = ["ediscovery", "retention", "migration", "shared", "groups", "spam", "backups", "directory", "security", "domains", "audit", "policies", "org"];
export const SCOPED_WHOLE_ORG_ERROR = "A role limited to some domains or groups can only include Users and Reports: the other areas act on the whole organization";

export type RoleScope = { domainIds: string[]; groupIds: string[] };
export type Access = { full: boolean; permissions: Set<Permission>; readOnly: Set<Permission>; scope: RoleScope | null; customRoleId: string | null; customRoleName: string | null };

/** What a member may do in the admin console. */
export async function accessFor(m: { orgId: string; role: string; customRoleId: string | null }): Promise<Access> {
  const none = { readOnly: new Set<Permission>(), scope: null };
  if (m.role === "super_admin") return { full: true, permissions: new Set(PERMISSION_KEYS), ...none, customRoleId: null, customRoleName: null };
  if (m.role === "admin") return { full: true, permissions: new Set(ADMIN_PERMISSIONS), ...none, customRoleId: null, customRoleName: null };
  if (!m.customRoleId) return { full: false, permissions: new Set(), ...none, customRoleId: null, customRoleName: null };
  const r = await getDb().query.adminRoles.findFirst({ where: and(eq(schema.adminRoles.id, m.customRoleId), eq(schema.adminRoles.orgId, m.orgId)) });
  const valid = (list: string[] | undefined) => (list ?? []).filter((p): p is Permission => (PERMISSION_KEYS as string[]).includes(p));
  const scoped = Boolean(r && (r.scopeDomainIds.length || r.scopeGroupIds.length));
  // A scoped role saved before whole-organization areas were refused for it simply doesn't get them.
  const allowed = (p: Permission) => !scoped || !WHOLE_ORG_PERMISSIONS.includes(p);
  return {
    full: false, permissions: new Set(valid(r?.permissions).filter(allowed)), readOnly: new Set(valid(r?.readOnly)),
    scope: scoped ? { domainIds: r!.scopeDomainIds, groupIds: r!.scopeGroupIds } : null,
    customRoleId: r?.id ?? null, customRoleName: r?.name ?? null,
  };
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
  { re: /^admin\/delegations(\/|$)/, need: ["shared"] },
  { re: /^admin\/domains(\/|$)/, need: ["domains"] },
  { re: /^admin\/mail-policies(\/|$)/, need: ["policies"] },
  { re: /^admin\/(mail-rules|strict-tls)(\/|$)/, need: ["policies"] },
  { re: /^admin\/signatures(\/|$)/, need: ["policies"] },
  { re: /^admin\/(spam|quarantine|phishing-reports)(\/|$)/, need: ["spam"] },
  { re: /^admin\/security(\/|$)/, need: ["security"] },
  { re: /^admin\/reports(\/|$)/, need: ["reports"] },
  { re: /^admin\/status$/, need: ["reports"] },
  // Mail log (admin/mail-log.ts): message metadata, never bodies; a scoped role sees only its own people's mail.
  { re: /^admin\/mail-log(\/|$)/, need: ["reports"] },
  { re: /^admin\/audit(\/|$)/, need: ["audit"] },
  { re: /^admin\/retention(\/|$)/, need: ["retention"] },
  { re: /^admin\/ediscovery(\/|$)/, need: ["ediscovery"] },
  { re: /^admin\/migrations(\/|$)/, need: ["migration"] },
  { re: /^admin\/backups(\/|$)/, need: ["backups"] },
  { re: /^admin\/org(\/|$)/, need: ["org"] },
  { re: /^admin\/resources(\/|$)/, need: ["org"] },
  { re: /^admin\/directory(\/|$)/, need: ["directory"] },
  // Whoever controls the identity provider can sign in as anyone, so only the super admin changes SSO.
  { method: "GET", re: /^admin\/sso$/, need: "full" },
  { re: /^admin\/sso(\/|$)/, need: "super" },
  { re: /^admin\/roles(\/|$)/, need: "full" },
];

export function ruleFor(method: string, pattern: string): Need {
  return RULES.find((r) => (!r.method || r.method === method) && r.re.test(pattern))?.need ?? "super";
}

/** method: a change (anything but GET) also needs a permission the role doesn't hold read-only. */
export function assertAllowed(ctx: AdminCtx, need: Need, method = "GET") {
  const ok = need === "console" ? ctx.permissions.size > 0
    : need === "full" ? ctx.full
      : need === "super" ? ctx.role === "super_admin"
        : need.some((p) => ctx.permissions.has(p));
  if (!ok) throw new AppError("forbidden", need === "full" || need === "super" ? "Only administrators can do this" : "Your admin role doesn't include this");
  if (method !== "GET" && Array.isArray(need) && !need.some((p) => ctx.permissions.has(p) && !ctx.readOnly.has(p))) {
    throw new AppError("forbidden", "Your admin role can only view this area");
  }
}

/** Whether the role may change things in this area (has the permission, and not read-only). */
export const canChange = (ctx: AdminCtx, p: Permission) => ctx.full || (ctx.permissions.has(p) && !ctx.readOnly.has(p));

/** People a scoped role covers (user ids); null when the role isn't scoped. */
export async function scopedUserIds(ctx: AdminCtx): Promise<Set<string> | null> {
  if (!ctx.scope) return null;
  const { domainIds, groupIds } = ctx.scope;
  const list = (ids: string[]) => (ids.length ? sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `) : sql`null`);
  const { rows } = await getDb().execute(sql`
    select distinct a.user_id from mailbox_access a join mailboxes mb on mb.id = a.mailbox_id
    where a.permission = 'owner' and mb.org_id = ${ctx.orgId} and (
      mb.domain_id in (${list(domainIds)})
      or exists (select 1 from mail_group_members gm where gm.mailbox_id = mb.id and gm.group_id in (${list(groupIds)}))
    )`);
  return new Set((rows as { user_id: string }[]).map((r) => r.user_id));
}

/** Extra rules for custom-role holders acting on people. */
export async function assertCustomRoleTarget(ctx: AdminCtx, method: string, pattern: string, params: Record<string, string>, body: unknown) {
  if (ctx.full) return;
  const b = (body ?? {}) as Record<string, unknown>;
  if (ctx.scope) {
    // Scoped roles: only people in scope, and no organization-wide tools.
    if (/^admin\/users\/(import|export)/.test(pattern)) throw new AppError("forbidden", "Your admin role covers only some people, so it can't import or export the whole organization");
    if (/^admin\/users\/:id/.test(pattern) && params.id && !(await scopedUserIds(ctx))!.has(params.id)) throw new AppError("forbidden", "This person is outside your admin role's scope");
    if (pattern === "admin/invitations" && method === "POST" && !ctx.scope.domainIds.includes(String(b.domainId ?? ""))) throw new AppError("forbidden", "Your admin role can only invite people on its own domains");
  }
  // Resending (which hands out a fresh link) or revoking an invitation: only invitations the role could have made
  // itself, on its own domains, for someone without admin access. Otherwise a role could resend an administrator's
  // invitation, take the new link and accept it as itself.
  if (/^admin\/invitations\/:id/.test(pattern) && params.id && z.string().uuid().safeParse(params.id).success && method !== "GET") {
    const inv = await getDb().query.authTokens.findFirst({ where: and(eq(schema.authTokens.id, params.id), eq(schema.authTokens.orgId, ctx.orgId), eq(schema.authTokens.kind, "org_invite")) });
    if (inv) {
      const meta = (inv.meta ?? {}) as { role?: string; customRoleId?: string; domainId?: string };
      if (meta.role !== "user" || meta.customRoleId) throw new AppError("forbidden", "Only administrators can manage invitations that give admin access");
      if (ctx.scope) {
        const domain = inv.email.split("@")[1]?.toLowerCase() ?? "";
        const names = ctx.scope.domainIds.length ? (await getDb().select({ name: schema.domains.name }).from(schema.domains).where(inArray(schema.domains.id, ctx.scope.domainIds))).map((d) => d.name.toLowerCase()) : [];
        if (!names.includes(domain)) throw new AppError("forbidden", "This invitation is outside your admin role's scope");
      }
    }
  }
  if (method === "GET") return;
  if (pattern === "admin/invitations" && b.role === "admin") throw new AppError("forbidden", "Only administrators can invite administrators");
  if (!/^admin\/users\/:id/.test(pattern) || !params.id) return;
  if (pattern === "admin/users/:id" && b.role !== undefined) throw new AppError("forbidden", "Only administrators can change roles");
  const target = await getDb().query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, params.id)) });
  if (target && (target.role !== "user" || target.customRoleId)) throw new AppError("forbidden", "Your admin role can only manage people who don't have admin access");
}

// ---------------------------------------------------------------- acting on someone else's account
/**
 * Whether a custom admin role gives something the acting administrator doesn't have themselves (eDiscovery, for a
 * plain administrator). Acting on such a person's account (password reset link, two-factor reset, suspending,
 * deleting, signing out, devices, aliases, …) would let the administrator take that access over, so only the super
 * admin may. Also decides who may resend an invitation carrying such a role.
 */
export async function roleBeyondActor(ctx: Pick<AdminCtx, "orgId" | "role" | "permissions">, customRoleId: string | null | undefined): Promise<boolean> {
  if (ctx.role === "super_admin" || !customRoleId) return false;
  const role = await getDb().query.adminRoles.findFirst({ where: and(eq(schema.adminRoles.id, customRoleId), eq(schema.adminRoles.orgId, ctx.orgId)) });
  return Boolean(role?.permissions.some((p) => !(ctx.permissions as ReadonlySet<string>).has(p)));
}
export const ROLE_BEYOND_ACTOR_ERROR = "Only the super admin can manage someone whose admin role includes access you don't have";

/**
 * The one check before an administrator acts on another person's account: never the super administrator (except
 * themselves), another administrator only by the super administrator, and a custom-role holder whose role reaches
 * beyond the actor's own access only by the super administrator. `what` completes "Only the super administrator
 * can … another administrator".
 */
export async function assertMayActOnAccount(ctx: Pick<AdminCtx, "orgId" | "role" | "userId" | "permissions">, target: { userId: string; role: string; customRoleId?: string | null }, what: string) {
  if (target.userId === ctx.userId) return;
  if (target.role === "super_admin" || (target.role === "admin" && ctx.role !== "super_admin")) throw new AppError("forbidden", `Only the super administrator can ${what} another administrator`);
  if (await roleBeyondActor(ctx, target.customRoleId)) throw new AppError("forbidden", ROLE_BEYOND_ACTOR_ERROR);
}

// ---------------------------------------------------------------- roles CRUD + assignment
const permList = z.array(z.enum(PERMISSION_KEYS as [Permission, ...Permission[]])).max(PERMISSION_KEYS.length);
const idList = z.array(z.string().uuid()).max(200);
const roleInput = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(300).default(""),
  permissions: permList.min(1, "Choose at least one permission"),
  readOnly: permList.default([]),
  scopeDomainIds: idList.default([]),
  scopeGroupIds: idList.default([]),
});
const rolePatch = z.object({ name: z.string().trim().min(1).max(60), description: z.string().trim().max(300), permissions: roleInput.shape.permissions, readOnly: permList, scopeDomainIds: idList, scopeGroupIds: idList }).partial();

/** Read-only entries must be among the role's permissions; scope ids must be this organization's. */
async function checkRoleShape(ctx: AdminCtx, v: { permissions?: string[]; readOnly?: string[]; scopeDomainIds?: string[]; scopeGroupIds?: string[] }, current?: { permissions: string[]; scopeDomainIds: string[]; scopeGroupIds: string[] }) {
  const perms = v.permissions ?? current?.permissions ?? [];
  if (v.readOnly?.some((p) => !perms.includes(p))) throw new AppError("invalid_input", "Read-only areas must be among the role's areas");
  const scoped = (v.scopeDomainIds ?? current?.scopeDomainIds ?? []).length + (v.scopeGroupIds ?? current?.scopeGroupIds ?? []).length > 0;
  // Only when the areas or the scope change: renaming a role saved before the rules changed must still work.
  const shapeChanges = !current || v.permissions !== undefined || v.scopeDomainIds !== undefined || v.scopeGroupIds !== undefined;
  if (shapeChanges && scoped && perms.some((p) => (WHOLE_ORG_PERMISSIONS as string[]).includes(p))) throw new AppError("invalid_input", SCOPED_WHOLE_ORG_ERROR);
  const db = getDb();
  if (v.scopeDomainIds?.length) {
    const n = (await db.select({ id: schema.domains.id }).from(schema.domains).where(and(eq(schema.domains.orgId, ctx.orgId), inArray(schema.domains.id, v.scopeDomainIds)))).length;
    if (n !== new Set(v.scopeDomainIds).size) throw new AppError("invalid_input", "Scope domains must be this organization's");
  }
  if (v.scopeGroupIds?.length) {
    const n = (await db.select({ id: schema.mailGroups.id }).from(schema.mailGroups).where(and(eq(schema.mailGroups.orgId, ctx.orgId), inArray(schema.mailGroups.id, v.scopeGroupIds)))).length;
    if (n !== new Set(v.scopeGroupIds).size) throw new AppError("invalid_input", "Scope groups must be this organization's");
  }
}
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
  // adjusted: areas taken out of a scoped role when those areas stopped being allowed with a scope (drizzle/0113).
  return { catalog: PERMISSIONS, roles: roles.map((r) => ({ ...r, members: counts.find((c) => c.id === r.id)?.n ?? 0, adjusted: r.removedPermissions.length > 0 })) };
}

export async function createRole(ctx: AdminCtx, raw: unknown) {
  const v = roleInput.parse(raw);
  superOnly(ctx, v.permissions);
  await checkRoleShape(ctx, v);
  try {
    const [r] = await getDb().insert(R).values({
      orgId: ctx.orgId, name: v.name, description: v.description, permissions: [...new Set(v.permissions)],
      readOnly: [...new Set(v.readOnly)], scopeDomainIds: [...new Set(v.scopeDomainIds)], scopeGroupIds: [...new Set(v.scopeGroupIds)],
    }).returning();
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.role.create", targetType: "admin_role", targetId: r!.id, meta: { name: v.name, permissions: v.permissions, readOnly: v.readOnly, scopeDomains: v.scopeDomainIds.length, scopeGroups: v.scopeGroupIds.length } });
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
  await checkRoleShape(ctx, { ...v, readOnly: v.readOnly ?? (v.permissions ? r.readOnly.filter((p) => v.permissions!.includes(p as Permission)) : undefined) }, r);
  const readOnly = v.readOnly ?? (v.permissions ? r.readOnly.filter((p) => v.permissions!.includes(p as Permission)) : undefined);
  // Saving the role's areas or scope again acknowledges a past adjustment (the Roles page stops pointing it out).
  const reviewed = v.permissions !== undefined || v.scopeDomainIds !== undefined || v.scopeGroupIds !== undefined;
  await getDb().update(R).set({ ...v, ...(v.permissions ? { permissions: [...new Set(v.permissions)] } : {}), ...(readOnly ? { readOnly: [...new Set(readOnly)] } : {}), ...(reviewed ? { removedPermissions: [] } : {}), updatedAt: new Date() }).where(eq(R.id, r.id));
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
  // Admin access means a Bishnoi password, never the directory's (see checkDirectoryPassword): unlinked here.
  if (role) await unlinkFromDirectory(userId);
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.role.assign", targetType: "user", targetId: userId, meta: { role: role?.name ?? null, previous: current?.name ?? null } });
}

/**
 * Someone given admin access stops being managed by the directory: they sign in with a Bishnoi password from now
 * on (an account the directory created has none yet, so the super admin sets one with "Reset password").
 */
export async function unlinkFromDirectory(userId: string, tx: Pick<ReturnType<typeof getDb>, "update"> = getDb()) {
  await tx.update(schema.users).set({ directoryManaged: false, directorySuspended: false, updatedAt: new Date() }).where(and(eq(schema.users.id, userId), eq(schema.users.directoryManaged, true)));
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
