/**
 * Storage view: what uses a mailbox's space, and the true total.
 *
 * mailboxes.used_bytes is a running counter that quota checks read on every
 * delivery. Paths that create or remove mail keep it up to date; should it
 * still drift, the view recomputes the real total from the messages and
 * corrects the counter when they differ, and maintenance does the same for
 * every mailbox once an hour.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { notFound } from "../platform/errors";

const M = schema.messages;
const HIDDEN = new Set(["outbox"]);

export async function storageOverview(mailboxId: string) {
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  if (!mb) throw notFound("Mailbox");

  const [folders, totals, large, ages, senders, atts] = await Promise.all([
    db.select({ id: schema.folders.id, name: schema.folders.name, kind: schema.folders.kind, parentId: schema.folders.parentId,
      count: sql<number>`count(${M.id})::int`, bytes: sql<number>`coalesce(sum(${M.sizeBytes}), 0)::float8` })
      .from(schema.folders).leftJoin(M, eq(M.folderId, schema.folders.id)).where(eq(schema.folders.mailboxId, mailboxId))
      .groupBy(schema.folders.id).orderBy(desc(sql`coalesce(sum(${M.sizeBytes}), 0)`)),
    db.select({ count: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${M.sizeBytes}), 0)::float8` }).from(M).where(eq(M.mailboxId, mailboxId)),
    db.select({ id: M.id, subject: M.subject, fromName: M.fromName, fromAddress: M.fromAddress, receivedAt: M.receivedAt, sizeBytes: M.sizeBytes, hasAttachments: M.hasAttachments, folderId: M.folderId })
      .from(M).where(eq(M.mailboxId, mailboxId)).orderBy(desc(M.sizeBytes)).limit(25),
    db.execute<{ bucket: string; count: number; bytes: number }>(sql`
      select case when received_at > now() - interval '30 days' then 'month' when received_at > now() - interval '180 days' then 'half'
                  when received_at > now() - interval '365 days' then 'year' when received_at > now() - interval '730 days' then 'two' else 'older' end as bucket,
             count(*)::int as count, coalesce(sum(size_bytes), 0)::float8 as bytes
      from messages where mailbox_id = ${mailboxId} group by 1`),
    db.select({ address: M.fromAddress, count: sql<number>`count(*)::int`, bytes: sql<number>`sum(${M.sizeBytes})::float8` })
      .from(M).where(and(eq(M.mailboxId, mailboxId), sql`${M.direction} = 'inbound'`, sql`${M.fromAddress} is not null`))
      .groupBy(M.fromAddress).orderBy(desc(sql`sum(${M.sizeBytes})`)).limit(10),
    db.select({ count: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${schema.attachments.sizeBytes}), 0)::float8` })
      .from(schema.attachments).innerJoin(M, eq(M.id, schema.attachments.messageId)).where(and(eq(M.mailboxId, mailboxId), eq(schema.attachments.isInline, false))),
  ]);

  // Correct a drifted counter so quota checks use the real figure.
  const actual = Math.round(totals[0]?.bytes ?? 0);
  if (actual !== mb.usedBytes) await reconcileMailbox(mailboxId);

  const order = ["month", "half", "year", "two", "older"];
  const folderName = new Map(folders.map((f) => [f.id, f.name]));
  return {
    quotaBytes: mb.quotaBytes, usedBytes: actual, messages: totals[0]?.count ?? 0,
    folders: folders.filter((f) => !HIDDEN.has(f.kind)).map((f) => ({ ...f, bytes: Math.round(f.bytes) })),
    largest: large.map((r) => ({ ...r, folderName: folderName.get(r.folderId) ?? "" })),
    byAge: order.map((b) => { const r = ages.rows.find((x) => x.bucket === b); return { bucket: b, count: r?.count ?? 0, bytes: Math.round(r?.bytes ?? 0) }; }),
    topSenders: senders.map((s) => ({ address: s.address!, count: s.count, bytes: Math.round(s.bytes) })),
    attachments: { count: atts[0]?.count ?? 0, bytes: Math.round(atts[0]?.bytes ?? 0) },
  };
}

/**
 * The correction is applied as a difference: the total and the counter it is compared with are read together (one
 * statement), and the counter is changed by what they differ by. A delivery that commits meanwhile has added to the
 * counter but isn't in that total, so writing the total itself would lose its increment.
 */
async function reconcileMailbox(mailboxId: string) {
  await getDb().execute(sql`
    update mailboxes mb set used_bytes = greatest(0, mb.used_bytes + (t.total - t.seen))
    from (select b.id, b.used_bytes as seen, coalesce((select sum(size_bytes) from messages m where m.mailbox_id = b.id), 0)::bigint as total
          from mailboxes b where b.id = ${mailboxId}) t
    where mb.id = t.id and t.seen <> t.total`);
}

/** Maintenance: bring every mailbox's counter in line with its messages. Returns how many were corrected. */
export async function reconcileUsage(): Promise<number> {
  const r = await getDb().execute(sql`
    update mailboxes mb set used_bytes = greatest(0, mb.used_bytes + (t.total - t.seen))
    from (select b.id, b.used_bytes as seen, coalesce((select sum(size_bytes) from messages m where m.mailbox_id = b.id), 0)::bigint as total from mailboxes b) t
    where mb.id = t.id and t.seen <> t.total`);
  return r.rowCount ?? 0;
}
