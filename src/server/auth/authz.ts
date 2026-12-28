/**
 * Permission and authorization engine. All mailbox data access goes through
 * requireMailbox(); every subsequent query is then scoped by mailboxId.
 */
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";

export type MailboxPermission = "owner" | "read" | "write" | "delegate";
export type Capability = "read" | "write" | "send" | "admin";

const GRANTS: Record<MailboxPermission, Capability[]> = {
  owner: ["read", "write", "send", "admin"],
  delegate: ["read", "write", "send"],
  write: ["read", "write"],
  read: ["read"],
};

export function permits(permission: MailboxPermission, cap: Capability): boolean {
  return GRANTS[permission].includes(cap);
}

export interface MailboxContext {
  mailboxId: string;
  orgId: string;
  address: string;
  displayName: string;
  permission: MailboxPermission;
}

/**
 * Access the mailbox's owner gave (Settings → Delegation, mail/delegation.ts) counts only while the owner and the
 * delegate are both active in the mailbox's organization and the organization lets people delegate their mailbox;
 * otherwise it is paused (kept, but opens nothing). Administrator-given access is unaffected. For queries over
 * mailbox_access joined to mailboxes (both under their own names).
 */
export const delegationLive = sql`("mailbox_access"."granted_via" <> 'owner' or (
  exists (select 1 from mailbox_access oa join users ou on ou.id = oa.user_id
    join org_members om on om.user_id = oa.user_id and om.org_id = "mailboxes"."org_id" and om.status = 'active'
    where oa.mailbox_id = "mailbox_access"."mailbox_id" and oa.permission = 'owner' and ou.status = 'active')
  and exists (select 1 from users du join org_members dm on dm.user_id = du.id and dm.org_id = "mailboxes"."org_id" and dm.status = 'active'
    where du.id = "mailbox_access"."user_id" and du.status = 'active')
  and coalesce((select o.policies #>> '{delegation,allowUsers}' from organizations o where o.id = "mailboxes"."org_id"), 'true') <> 'false'))`;

/** This person's permission on the mailbox as it counts now (delegationLive), or null. Not group archives. */
export async function livePermission(userId: string, mailboxId: string): Promise<MailboxPermission | null> {
  const rows = await getDb().select({ permission: schema.mailboxAccess.permission }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.mailboxId, mailboxId), delegationLive)).limit(1);
  return rows[0]?.permission ?? null;
}

export async function requireMailbox(userId: string, mailboxId: string, cap: Capability): Promise<MailboxContext> {
  const rows = await getDb().select({
    mailboxId: schema.mailboxes.id, orgId: schema.mailboxes.orgId, address: schema.mailboxes.address,
    displayName: schema.mailboxes.displayName, permission: schema.mailboxAccess.permission, disabledAt: schema.mailboxes.disabledAt,
  }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.mailboxId, mailboxId), delegationLive))
    .limit(1);
  const r = rows[0] ?? await groupArchiveAccess(userId, mailboxId);
  // Same response for "doesn't exist" and "not yours" so mailbox ids cannot be probed.
  if (!r || r.disabledAt) throw new AppError("not_found", "Mailbox not found");
  if (!permits(r.permission, cap)) throw new AppError("forbidden", "You do not have permission for this action on this mailbox");
  return { mailboxId: r.mailboxId, orgId: r.orgId, address: r.address, displayName: r.displayName, permission: r.permission };
}

/** Group archives (mail/group-archive.ts): read access for the group's members, computed from membership. */
async function groupArchiveAccess(userId: string, mailboxId: string) {
  const mb = await getDb().query.mailboxes.findFirst({ where: and(eq(schema.mailboxes.id, mailboxId), eq(schema.mailboxes.kind, "group")) });
  if (!mb || mb.disabledAt) return undefined;
  const { canReadArchive } = await import("../mail/group-archive");
  if (!(await canReadArchive(userId, mailboxId))) return undefined;
  return { mailboxId: mb.id, orgId: mb.orgId, address: mb.address, displayName: mb.displayName, permission: "read" as const, disabledAt: mb.disabledAt };
}

const mailboxColumns = {
  id: schema.mailboxes.id, address: schema.mailboxes.address, displayName: schema.mailboxes.displayName,
  kind: schema.mailboxes.kind, orgId: schema.mailboxes.orgId,
  quotaBytes: schema.mailboxes.quotaBytes, usedBytes: schema.mailboxes.usedBytes,
  // Qualified by hand: drizzle leaves single-table selects unqualified, and "id" would be ambiguous in the subqueries.
  unread: sql<number>`(select count(*)::int from messages m join folders f on f.id = m.folder_id where m.mailbox_id = "mailboxes"."id" and f.kind = 'inbox' and m.is_read = false)`,
  aliases: sql<string[]>`coalesce((select array_agg(al.address::text order by al.address) from mailbox_aliases al where al.mailbox_id = "mailboxes"."id"), '{}')`,
};

export async function listAccessibleMailboxes(userId: string) {
  const { archiveMailboxIdsFor } = await import("../mail/group-archive");
  const archiveIds = await archiveMailboxIdsFor(userId);
  const archives = archiveIds.length
    ? (await getDb().select(mailboxColumns).from(schema.mailboxes).where(and(inArray(schema.mailboxes.id, archiveIds), sql`${schema.mailboxes.disabledAt} is null`)).orderBy(schema.mailboxes.displayName))
      .map((m) => ({ ...m, permission: "read" as MailboxPermission }))
    : [];
  const own = await getDb().select({
    id: schema.mailboxes.id, address: schema.mailboxes.address, displayName: schema.mailboxes.displayName,
    kind: schema.mailboxes.kind, permission: schema.mailboxAccess.permission, orgId: schema.mailboxes.orgId,
    quotaBytes: schema.mailboxes.quotaBytes, usedBytes: schema.mailboxes.usedBytes,
    unread: sql<number>`(select count(*)::int from messages m join folders f on f.id = m.folder_id where m.mailbox_id = ${schema.mailboxes.id} and f.kind = 'inbox' and m.is_read = false)`,
    aliases: sql<string[]>`coalesce((select array_agg(al.address::text order by al.address) from mailbox_aliases al where al.mailbox_id = ${schema.mailboxes.id}), '{}')`,
  }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), sql`${schema.mailboxes.disabledAt} is null`, delegationLive))
    // Own mailbox first, then shared ones by name, then group archives.
    .orderBy(sql`${schema.mailboxAccess.permission} <> 'owner'`, schema.mailboxes.displayName);
  return [...own, ...archives.filter((a) => !own.some((o) => o.id === a.id))];
}

export type OrgRole = "super_admin" | "admin" | "user";

export async function requireOrgRole(userId: string, orgId: string, roles: OrgRole[]) {
  const m = await getDb().query.orgMembers.findFirst({
    where: and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.orgId, orgId), inArray(schema.orgMembers.role, roles), eq(schema.orgMembers.status, "active")),
  });
  if (!m) throw new AppError("forbidden", "Administrator privileges are required");
  return m;
}

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
/**
 * Someone lost access to mailboxes that aren't theirs (removed from a shared mailbox, or their account was deleted):
 * mail must stop leaving those mailboxes on their behalf. Removes the forwarding addresses they added and turns off
 * the filters they saved that send mail out (forward, auto-reply, auto Cc/Bcc).
 */
export async function dropDelegatedForwarding(db: Tx | ReturnType<typeof getDb>, userId: string, mailboxIds: string[]) {
  if (!mailboxIds.length) return;
  const F = schema.forwardingAddresses;
  await db.delete(F).where(and(eq(F.createdBy, userId), inArray(F.mailboxId, mailboxIds)));
  // Nothing confirmed left to forward to: forwarding off, so "Trash after forwarding" can't silently bin mail.
  await db.update(schema.mailboxes).set({ forwardEnabled: false }).where(and(inArray(schema.mailboxes.id, mailboxIds), eq(schema.mailboxes.forwardEnabled, true),
    sql`not exists (select 1 from forwarding_addresses f where f.mailbox_id = ${schema.mailboxes.id} and f.verified_at is not null)`));
  const sends = sql`(${schema.filters.actions} @> '[{"type":"forward"}]'::jsonb or ${schema.filters.actions} @> '[{"type":"auto_reply"}]'::jsonb
    or ${schema.filters.actions} @> '[{"type":"auto_cc"}]'::jsonb or ${schema.filters.actions} @> '[{"type":"auto_bcc"}]'::jsonb)`;
  await db.update(schema.filters).set({ enabled: false }).where(and(eq(schema.filters.createdBy, userId), inArray(schema.filters.mailboxId, mailboxIds), sends));
  // An automatic reply they last set up there answers on the mailbox's behalf too.
  await db.update(schema.vacationResponders).set({ enabled: false, updatedAt: new Date() })
    .where(and(eq(schema.vacationResponders.updatedBy, userId), inArray(schema.vacationResponders.mailboxId, mailboxIds), eq(schema.vacationResponders.enabled, true)));
}

/**
 * Suspended (by an administrator, SCIM or the directory): the same as losing access to every mailbox that isn't
 * their own, as far as mail leaving on their behalf goes. Their own mailbox's settings stay, for whoever decides
 * what happens to it. Forwarding and filters made before these were recorded (created_by empty) can't be traced to
 * anyone and are left alone.
 */
export async function dropDelegatedForwardingForUser(db: Tx | ReturnType<typeof getDb>, userId: string) {
  const rows = await db.select({ id: schema.mailboxAccess.mailboxId }).from(schema.mailboxAccess)
    .where(and(eq(schema.mailboxAccess.userId, userId), ne(schema.mailboxAccess.permission, "owner")));
  await dropDelegatedForwarding(db, userId, rows.map((r) => r.id));
}
