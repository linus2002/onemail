/**
 * Policies per group (Admin → Groups → a group's Policies). A group can give its members:
 *  - a mail policy, for members without a policy assigned to them personally. A member of several
 *    such groups gets the policy listed first under Mail policies (the oldest);
 *  - required two-factor, even when the organization doesn't require it for everyone;
 *  - a spam threshold for their incoming mail; in several groups, the strictest (lowest) applies.
 * Membership is direct: members of a group inside a group don't inherit these.
 */
import { sql } from "drizzle-orm";
import { getDb } from "../db";

/** The mail policy a mailbox gets from its groups, or null. */
export async function groupPolicyId(mailboxId: string): Promise<string | null> {
  const { rows } = await getDb().execute(sql`
    select g.policy_id from mail_group_members gm join mail_groups g on g.id = gm.group_id join mail_policies p on p.id = g.policy_id
    where gm.mailbox_id = ${mailboxId} order by p.created_at, p.id limit 1`);
  return (rows[0] as { policy_id: string } | undefined)?.policy_id ?? null;
}

/** The strictest spam threshold among the mailbox's groups, or null. */
export async function groupSpamThreshold(mailboxId: string): Promise<number | null> {
  const { rows } = await getDb().execute(sql`
    select min(g.spam_threshold)::float8 as t from mail_group_members gm join mail_groups g on g.id = gm.group_id
    where gm.mailbox_id = ${mailboxId} and g.spam_threshold is not null`);
  const t = (rows[0] as { t: number | null } | undefined)?.t;
  return t === null || t === undefined ? null : Number(t);
}

/** SQL (on a users row) that is true when one of the person's own mailboxes is in a group requiring two-factor. */
export const groupRequiresMfaSql = (userIdColumn: unknown) => sql<boolean>`exists (
  select 1 from mailbox_access ma join mail_group_members gm on gm.mailbox_id = ma.mailbox_id join mail_groups g on g.id = gm.group_id
  where ma.user_id = ${userIdColumn} and ma.permission = 'owner' and g.require_mfa)`;

export async function groupRequiresMfa(userId: string): Promise<boolean> {
  const { rows } = await getDb().execute(sql`select ${groupRequiresMfaSql(sql`${userId}::uuid`)} as r`);
  return Boolean((rows[0] as { r: boolean } | undefined)?.r);
}
