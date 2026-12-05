/**
 * Retention engine.
 *
 *  - Minimum retention (organizations.policies.retention.minimumDays): mail
 *    younger than this cannot be permanently deleted by anyone (delete
 *    forever, emptying Trash/Spam, Trash auto-cleanup, retention rules).
 *  - Legal hold (mailboxes.legal_hold_at): nothing in the mailbox can be
 *    permanently deleted while the hold is on.
 *  - Retention rules (retention_policies): permanently delete mail older than
 *    N days in chosen folder kinds, for everyone or selected mailboxes. Run by
 *    the hourly maintenance job, or on demand from the admin console.
 */
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { publish } from "../platform/realtime";
import { releaseBlobs } from "../platform/blob-gc";

export const RETENTION_FOLDERS = ["inbox", "sent", "archive", "custom", "spam", "trash"] as const;
export type RetentionFolder = (typeof RETENTION_FOLDERS)[number];

export const retentionSettingsSchema = z.object({
  minimumDays: z.number().int().min(1).max(3650).nullable().default(null),
  /** Keep copies of permanently deleted mail this many days (eDiscovery → Preserved mail); null = off. */
  preserveDeletedDays: z.number().int().min(1).max(3650).nullable().default(null),
});
export type RetentionSettings = z.output<typeof retentionSettingsSchema>;

export function parseRetention(raw: unknown): RetentionSettings {
  const r = retentionSettingsSchema.safeParse(raw ?? {});
  return r.success ? r.data : { minimumDays: null, preserveDeletedDays: null };
}

export async function retentionForOrg(orgId: string): Promise<RetentionSettings> {
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) });
  return parseRetention((org?.policies as { retention?: unknown } | undefined)?.retention);
}

/** What protects a mailbox's mail from permanent deletion. */
export async function protectionFor(mailboxId: string): Promise<{ hold: boolean; minimumDays: number | null }> {
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  if (!mb) return { hold: false, minimumDays: null };
  return { hold: Boolean(mb.legalHoldAt), minimumDays: (await retentionForOrg(mb.orgId)).minimumDays };
}

export const isProtected = (p: { hold: boolean; minimumDays: number | null }, receivedAt: Date) =>
  p.hold || (p.minimumDays !== null && Date.now() - receivedAt.getTime() < p.minimumDays * 86400_000);

/** Throws a clear error when any of the messages may not be permanently deleted yet. */
export function assertDeletable(p: { hold: boolean; minimumDays: number | null }, receivedDates: Date[]) {
  if (p.hold) throw new AppError("forbidden", "This mailbox is on legal hold, so messages cannot be permanently deleted");
  const n = receivedDates.filter((d) => isProtected(p, d)).length;
  if (n) {
    throw new AppError("forbidden", `Your organization keeps mail for ${p.minimumDays} days, so ${n === receivedDates.length ? (n === 1 ? "this message" : "these messages") : `${n} of these messages`} cannot be permanently deleted yet`);
  }
}

/** SQL condition (on a `messages` row aliased as given) that excludes protected mail. */
export const notProtectedSql = (alias: string) => sql.raw(`
  not exists (select 1 from mailboxes hold_mb where hold_mb.id = ${alias}.mailbox_id and hold_mb.legal_hold_at is not null)
  and ${alias}.received_at < now() - make_interval(days => coalesce((
    select (o.policies->'retention'->>'minimumDays')::int from mailboxes rmb join organizations o on o.id = rmb.org_id where rmb.id = ${alias}.mailbox_id
  ), 0))`);

// ================================================================ rules
type PolicyRow = typeof schema.retentionPolicies.$inferSelect;

/**
 * A rule's optional filters. Within each filter any entry matches (any of the tags, any of the senders);
 * when both are set, mail must match both. Senders: "name@example.com" exactly, or "example.com" /
 * "@example.com" for everyone at that domain and its subdomains.
 */
export function filterSql(p: Pick<PolicyRow, "tagNames" | "senders">) {
  const parts = [];
  const tags = (p.tagNames ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  // Each value is its own query parameter (never spliced into SQL text).
  const list = (values: string[]) => sql`array[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  if (tags.length) parts.push(sql`and exists (select 1 from message_tags mt join tags t on t.id = mt.tag_id where mt.message_id = msg.id and lower(t.name) = any(${list(tags)}))`);
  const exact: string[] = [], domains: string[] = [];
  for (const raw of p.senders ?? []) {
    const v = raw.trim().toLowerCase().replace(/^@/, "");
    if (!v) continue;
    (v.includes("@") ? exact : domains).push(v);
  }
  if (exact.length || domains.length) {
    const conds = [
      ...(exact.length ? [sql`lower(msg.from_address::text) = any(${list(exact)})`] : []),
      // The domain itself, or any subdomain (compared as a suffix, no LIKE wildcards involved).
      ...domains.map((d) => sql`(split_part(lower(msg.from_address::text), '@', 2) = ${d} or right(split_part(lower(msg.from_address::text), '@', 2), ${d.length + 1}) = ${`.${d}`})`),
    ];
    parts.push(sql`and (${sql.join(conds, sql` or `)})`);
  }
  return sql.join(parts, sql` `);
}

/** Messages matched by a rule (ids, oldest first), honouring holds and minimum retention. */
function matchSql(p: PolicyRow, minimumDays: number | null, limit?: number) {
  const days = Math.max(p.days, minimumDays ?? 0);
  return sql`
    select msg.id from messages msg
      join folders f on f.id = msg.folder_id
      join mailboxes mb on mb.id = msg.mailbox_id
    where mb.org_id = ${p.orgId} and mb.kind = 'user' and mb.legal_hold_at is null
      and f.kind::text = any(${`{${p.folderKinds.join(",")}}`}::text[])
      and msg.received_at < now() - make_interval(days => ${days})
      and (${p.appliesToAll} or msg.mailbox_id in (select mailbox_id from retention_policy_members where policy_id = ${p.id}))
      ${filterSql(p)}
    order by msg.received_at
    ${limit ? sql`limit ${limit}` : sql``}`;
}

export async function previewPolicy(p: PolicyRow): Promise<number> {
  const { minimumDays } = await retentionForOrg(p.orgId);
  const { rows } = await getDb().execute(sql`select count(*)::int as n from (${matchSql(p, minimumDays)}) x`);
  return Number((rows[0] as { n: number } | undefined)?.n ?? 0);
}

const BATCH = 2000;
const MAX_BATCHES = 50;

/** Apply one rule now; returns how many messages were permanently deleted. */
export async function applyPolicy(p: PolicyRow): Promise<number> {
  const db = getDb();
  const { minimumDays } = await retentionForOrg(p.orgId);
  let total = 0;
  const touched = new Set<string>();
  for (let i = 0; i < MAX_BATCHES; i++) {
    const { rows } = await db.execute(sql`
      with doomed as (
        delete from messages where id in (${matchSql(p, minimumDays, BATCH)})
        returning id, mailbox_id, size_bytes, raw_blob_key),
      freed as (
        update mailboxes mb set used_bytes = greatest(0, mb.used_bytes - d.total)
        from (select mailbox_id, sum(size_bytes) total from doomed group by mailbox_id) d where mb.id = d.mailbox_id
        returning mb.id),
      blobs as (
        select raw_blob_key as k from doomed where raw_blob_key is not null
        union select a.blob_key from attachments a where a.message_id in (select id from doomed))
      select (select count(*)::int from doomed) as n, (select coalesce(json_agg(id), '[]'::json) from freed) as mailboxes,
        (select coalesce(json_agg(k), '[]'::json) from blobs) as blobs`);
    const row = rows[0] as { n: number; mailboxes: string[]; blobs: string[] } | undefined;
    const n = Number(row?.n ?? 0);
    for (const id of row?.mailboxes ?? []) touched.add(id);
    // Their stored bytes go too, unless another copy (another mailbox, preserved mail ...) still uses them.
    await releaseBlobs(row?.blobs ?? []);
    total += n;
    if (n < BATCH) break;
  }
  await db.update(schema.retentionPolicies).set({ lastRunAt: new Date(), lastDeleted: total }).where(eq(schema.retentionPolicies.id, p.id));
  if (total) {
    await audit({ orgId: p.orgId, action: "retention.purge", targetType: "retention_policy", targetId: p.id, meta: { name: p.name, deleted: total } });
    for (const mailboxId of touched) await publish({ type: "mail.changed", mailboxId });
  }
  return total;
}

/** Run every enabled rule (optionally for one organization). */
export async function runRetention(orgId?: string): Promise<number> {
  const rules = await getDb().select().from(schema.retentionPolicies)
    .where(and(eq(schema.retentionPolicies.enabled, true), orgId ? eq(schema.retentionPolicies.orgId, orgId) : undefined));
  let total = 0;
  for (const r of rules) total += await applyPolicy(r);
  return total;
}
