/**
 * Personal mailbox delegation (Settings → Delegation): the owner of a personal mailbox lets colleagues in the same
 * organization use it, without an administrator. Built on mailbox_access, like shared mailbox members:
 *
 *   read level   "read"     → permission read      (open, nothing changes)
 *                "organize" → permission write     (also move, flag, mark read, delete)
 *   send level   "none"
 *                "on_behalf"→ permission delegate, send_mode on_behalf (From: the owner, Sender: the delegate)
 *                "as"       → permission delegate, send_mode as        (From: the owner only)
 *
 * Sending is an addition to "Read and organize" (the delegate permission includes it), so a send level needs that
 * read level. Rows the owner gives are marked granted_via = 'owner'; the owner changes and removes only those, never
 * access an administrator gave. They count only while the owner and the delegate are active in the organization
 * and the organization lets people delegate (auth/authz.ts delegationLive): suspended or turned off, they are paused.
 *
 * Every change is audit-logged, the delegate gets an in-app notification, and an access.changed event so open web
 * sessions, JMAP push and the event stream follow at once (requests check access each time; IMAP re-checks a
 * selected shared folder with every command). Administrators see and revoke delegations under Admin → Shared
 * mailboxes, and turn the feature off there.
 */
import { and, asc, eq, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { publish } from "../platform/realtime";
import { lockOrgPolicies, setOrgPolicy } from "../platform/org-policies";
import { delegationLive, dropDelegatedForwarding, permits, requireMailbox, type MailboxContext, type MailboxPermission } from "../auth/authz";
import type { RouteRegistrar } from "../api/router";

export const MAX_DELEGATES = 50;
export const readLevel = z.enum(["read", "organize"]);
export const sendLevel = z.enum(["none", "on_behalf", "as"]);
export type ReadLevel = z.infer<typeof readLevel>;
export type SendLevel = z.infer<typeof sendLevel>;
const levelsSchema = z.object({ read: readLevel, send: sendLevel.default("none") });
const addSchema = levelsSchema.extend({ address: z.string().trim().toLowerCase().min(3).max(320) });

// Server messages shown to people (translated by client/apps/server-messages.ts).
export const DELEGATION_OFF = "Your organization doesn't allow people to delegate their mailbox";
export const DELEGATION_PERSONAL_ONLY = "Only your own personal mailbox can be delegated";
export const DELEGATION_NOT_COLLEAGUE = "Choose an active colleague in your organization";
export const DELEGATION_SELF = "This is your own mailbox";
export const DELEGATION_SEND_NEEDS_ORGANIZE = "Sending for you needs Read and organize access";
export const DELEGATION_ADMIN_GIVEN = "An administrator gave this person access to your mailbox. Ask your administrator to change it.";

const MA = schema.mailboxAccess;

/** Levels → the mailbox_access permission and send mode. */
export function toAccess(read: ReadLevel, send: SendLevel): { permission: MailboxPermission; sendMode: "as" | "on_behalf" | null } {
  if (send !== "none") {
    if (read !== "organize") throw new AppError("invalid_input", DELEGATION_SEND_NEEDS_ORGANIZE);
    return { permission: "delegate", sendMode: send };
  }
  return { permission: read === "organize" ? "write" : "read", sendMode: null };
}
/** The mailbox_access permission and send mode → levels (an admin row without a send mode follows the mailbox's). */
export function toLevels(permission: MailboxPermission, sendMode: string | null, mailboxSendMode = "as"): { read: ReadLevel; send: SendLevel } {
  return {
    read: permission === "read" ? "read" : "organize",
    send: permits(permission, "send") ? ((sendMode ?? mailboxSendMode) === "on_behalf" ? "on_behalf" : "as") : "none",
  };
}

/** Whether people in this organization may delegate their mailbox (Admin → Shared mailboxes; on unless turned off). */
export async function delegationAllowed(orgId: string): Promise<boolean> {
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId), columns: { policies: true } });
  return (org?.policies as { delegation?: { allowUsers?: boolean } } | undefined)?.delegation?.allowUsers !== false;
}

/** The owner's own personal mailbox (requireMailbox with "admin" has already made sure they own it). */
async function personalMailbox(ctx: MailboxContext) {
  if (ctx.permission !== "owner") throw new AppError("forbidden", DELEGATION_PERSONAL_ONLY);
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, ctx.mailboxId), columns: { kind: true, sendMode: true } });
  if (mb?.kind !== "user") throw new AppError("forbidden", DELEGATION_PERSONAL_ONLY);
  return mb;
}

async function nameOf(userId: string) {
  return (await getDb().query.users.findFirst({ where: eq(schema.users.id, userId), columns: { displayName: true } }))?.displayName ?? "Someone";
}

/** In-app notification for the delegate, plus access.changed so their open sessions follow. */
async function tell(userId: string, title: string, link: string | null) {
  await getDb().insert(schema.notifications).values({ userId, kind: "mailbox.delegation", title, link });
  await publish({ type: "notification", userId, title });
  await publish({ type: "access.changed", userId });
}

// ---------------------------------------------------------------- owner side

export async function listDelegates(ctx: MailboxContext) {
  const mb = await personalMailbox(ctx);
  const rows = await getDb().select({
    userId: MA.userId, permission: MA.permission, sendMode: MA.sendMode, grantedVia: MA.grantedVia, createdAt: MA.createdAt,
    name: schema.users.displayName, email: schema.users.email, status: schema.users.status,
  }).from(MA).innerJoin(schema.users, eq(schema.users.id, MA.userId))
    .where(and(eq(MA.mailboxId, ctx.mailboxId), ne(MA.permission, "owner"))).orderBy(asc(schema.users.displayName));
  return {
    allowed: await delegationAllowed(ctx.orgId),
    delegates: rows.map((r) => ({
      userId: r.userId, name: r.name, email: r.email, active: r.status === "active", createdAt: r.createdAt,
      ...toLevels(r.permission, r.sendMode, mb.sendMode), managedByAdmin: r.grantedVia !== "owner",
    })),
  };
}

/** A colleague by address: active, with an active membership in the mailbox's organization. */
async function colleague(orgId: string, address: string) {
  const rows = await getDb().selectDistinct({ id: schema.users.id, name: schema.users.displayName, email: schema.users.email }).from(schema.users)
    .innerJoin(schema.orgMembers, and(eq(schema.orgMembers.userId, schema.users.id), eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.status, "active")))
    .leftJoin(MA, and(eq(MA.userId, schema.users.id), eq(MA.permission, "owner")))
    .leftJoin(schema.mailboxes, and(eq(schema.mailboxes.id, MA.mailboxId), eq(schema.mailboxes.orgId, orgId), eq(schema.mailboxes.kind, "user")))
    .where(and(eq(schema.users.status, "active"), or(sql`lower(${schema.users.email}) = ${address}`, sql`lower(${schema.mailboxes.address}::text) = ${address}`)))
    .limit(2);
  if (rows.length !== 1) throw new AppError("invalid_input", DELEGATION_NOT_COLLEAGUE);
  return rows[0]!;
}

export async function addDelegate(ctx: MailboxContext, actorId: string, raw: unknown) {
  await personalMailbox(ctx);
  const v = addSchema.parse(raw);
  const access = toAccess(v.read, v.send);
  if (!(await delegationAllowed(ctx.orgId))) throw new AppError("forbidden", DELEGATION_OFF);
  const u = await colleague(ctx.orgId, v.address);
  if (u.id === actorId) throw new AppError("invalid_input", DELEGATION_SELF);
  const db = getDb();
  const result = await db.transaction(async (tx) => {
    // One at a time per mailbox, so the limit holds when two are added at once.
    await tx.execute(sql`select id from mailboxes where id = ${ctx.mailboxId} for update`);
    const existing = await tx.query.mailboxAccess.findFirst({ where: and(eq(MA.mailboxId, ctx.mailboxId), eq(MA.userId, u.id)) });
    if (existing && existing.permission === "owner") throw new AppError("invalid_input", DELEGATION_SELF);
    if (existing && existing.grantedVia !== "owner") throw new AppError("conflict", DELEGATION_ADMIN_GIVEN);
    if (!existing) {
      const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(MA).where(and(eq(MA.mailboxId, ctx.mailboxId), eq(MA.grantedVia, "owner"))) as [{ n: number }];
      if (n >= MAX_DELEGATES) throw new AppError("invalid_input", `You can delegate your mailbox to at most ${MAX_DELEGATES} people`);
      await tx.insert(MA).values({ mailboxId: ctx.mailboxId, userId: u.id, ...access, grantedVia: "owner", grantedBy: actorId });
    } else {
      await tx.update(MA).set(access).where(and(eq(MA.mailboxId, ctx.mailboxId), eq(MA.userId, u.id)));
    }
    await audit({ orgId: ctx.orgId, actorUserId: actorId, action: existing ? "user.delegate_update" : "user.delegate_add", targetType: "mailbox", targetId: ctx.mailboxId,
      meta: { address: ctx.address, delegate: u.email, read: v.read, send: v.send } }, tx);
    return { existing: Boolean(existing), lostSend: Boolean(existing && permits(existing.permission, "send") && !permits(access.permission, "send")) };
  });
  if (result.lostSend) await dropDelegatedForwarding(db, u.id, [ctx.mailboxId]);
  const owner = await nameOf(actorId);
  await tell(u.id, result.existing ? `${owner} changed your access to their mailbox ${ctx.address}` : `${owner} gave you access to their mailbox ${ctx.address}`, `mailbox:${ctx.mailboxId}`);
  return { userId: u.id, name: u.name, email: u.email, read: v.read, send: v.send };
}

/** The owner-given row for this delegate, or a clear error (admin-given access is not the owner's to change). */
async function ownerGiven(ctx: MailboxContext, userId: string) {
  const row = await getDb().query.mailboxAccess.findFirst({ where: and(eq(MA.mailboxId, ctx.mailboxId), eq(MA.userId, userId), ne(MA.permission, "owner")) });
  if (!row) throw new AppError("not_found", "Member not found");
  if (row.grantedVia !== "owner") throw new AppError("forbidden", DELEGATION_ADMIN_GIVEN);
  return row;
}

export async function updateDelegate(ctx: MailboxContext, actorId: string, userId: string, raw: unknown) {
  await personalMailbox(ctx);
  const v = levelsSchema.parse(raw);
  const access = toAccess(v.read, v.send);
  if (!(await delegationAllowed(ctx.orgId))) throw new AppError("forbidden", DELEGATION_OFF);
  const row = await ownerGiven(ctx, userId);
  await getDb().update(MA).set(access).where(and(eq(MA.mailboxId, ctx.mailboxId), eq(MA.userId, userId), eq(MA.grantedVia, "owner")));
  if (permits(row.permission, "send") && !permits(access.permission, "send")) await dropDelegatedForwarding(getDb(), userId, [ctx.mailboxId]);
  await audit({ orgId: ctx.orgId, actorUserId: actorId, action: "user.delegate_update", targetType: "mailbox", targetId: ctx.mailboxId, meta: { address: ctx.address, userId, read: v.read, send: v.send } });
  await tell(userId, `${await nameOf(actorId)} changed your access to their mailbox ${ctx.address}`, `mailbox:${ctx.mailboxId}`);
}

/** Removing always works (also while delegation is turned off), and takes effect at once. */
export async function removeDelegate(ctx: MailboxContext, actorId: string, userId: string) {
  await personalMailbox(ctx);
  await ownerGiven(ctx, userId);
  await getDb().delete(MA).where(and(eq(MA.mailboxId, ctx.mailboxId), eq(MA.userId, userId), eq(MA.grantedVia, "owner")));
  await dropDelegatedForwarding(getDb(), userId, [ctx.mailboxId]);
  await audit({ orgId: ctx.orgId, actorUserId: actorId, action: "user.delegate_remove", targetType: "mailbox", targetId: ctx.mailboxId, meta: { address: ctx.address, userId } });
  await tell(userId, `${await nameOf(actorId)} removed your access to their mailbox ${ctx.address}`, null);
}

// ---------------------------------------------------------------- administrators (Admin → Shared mailboxes)

type OrgCtx = { orgId: string; userId: string };

export async function listOrgDelegations(ctx: OrgCtx) {
  const rows = await getDb().execute<{ mailboxId: string; address: string; ownerName: string | null; userId: string; name: string; email: string; status: string; permission: MailboxPermission; sendMode: string | null; createdAt: Date }>(sql`
    select ma.mailbox_id as "mailboxId", mb.address::text as address, ou.display_name as "ownerName", ma.user_id as "userId", du.display_name as name,
      du.email::text as email, du.status::text as status, ma.permission::text as permission, ma.send_mode as "sendMode", ma.created_at as "createdAt"
    from mailbox_access ma join mailboxes mb on mb.id = ma.mailbox_id join users du on du.id = ma.user_id
    left join mailbox_access oa on oa.mailbox_id = ma.mailbox_id and oa.permission = 'owner'
    left join users ou on ou.id = oa.user_id
    where ma.granted_via = 'owner' and mb.org_id = ${ctx.orgId}
    order by mb.address, du.display_name limit 2000`);
  return {
    allowUsers: await delegationAllowed(ctx.orgId),
    delegations: rows.rows.map((r) => ({
      mailboxId: r.mailboxId, address: r.address, ownerName: r.ownerName ?? r.address, userId: r.userId, name: r.name, email: r.email,
      active: r.status === "active", createdAt: r.createdAt, ...toLevels(r.permission, r.sendMode),
    })),
  };
}

export async function adminRevokeDelegation(ctx: OrgCtx, mailboxId: string, userId: string) {
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: and(eq(schema.mailboxes.id, mailboxId), eq(schema.mailboxes.orgId, ctx.orgId)), columns: { id: true, address: true } });
  if (!mb) throw new AppError("not_found", "Member not found");
  const rows = await db.delete(MA).where(and(eq(MA.mailboxId, mb.id), eq(MA.userId, userId), eq(MA.grantedVia, "owner"))).returning({ userId: MA.userId });
  if (!rows.length) throw new AppError("not_found", "Member not found");
  await dropDelegatedForwarding(db, userId, [mb.id]);
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.delegation.revoke", targetType: "mailbox", targetId: mb.id, meta: { address: mb.address, userId } });
  await tell(userId, `An administrator removed your access to the mailbox ${mb.address}`, null);
}

export async function setDelegationAllowed(ctx: OrgCtx, raw: unknown) {
  const { allowUsers } = z.object({ allowUsers: z.boolean() }).parse(raw);
  await getDb().transaction(async (tx) => {
    await lockOrgPolicies(tx, ctx.orgId);
    await setOrgPolicy(tx, ctx.orgId, "delegation", { allowUsers });
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.delegation.policy", targetType: "org", targetId: ctx.orgId, meta: { allowUsers } }, tx);
  });
  // Delegations are paused or resumed: everyone concerned sees their mailbox list change at once.
  const people = await getDb().selectDistinct({ userId: MA.userId }).from(MA).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, MA.mailboxId))
    .where(and(eq(MA.grantedVia, "owner"), eq(schema.mailboxes.orgId, ctx.orgId)));
  await Promise.all(people.map((p) => publish({ type: "access.changed", userId: p.userId })));
  return { allowUsers };
}

/** Mailboxes their owners delegated to this person, and whether each works right now (paused otherwise). */
export async function delegatedToMe(userId: string) {
  const rows = await getDb().select({
    mailboxId: MA.mailboxId, address: schema.mailboxes.address, permission: MA.permission, sendMode: MA.sendMode,
    ownerName: sql<string | null>`(select u.display_name from mailbox_access oa join users u on u.id = oa.user_id where oa.mailbox_id = "mailbox_access"."mailbox_id" and oa.permission = 'owner' limit 1)`,
    live: sql<boolean>`${delegationLive}`,
  }).from(MA).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, MA.mailboxId))
    .where(and(eq(MA.userId, userId), eq(MA.grantedVia, "owner"), sql`${schema.mailboxes.disabledAt} is null`)).orderBy(asc(schema.mailboxes.address));
  return rows.map((r) => ({ mailboxId: r.mailboxId, address: r.address, ownerName: r.ownerName ?? r.address, live: Boolean(r.live), ...toLevels(r.permission, r.sendMode) }));
}

/** The delegate gives the access back themselves. */
export async function leaveDelegation(userId: string, mailboxId: string) {
  const db = getDb();
  const rows = await db.delete(MA).where(and(eq(MA.mailboxId, mailboxId), eq(MA.userId, userId), eq(MA.grantedVia, "owner"))).returning({ mailboxId: MA.mailboxId });
  if (!rows.length) throw new AppError("not_found", "Mailbox not found");
  await dropDelegatedForwarding(db, userId, [mailboxId]);
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true, address: true } });
  await audit({ orgId: mb?.orgId ?? null, actorUserId: userId, action: "user.delegate_leave", targetType: "mailbox", targetId: mailboxId, meta: { address: mb?.address } });
  await publish({ type: "access.changed", userId });
}

// ---------------------------------------------------------------- routes
const uuidParam = z.string().uuid();

/** Settings → Delegation: the owner's delegates (owner only), and what others delegated to me. */
export function registerDelegationRoutes(route: RouteRegistrar) {
  const owner = (userId: string, mailboxId: string) => requireMailbox(userId, mailboxId, "admin");
  route("GET", "mailboxes/:mb/delegates", async ({ user, params }) => listDelegates(await owner(user.userId, params.mb!)));
  route("POST", "mailboxes/:mb/delegates", async ({ user, params, body }) => addDelegate(await owner(user.userId, params.mb!), user.userId, body));
  route("PATCH", "mailboxes/:mb/delegates/:uid", async ({ user, params, body }) => { await updateDelegate(await owner(user.userId, params.mb!), user.userId, uuidParam.parse(params.uid), body); return { ok: true }; });
  route("DELETE", "mailboxes/:mb/delegates/:uid", async ({ user, params }) => { await removeDelegate(await owner(user.userId, params.mb!), user.userId, uuidParam.parse(params.uid)); return { ok: true }; });
  route("GET", "me/delegated-to-me", async ({ user }) => delegatedToMe(user.userId));
  route("DELETE", "me/delegated-to-me/:mb", async ({ user, params }) => { await leaveDelegation(user.userId, uuidParam.parse(params.mb)); return { ok: true }; });
}

/** Admin → Shared mailboxes → Mailbox delegation (the "shared" admin permission; admin/roles.ts). */
export function registerAdminDelegationRoutes(route: RouteRegistrar, adminCtx: (userId: string) => Promise<OrgCtx>) {
  route("GET", "admin/delegations", async ({ user }) => listOrgDelegations(await adminCtx(user.userId)));
  route("PUT", "admin/delegations/settings", async ({ user, body }) => setDelegationAllowed(await adminCtx(user.userId), body));
  route("DELETE", "admin/delegations/:mb/:uid", async ({ user, params }) => { await adminRevokeDelegation(await adminCtx(user.userId), uuidParam.parse(params.mb), uuidParam.parse(params.uid)); return { ok: true }; });
}
