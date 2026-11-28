/**
 * Permission and authorization engine. All mailbox data access goes through
 * requireMailbox(); every subsequent query is then scoped by mailboxId.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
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

export async function requireMailbox(userId: string, mailboxId: string, cap: Capability): Promise<MailboxContext> {
  const rows = await getDb().select({
    mailboxId: schema.mailboxes.id, orgId: schema.mailboxes.orgId, address: schema.mailboxes.address,
    displayName: schema.mailboxes.displayName, permission: schema.mailboxAccess.permission, disabledAt: schema.mailboxes.disabledAt,
  }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.mailboxId, mailboxId)))
    .limit(1);
  const r = rows[0];
  // Same response for "doesn't exist" and "not yours" so mailbox ids cannot be probed.
  if (!r || r.disabledAt) throw new AppError("not_found", "Mailbox not found");
  if (!permits(r.permission, cap)) throw new AppError("forbidden", "You do not have permission for this action on this mailbox");
  return { mailboxId: r.mailboxId, orgId: r.orgId, address: r.address, displayName: r.displayName, permission: r.permission };
}

export async function listAccessibleMailboxes(userId: string) {
  return getDb().select({
    id: schema.mailboxes.id, address: schema.mailboxes.address, displayName: schema.mailboxes.displayName,
    kind: schema.mailboxes.kind, permission: schema.mailboxAccess.permission, orgId: schema.mailboxes.orgId,
    quotaBytes: schema.mailboxes.quotaBytes, usedBytes: schema.mailboxes.usedBytes,
    unread: sql<number>`(select count(*)::int from messages m join folders f on f.id = m.folder_id where m.mailbox_id = ${schema.mailboxes.id} and f.kind = 'inbox' and m.is_read = false)`,
    aliases: sql<string[]>`coalesce((select array_agg(al.address::text order by al.address) from mailbox_aliases al where al.mailbox_id = ${schema.mailboxes.id}), '{}')`,
  }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), sql`${schema.mailboxes.disabledAt} is null`))
    // Own mailbox first, then shared ones by name.
    .orderBy(sql`${schema.mailboxAccess.permission} <> 'owner'`, schema.mailboxes.displayName);
}

export type OrgRole = "super_admin" | "admin" | "user";

export async function requireOrgRole(userId: string, orgId: string, roles: OrgRole[]) {
  const m = await getDb().query.orgMembers.findFirst({
    where: and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.orgId, orgId), inArray(schema.orgMembers.role, roles), eq(schema.orgMembers.status, "active")),
  });
  if (!m) throw new AppError("forbidden", "Administrator privileges are required");
  return m;
}
