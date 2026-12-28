/**
 * Admin console → Shared mailboxes (support@, sales@…): a mailbox no single
 * person owns, used by its members from their own accounts.
 *
 * Member access levels map onto mailbox_access permissions:
 *   read     → read only
 *   write    → read and organize (move, tag, flag, delete, folders)
 *   delegate → also send as the shared address
 * A disabled shared mailbox stops receiving mail and disappears for members;
 * its mail is kept and it can be turned back on. Every change is audit-logged,
 * and affected people get an `access.changed` event so their live updates and
 * mailbox list follow immediately.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { publish } from "../platform/realtime";
import { dropDelegatedForwarding, permits } from "../auth/authz";
import { createMailbox } from "../org/provisioning";
import { adminContext, assertAddressFree, type AdminCtx } from "./admin";
import type { RouteRegistrar } from "../api/router";
import { isProtected, protectionFor } from "../mail/retention";
import { registerAdminDelegationRoutes } from "../mail/delegation";

const uuid = z.string().uuid();
export const ACCESS = ["read", "write", "delegate"] as const;
const access = z.enum(ACCESS);
const MAX_MEMBERS = 500;
const GB = 1024 ** 3;
const MB_ = schema.mailboxes, MA = schema.mailboxAccess;

const createSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
  localPart: z.string().trim().toLowerCase().regex(/^[a-z0-9._+-]{1,64}$/, "Use letters, numbers, dots, dashes or underscores"),
  domainId: uuid,
  quotaGb: z.number().min(0.1).max(1024).optional(),
  members: z.array(z.object({ userId: uuid, access })).max(MAX_MEMBERS).default([]),
});
const patchSchema = z.object({ displayName: z.string().trim().min(1).max(100), quotaGb: z.number().min(0.1).max(1024), disabled: z.boolean(), sendMode: z.enum(["as", "on_behalf"]) }).partial();

async function orgShared(ctx: AdminCtx, id: string) {
  const mb = await getDb().query.mailboxes.findFirst({ where: and(eq(MB_.id, id), eq(MB_.orgId, ctx.orgId), eq(MB_.kind, "shared")) });
  if (!mb) throw notFound("Shared mailbox");
  return mb;
}

/** Members must be active people in this organization. */
async function assertOrgUsers(ctx: AdminCtx, userIds: string[]) {
  const unique = [...new Set(userIds)];
  if (!unique.length) return unique;
  const rows = await getDb().select({ id: schema.users.id }).from(schema.orgMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
    .where(and(eq(schema.orgMembers.orgId, ctx.orgId), inArray(schema.orgMembers.userId, unique), eq(schema.users.status, "active")));
  if (rows.length !== unique.length) throw new AppError("invalid_input", "Members must be active people in this organization");
  return unique;
}

const notify = (userIds: string[]) => Promise.all(userIds.map((userId) => publish({ type: "access.changed", userId })));

export async function listShared(ctx: AdminCtx) {
  const rows = await getDb().select({
    id: MB_.id, address: MB_.address, displayName: MB_.displayName, disabledAt: MB_.disabledAt, usedBytes: MB_.usedBytes, quotaBytes: MB_.quotaBytes, createdAt: MB_.createdAt,
    members: sql<number>`(select count(*)::int from mailbox_access a where a.mailbox_id = ${MB_.id})`,
    senders: sql<number>`(select count(*)::int from mailbox_access a where a.mailbox_id = ${MB_.id} and a.permission = 'delegate')`,
  }).from(MB_).where(and(eq(MB_.orgId, ctx.orgId), eq(MB_.kind, "shared"))).orderBy(asc(MB_.displayName));
  return rows.map((r) => ({ ...r, disabled: Boolean(r.disabledAt) }));
}

export async function sharedDetail(ctx: AdminCtx, id: string) {
  const mb = await orgShared(ctx, id);
  const members = await getDb().select({ userId: MA.userId, access: MA.permission, displayName: schema.users.displayName, email: schema.users.email, status: schema.users.status })
    .from(MA).innerJoin(schema.users, eq(schema.users.id, MA.userId)).where(eq(MA.mailboxId, mb.id)).orderBy(asc(schema.users.displayName));
  return {
    id: mb.id, address: mb.address, displayName: mb.displayName, disabled: Boolean(mb.disabledAt), usedBytes: mb.usedBytes, quotaBytes: mb.quotaBytes, createdAt: mb.createdAt, sendMode: mb.sendMode,
    members: members.filter((m) => m.access !== "owner"),
  };
}

export async function createShared(ctx: AdminCtx, raw: unknown) {
  const v = createSchema.parse(raw);
  const db = getDb();
  const domain = await db.query.domains.findFirst({ where: and(eq(schema.domains.id, v.domainId), eq(schema.domains.orgId, ctx.orgId)) });
  if (!domain) throw notFound("Domain");
  const address = `${v.localPart}@${domain.name}`.toLowerCase();
  await assertAddressFree(address);
  const userIds = await assertOrgUsers(ctx, v.members.map((m) => m.userId));
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) });
  const mb = await db.transaction(async (tx) => {
    const created = await createMailbox(tx, { orgId: ctx.orgId, domainId: domain.id, address, displayName: v.displayName, kind: "shared", quotaBytes: v.quotaGb ? Math.round(v.quotaGb * GB) : org!.defaultQuotaBytes });
    const byUser = new Map(v.members.map((m) => [m.userId, m.access]));
    if (userIds.length) await tx.insert(MA).values(userIds.map((userId) => ({ mailboxId: created.id, userId, permission: byUser.get(userId)! })));
    return created;
  });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.shared.create", targetType: "mailbox", targetId: mb.id, meta: { address, members: userIds.length } });
  await notify(userIds);
  return { id: mb.id, address };
}

export async function updateShared(ctx: AdminCtx, id: string, raw: unknown) {
  const mb = await orgShared(ctx, id);
  const v = patchSchema.parse(raw);
  const set: Partial<typeof MB_.$inferInsert> = {};
  if (v.displayName) set.displayName = v.displayName;
  if (v.quotaGb) {
    const bytes = Math.round(v.quotaGb * GB);
    if (bytes < mb.usedBytes) throw new AppError("invalid_input", "The quota can't be lower than the space already used");
    set.quotaBytes = bytes;
  }
  if (v.disabled !== undefined) set.disabledAt = v.disabled ? (mb.disabledAt ?? new Date()) : null;
  if (v.sendMode) set.sendMode = v.sendMode;
  if (!Object.keys(set).length) return;
  await getDb().update(MB_).set(set).where(eq(MB_.id, mb.id));
  const action = v.disabled === true ? "admin.shared.disable" : v.disabled === false ? "admin.shared.enable" : "admin.shared.update";
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action, targetType: "mailbox", targetId: mb.id, meta: { address: mb.address, displayName: v.displayName, quotaGb: v.quotaGb } });
  if (v.disabled !== undefined || v.displayName) await notify((await getDb().select({ u: MA.userId }).from(MA).where(eq(MA.mailboxId, mb.id))).map((r) => r.u));
}

export async function addMembers(ctx: AdminCtx, id: string, raw: unknown) {
  const mb = await orgShared(ctx, id);
  const v = z.object({ userIds: z.array(uuid).min(1).max(MAX_MEMBERS), access }).parse(raw);
  const userIds = await assertOrgUsers(ctx, v.userIds);
  const db = getDb();
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(MA).where(eq(MA.mailboxId, mb.id)) as [{ n: number }];
  if (n + userIds.length > MAX_MEMBERS) throw new AppError("invalid_input", `A shared mailbox can have at most ${MAX_MEMBERS} members`);
  const added = await db.insert(MA).values(userIds.map((userId) => ({ mailboxId: mb.id, userId, permission: v.access }))).onConflictDoNothing().returning({ userId: MA.userId });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.shared.members_add", targetType: "mailbox", targetId: mb.id, meta: { address: mb.address, count: added.length, access: v.access } });
  await notify(added.map((a) => a.userId));
  return { added: added.length, alreadyMembers: userIds.length - added.length };
}

export async function setMemberAccess(ctx: AdminCtx, id: string, userId: string, raw: unknown) {
  const mb = await orgShared(ctx, id);
  const v = z.object({ access }).parse(raw);
  const rows = await getDb().update(MA).set({ permission: v.access }).where(and(eq(MA.mailboxId, mb.id), eq(MA.userId, userId), sql`${MA.permission} <> 'owner'`)).returning();
  if (!rows.length) throw notFound("Member");
  if (!permits(v.access, "send")) await dropDelegatedForwarding(getDb(), userId, [mb.id]);
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.shared.member_access", targetType: "mailbox", targetId: mb.id, meta: { address: mb.address, userId, access: v.access } });
  await notify([userId]);
}

export async function removeMember(ctx: AdminCtx, id: string, userId: string) {
  const mb = await orgShared(ctx, id);
  const rows = await getDb().delete(MA).where(and(eq(MA.mailboxId, mb.id), eq(MA.userId, userId), sql`${MA.permission} <> 'owner'`)).returning();
  if (!rows.length) throw notFound("Member");
  await dropDelegatedForwarding(getDb(), userId, [mb.id]);
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.shared.member_remove", targetType: "mailbox", targetId: mb.id, meta: { address: mb.address, userId } });
  await notify([userId]);
}

export function registerSharedRoutes(route: RouteRegistrar) {
  const c = (userId: string) => adminContext(userId);
  // People's own mailboxes they delegated to colleagues (mail/delegation.ts): seen, revoked and allowed here.
  registerAdminDelegationRoutes(route, c);
  route("GET", "admin/shared-mailboxes", async ({ user }) => listShared(await c(user.userId)));
  route("POST", "admin/shared-mailboxes", async ({ user, body }) => createShared(await c(user.userId), body));
  route("GET", "admin/shared-mailboxes/:id", async ({ user, params }) => sharedDetail(await c(user.userId), uuid.parse(params.id)));
  route("PATCH", "admin/shared-mailboxes/:id", async ({ user, params, body }) => { await updateShared(await c(user.userId), uuid.parse(params.id), body); return { ok: true }; });
  route("POST", "admin/shared-mailboxes/:id/members", async ({ user, params, body }) => addMembers(await c(user.userId), uuid.parse(params.id), body));
  route("PATCH", "admin/shared-mailboxes/:id/members/:uid", async ({ user, params, body }) => { await setMemberAccess(await c(user.userId), uuid.parse(params.id), uuid.parse(params.uid), body); return { ok: true }; });
  route("DELETE", "admin/shared-mailboxes/:id", async ({ user, params, body }) => deleteShared(await c(user.userId), uuid.parse(params.id), body));
  route("DELETE", "admin/shared-mailboxes/:id/members/:uid", async ({ user, params }) => { await removeMember(await c(user.userId), uuid.parse(params.id), uuid.parse(params.uid)); return { ok: true }; });
}

/**
 * Deletes a shared mailbox and all its mail for good. Only once it's turned off, never under
 * legal hold or while it holds mail inside the organization's minimum retention period, and
 * the admin types its address to confirm.
 */
export async function deleteShared(ctx: AdminCtx, id: string, raw: unknown) {
  const mb = await orgShared(ctx, id);
  const { confirm } = z.object({ confirm: z.string().trim().toLowerCase() }).parse(raw ?? {});
  if (confirm !== mb.address.toLowerCase()) throw new AppError("invalid_input", `Type ${mb.address} to confirm`);
  if (!mb.disabledAt) throw new AppError("invalid_input", "Turn the mailbox off first");
  const p = await protectionFor(mb.id);
  if (p.hold) throw new AppError("forbidden", "This mailbox is under legal hold");
  if (p.minimumDays !== null) {
    const [{ newest }] = (await getDb().select({ newest: sql<Date | null>`max(${schema.messages.receivedAt})` }).from(schema.messages).where(eq(schema.messages.mailboxId, mb.id))) as [{ newest: Date | null }];
    if (newest && isProtected(p, new Date(newest))) throw new AppError("forbidden", `Your organization keeps mail for at least ${p.minimumDays} days; this mailbox still has mail inside that period`);
  }
  await getDb().transaction(async (tx) => {
    await tx.update(schema.domains).set({ catchAllMailboxId: null }).where(eq(schema.domains.catchAllMailboxId, mb.id));
    // Messages first, so the preserve trigger still sees the mailbox (copies kept if the organization asks).
    await tx.delete(schema.messages).where(eq(schema.messages.mailboxId, mb.id));
    await tx.delete(schema.mailboxes).where(eq(schema.mailboxes.id, mb.id));
  });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.shared.delete", targetType: "mailbox", targetId: mb.id, meta: { address: mb.address, usedBytes: mb.usedBytes } });
  return { ok: true };
}
