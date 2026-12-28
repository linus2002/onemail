/**
 * Admin console: email aliases (extra addresses that deliver to a user's
 * mailbox and can be sent from) and groups (one address that delivers to
 * every member). Org admins only; every change is audit-logged.
 */
import { clearManagedCache } from "../mail/managed-settings";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { adminContext, assertAddressFree, memberOf, type AdminCtx } from "./admin";
import type { RouteRegistrar } from "../api/router";
import { assertDomainUsable } from "../org/provisioning";
import { groupExtras, updateGroupExtras } from "../mail/group-delivery";
import { closeArchive, setGroupArchive } from "../mail/group-archive";
import { renameGroupCalendar, setGroupCalendar } from "../apps/group-calendar";

const uuid = z.string().uuid();
const localPart = z.string().trim().toLowerCase().regex(/^[a-z0-9._+-]{1,64}$/, "Use letters, numbers, dots, dashes or underscores")
  .refine((v) => !v.startsWith(".") && !v.endsWith(".") && !v.includes(".."), "Dots cannot be at the start, the end, or next to each other");
const MAX_ALIASES = 30;
const MAX_MEMBERS = 2000;

async function orgDomain(ctx: AdminCtx, domainId: string) {
  const d = await getDb().query.domains.findFirst({ where: and(eq(schema.domains.id, domainId), eq(schema.domains.orgId, ctx.orgId)) });
  if (!d) throw notFound("Domain");
  return d;
}

/** The mailbox a user owns, checked to belong to the caller's organization. */
async function userMailbox(ctx: AdminCtx, userId: string) {
  await memberOf(ctx, userId);
  const rows = await getDb().select({ mb: schema.mailboxes }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner"), eq(schema.mailboxes.orgId, ctx.orgId)))
    .orderBy(asc(schema.mailboxes.createdAt)).limit(1);
  if (!rows[0]) throw notFound("Mailbox");
  return rows[0].mb;
}

// ================================================================ aliases
export async function addAlias(ctx: AdminCtx, userId: string, input: { localPart: string; domainId: string }) {
  const db = getDb();
  const mb = await userMailbox(ctx, userId);
  if (mb.disabledAt) throw new AppError("invalid_input", "This user's mailbox is disabled");
  const domain = await orgDomain(ctx, input.domainId);
  await assertDomainUsable(db, domain.id);
  const address = `${input.localPart}@${domain.name}`.toLowerCase();
  await assertAddressFree(address);
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.mailboxAliases).where(eq(schema.mailboxAliases.mailboxId, mb.id));
  if (n >= MAX_ALIASES) throw new AppError("invalid_input", `A user can have at most ${MAX_ALIASES} aliases`);
  await db.insert(schema.mailboxAliases).values({ address, mailboxId: mb.id });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.alias.add", targetType: "user", targetId: userId, meta: { address } });
  return { address };
}

export async function removeAlias(ctx: AdminCtx, userId: string, address: string) {
  const mb = await userMailbox(ctx, userId);
  const res = await getDb().delete(schema.mailboxAliases)
    .where(and(eq(schema.mailboxAliases.mailboxId, mb.id), eq(schema.mailboxAliases.address, address.toLowerCase()))).returning();
  if (!res.length) throw notFound("Alias");
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.alias.remove", targetType: "user", targetId: userId, meta: { address: res[0]!.address } });
}

// ================================================================ groups
export const groupSchema = z.object({
  name: z.string().trim().min(1).max(100),
  localPart,
  domainId: uuid,
  description: z.string().trim().max(500).default(""),
  access: z.enum(["public", "org", "members", "moderators"]).default("org"),
});
const groupPatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(500).optional(),
  access: z.enum(["public", "org", "members", "moderators"]).optional(),
});

async function orgGroup(ctx: AdminCtx, groupId: string) {
  const g = await getDb().query.mailGroups.findFirst({ where: and(eq(schema.mailGroups.id, groupId), eq(schema.mailGroups.orgId, ctx.orgId)) });
  if (!g) throw notFound("Group");
  return g;
}

export async function createGroup(ctx: AdminCtx, raw: z.input<typeof groupSchema>, memberMailboxIds: string[] = []) {
  const input = groupSchema.parse(raw);
  const domain = await orgDomain(ctx, input.domainId);
  await assertDomainUsable(getDb(), domain.id);
  const address = `${input.localPart}@${domain.name}`.toLowerCase();
  await assertAddressFree(address);
  const [g] = await getDb().insert(schema.mailGroups).values({
    orgId: ctx.orgId, domainId: domain.id, address, name: input.name, description: input.description, access: input.access,
  }).returning();
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.group.create", targetType: "group", targetId: g!.id, meta: { address, access: input.access } });
  if (memberMailboxIds.length) await addMembers(ctx, g!.id, memberMailboxIds, "member");
  return g!;
}

export async function addMembers(ctx: AdminCtx, groupId: string, mailboxIds: string[], role: "moderator" | "member") {
  const db = getDb();
  const g = await orgGroup(ctx, groupId);
  const ids = [...new Set(mailboxIds)];
  if (!ids.length) return { added: 0 };
  const valid = await db.select({ id: schema.mailboxes.id }).from(schema.mailboxes).where(and(inArray(schema.mailboxes.id, ids), eq(schema.mailboxes.orgId, ctx.orgId)));
  if (valid.length !== ids.length) throw new AppError("invalid_input", "Members must be mailboxes in this organization");
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.mailGroupMembers).where(eq(schema.mailGroupMembers.groupId, g.id));
  if (n + ids.length > MAX_MEMBERS) throw new AppError("invalid_input", `A group can have at most ${MAX_MEMBERS} members`);
  const rows = await db.insert(schema.mailGroupMembers).values(ids.map((mailboxId) => ({ groupId: g.id, mailboxId, role }))).onConflictDoNothing().returning();
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.group.members_add", targetType: "group", targetId: g.id, meta: { count: rows.length, role } });
  return { added: rows.length };
}

export async function groupDetail(ctx: AdminCtx, groupId: string) {
  const g = await orgGroup(ctx, groupId);
  const members = await getDb().select({
    mailboxId: schema.mailboxes.id, address: schema.mailboxes.address, displayName: schema.mailboxes.displayName,
    disabled: sql<boolean>`${schema.mailboxes.disabledAt} is not null`, role: schema.mailGroupMembers.role, addedAt: schema.mailGroupMembers.createdAt,
  }).from(schema.mailGroupMembers).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailGroupMembers.mailboxId))
    .where(eq(schema.mailGroupMembers.groupId, g.id)).orderBy(asc(schema.mailGroupMembers.role), asc(schema.mailboxes.displayName));
  return { ...g, members };
}

// ---------------------------------------------------------------- policies per group (mail/group-policy.ts)
const groupPoliciesSchema = z.object({
  policyId: uuid.nullable().optional(),
  requireMfa: z.boolean().optional(),
  spamThreshold: z.number().min(1).max(30).nullable().optional(),
});

/** Each setting needs the admin permission for that area (mail policies, security, spam control). */
export async function updateGroupPolicies(ctx: AdminCtx, groupId: string, raw: unknown) {
  const g = await orgGroup(ctx, groupId);
  const v = groupPoliciesSchema.parse(raw);
  const need = (perm: "policies" | "security" | "spam", what: string) => {
    if (!ctx.full && (!ctx.permissions.has(perm) || ctx.readOnly.has(perm))) throw new AppError("forbidden", `Changing a group's ${what} needs the ${perm === "policies" ? "Mail policies" : perm === "security" ? "Security policies" : "Spam control"} admin permission`);
  };
  const patch: Partial<typeof schema.mailGroups.$inferInsert> = {};
  if (v.policyId !== undefined && v.policyId !== g.policyId) {
    need("policies", "mail policy");
    if (v.policyId) {
      const p = await getDb().query.mailPolicies.findFirst({ where: and(eq(schema.mailPolicies.id, v.policyId), eq(schema.mailPolicies.orgId, ctx.orgId)) });
      if (!p) throw notFound("Mail policy");
    }
    patch.policyId = v.policyId;
  }
  if (v.requireMfa !== undefined && v.requireMfa !== g.requireMfa) { need("security", "two-factor requirement"); patch.requireMfa = v.requireMfa; }
  if (v.spamThreshold !== undefined && v.spamThreshold !== g.spamThreshold) { need("spam", "spam threshold"); patch.spamThreshold = v.spamThreshold; }
  if (!Object.keys(patch).length) return { ok: true };
  await getDb().update(schema.mailGroups).set(patch).where(eq(schema.mailGroups.id, g.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.group.policies", targetType: "group", targetId: g.id, meta: { group: g.address, ...patch } });
  if (patch.policyId !== undefined) clearManagedCache(); // locked settings and apps off follow the group's policy (mail/managed-settings.ts)
  return { ok: true };
}

export function registerAliasAndGroupRoutes(route: RouteRegistrar) {
  const db = () => getDb();

  route("POST", "admin/users/:id/aliases", async ({ user, params, body }) => {
    const ctx = await adminContext(user.userId);
    return addAlias(ctx, uuid.parse(params.id), z.object({ localPart, domainId: uuid }).parse(body));
  });
  route("DELETE", "admin/users/:id/aliases/:address", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    await removeAlias(ctx, uuid.parse(params.id), z.string().email().parse(params.address));
    return { ok: true };
  });

  route("GET", "admin/groups", async ({ user }) => {
    const ctx = await adminContext(user.userId);
    const rows = await db().select({
      g: schema.mailGroups,
      members: sql<number>`(select count(*)::int from mail_group_members gm where gm.group_id = ${schema.mailGroups.id})`,
      moderators: sql<number>`(select count(*)::int from mail_group_members gm where gm.group_id = ${schema.mailGroups.id} and gm.role = 'moderator')`,
      archive: sql<boolean>`exists (select 1 from mailboxes a where a.id = ${schema.mailGroups.archiveMailboxId} and a.disabled_at is null)`,
      archived: sql<number>`(select count(*)::int from messages m where m.mailbox_id = ${schema.mailGroups.archiveMailboxId})`,
    }).from(schema.mailGroups).where(eq(schema.mailGroups.orgId, ctx.orgId)).orderBy(asc(schema.mailGroups.name));
    return rows.map((r) => ({ ...r.g, members: r.members, moderators: r.moderators, archive: r.archive, archived: r.archived }));
  });
  route("POST", "admin/groups", async ({ user, body }) => {
    const ctx = await adminContext(user.userId);
    const v = groupSchema.extend({ memberMailboxIds: z.array(uuid).max(MAX_MEMBERS).default([]) }).parse(body);
    const { memberMailboxIds, ...g } = v;
    return createGroup(ctx, g, memberMailboxIds);
  });
  route("GET", "admin/groups/:id", async ({ user, params }) => groupDetail(await adminContext(user.userId), uuid.parse(params.id)));
  // Moderation, members outside the organization, groups inside this group.
  route("GET", "admin/groups/:id/extras", async ({ user, params }) => { const ctx = await adminContext(user.userId); await groupDetail(ctx, uuid.parse(params.id)); return groupExtras(params.id!); });
  route("PUT", "admin/groups/:id/archive", async ({ user, params, body }) => setGroupArchive(await adminContext(user.userId), uuid.parse(params.id), z.object({ enabled: z.boolean() }).parse(body).enabled));
  route("PUT", "admin/groups/:id/calendar", async ({ user, params, body }) => setGroupCalendar(await adminContext(user.userId), uuid.parse(params.id), z.object({ access: z.enum(["off", "view", "edit"]) }).parse(body).access));
  route("PUT", "admin/groups/:id/policies", async ({ user, params, body }) => updateGroupPolicies(await adminContext(user.userId), uuid.parse(params.id), body));
  route("PATCH", "admin/groups/:id/extras", async ({ user, params, body }) => updateGroupExtras(await adminContext(user.userId), uuid.parse(params.id), body));
  route("PATCH", "admin/groups/:id", async ({ user, params, body }) => {
    const ctx = await adminContext(user.userId);
    const g = await orgGroup(ctx, uuid.parse(params.id));
    const patch = groupPatch.parse(body);
    await db().update(schema.mailGroups).set(patch).where(eq(schema.mailGroups.id, g.id));
    if (patch.name) await renameGroupCalendar(g.id, patch.name);
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.group.update", targetType: "group", targetId: g.id, meta: patch });
    return { ok: true };
  });
  route("DELETE", "admin/groups/:id", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    const g = await orgGroup(ctx, uuid.parse(params.id));
    await closeArchive(g.id);
    await db().delete(schema.mailGroups).where(eq(schema.mailGroups.id, g.id));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.group.delete", targetType: "group", targetId: g.id, meta: { address: g.address } });
    return { ok: true };
  });
  route("POST", "admin/groups/:id/members", async ({ user, params, body }) => {
    const ctx = await adminContext(user.userId);
    const v = z.object({ mailboxIds: z.array(uuid).min(1).max(MAX_MEMBERS), role: z.enum(["moderator", "member"]).default("member") }).parse(body);
    return addMembers(ctx, uuid.parse(params.id), v.mailboxIds, v.role);
  });
  route("PATCH", "admin/groups/:id/members/:mailboxId", async ({ user, params, body }) => {
    const ctx = await adminContext(user.userId);
    const g = await orgGroup(ctx, uuid.parse(params.id));
    const { role } = z.object({ role: z.enum(["moderator", "member"]) }).parse(body);
    const res = await db().update(schema.mailGroupMembers).set({ role })
      .where(and(eq(schema.mailGroupMembers.groupId, g.id), eq(schema.mailGroupMembers.mailboxId, uuid.parse(params.mailboxId)))).returning();
    if (!res.length) throw notFound("Member");
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.group.member_role", targetType: "group", targetId: g.id, meta: { mailboxId: params.mailboxId, role } });
    return { ok: true };
  });
  route("DELETE", "admin/groups/:id/members/:mailboxId", async ({ user, params }) => {
    const ctx = await adminContext(user.userId);
    const g = await orgGroup(ctx, uuid.parse(params.id));
    const res = await db().delete(schema.mailGroupMembers)
      .where(and(eq(schema.mailGroupMembers.groupId, g.id), eq(schema.mailGroupMembers.mailboxId, uuid.parse(params.mailboxId)))).returning();
    if (!res.length) throw notFound("Member");
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.group.member_remove", targetType: "group", targetId: g.id, meta: { mailboxId: params.mailboxId } });
    return { ok: true };
  });
}
