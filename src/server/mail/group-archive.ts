/**
 * Group archive: an admin can have a group keep every message sent to it, so members
 * (including people who join later) can read the whole history in Mail.
 *
 * - The archive is a mailbox of kind "group" with an unroutable address
 *   (archive+<group id>@groups.invalid): mail can't be sent to it directly, only the
 *   group's delivery adds to it (ingest.ts). Copies arrive marked read.
 * - Access is computed, not stored: everyone whose own mailbox is a member of the
 *   group, directly or through groups inside it, may read the archive (read only).
 *   So membership changes from the console, SCIM or directory sync apply at once.
 * - Turning the archive off disables its mailbox (nothing is deleted; turning it on
 *   again restores it). Deleting the group does the same; retention and eDiscovery
 *   still see the mail.
 */
import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { createMailbox } from "../org/provisioning";
import type { AdminCtx } from "../admin/admin";

export const archiveAddress = (groupId: string) => `archive+${groupId}@groups.invalid`;

/** Groups the person belongs to through their own mailbox, directly or via nested groups. */
export const memberGroupsSql = (userId: string) => sql`
  with recursive mine(group_id) as (
    select gm.group_id from mail_group_members gm
      join mailbox_access ma on ma.mailbox_id = gm.mailbox_id and ma.permission = 'owner'
      join mailboxes own on own.id = gm.mailbox_id and own.disabled_at is null
      where ma.user_id = ${userId}
    union
    select n.group_id from mail_group_nested n join mine on n.member_group_id = mine.group_id
  )`;

/** Archive mailboxes the person may read. */
export async function archiveMailboxIdsFor(userId: string): Promise<string[]> {
  const res = await getDb().execute<{ id: string }>(sql`${memberGroupsSql(userId)}
    select distinct g.archive_mailbox_id as id from mail_groups g
      join mailboxes a on a.id = g.archive_mailbox_id and a.disabled_at is null
      where g.id in (select group_id from mine)`);
  return res.rows.map((r) => r.id);
}

export async function canReadArchive(userId: string, mailboxId: string): Promise<boolean> {
  return (await archiveMailboxIdsFor(userId)).includes(mailboxId);
}

/** The active archive of a group, if it keeps one. */
export async function activeArchiveOf(groupId: string): Promise<string | null> {
  const rows = await getDb().select({ id: schema.mailboxes.id }).from(schema.mailGroups)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailGroups.archiveMailboxId))
    .where(and(eq(schema.mailGroups.id, groupId), sql`${schema.mailboxes.disabledAt} is null`)).limit(1);
  return rows[0]?.id ?? null;
}

export async function setGroupArchive(ctx: AdminCtx, groupId: string, enabled: boolean) {
  const db = getDb();
  const g = await db.query.mailGroups.findFirst({ where: and(eq(schema.mailGroups.id, groupId), eq(schema.mailGroups.orgId, ctx.orgId)) });
  if (!g) throw notFound("Group");
  const existing = g.archiveMailboxId ? await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, g.archiveMailboxId) }) : null;
  if (enabled) {
    if (existing) await db.update(schema.mailboxes).set({ disabledAt: null, displayName: `${g.name} (group archive)` }).where(eq(schema.mailboxes.id, existing.id));
    else {
      const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) });
      if (!org) throw new AppError("internal", "Organization not found");
      await db.transaction(async (tx) => {
        const mb = await createMailbox(tx, { orgId: ctx.orgId, domainId: null, address: archiveAddress(g.id), displayName: `${g.name} (group archive)`, kind: "group", quotaBytes: org.defaultQuotaBytes });
        await tx.update(schema.mailGroups).set({ archiveMailboxId: mb.id }).where(eq(schema.mailGroups.id, g.id));
      });
    }
  } else if (existing && !existing.disabledAt) {
    await db.update(schema.mailboxes).set({ disabledAt: new Date() }).where(eq(schema.mailboxes.id, existing.id));
  }
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: enabled ? "admin.group.archive_on" : "admin.group.archive_off", targetType: "group", targetId: g.id, meta: { address: g.address } });
  return { archive: enabled };
}

/** Before a group is deleted: its archive stops (kept for retention and eDiscovery). */
export async function closeArchive(groupId: string) {
  const db = getDb();
  const g = await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, groupId), columns: { archiveMailboxId: true } });
  if (g?.archiveMailboxId) await db.update(schema.mailboxes).set({ disabledAt: new Date() }).where(and(eq(schema.mailboxes.id, g.archiveMailboxId), sql`${schema.mailboxes.disabledAt} is null`));
}
