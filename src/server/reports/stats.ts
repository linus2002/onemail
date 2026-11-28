/**
 * Daily mail counters for admin reports. Written by the mail pipeline (ingest,
 * send job, bounces) so the numbers survive later message deletion.
 * Failures are logged and never interrupt mail flow.
 */
import { sql } from "drizzle-orm";
import { getDb } from "../db";

export type StatMetric = "received" | "spam" | "quarantined" | "rejected" | "sent" | "external_recipients" | "bounced";

export async function recordStat(orgId: string | null | undefined, mailboxId: string | null | undefined, metric: StatMetric, n = 1) {
  if (!orgId || n <= 0) return;
  try {
    await getDb().execute(sql`
      insert into mail_stats_daily (org_id, day, metric, mailbox_id, count)
      values (${orgId}, to_char(now() at time zone 'utc', 'YYYY-MM-DD'), ${metric}, ${mailboxId ?? null}, ${n})
      on conflict (org_id, day, metric, (coalesce(mailbox_id, '00000000-0000-0000-0000-000000000000'::uuid)))
      do update set count = mail_stats_daily.count + excluded.count`);
  } catch (err) {
    console.error("[stats] could not record", metric, err);
  }
}
