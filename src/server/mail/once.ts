/**
 * Once-only side effects of handling a message (table mail_once, migration 0096). Handling a message again is
 * normal: an SMTP client resends it after a temporary failure for any recipient, and jobs are retried after a
 * crash. Deliveries dedupe on their own (ingest.ts), but relaying a group's mail outside, holding it for moderators,
 * a stream post, a stored report, a journal report and a system message's Sent copy would happen twice.
 * Each claims a key first; the first claim wins.
 */
import crypto from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb, type DBOrTx } from "../db";

const hashKey = (key: string) => crypto.createHash("sha256").update(key).digest("base64url");

/**
 * True the first time this key is claimed (in `tx`, the claim commits or rolls back with it). `ref` is kept with the
 * claim (what the side effect produced, e.g. the message a send key sent), for onceRef.
 */
export async function claimOnce(key: string, tx?: DBOrTx, ref?: string): Promise<boolean> {
  const r = await (tx ?? getDb()).execute(sql`insert into mail_once (key, ref) values (${hashKey(key)}, ${ref ?? null}) on conflict do nothing returning key`);
  return r.rows.length > 0;
}

/** What a claim kept (claimOnce's `ref`): undefined when the key isn't claimed, null when it kept nothing. */
export async function onceRef(key: string, tx?: DBOrTx): Promise<string | null | undefined> {
  const r = await (tx ?? getDb()).execute(sql`select ref from mail_once where key = ${hashKey(key)}`);
  return r.rows.length ? ((r.rows[0] as { ref: string | null }).ref ?? null) : undefined;
}

/** Whether this key was claimed already (without claiming it). */
export async function claimedOnce(key: string, tx?: DBOrTx): Promise<boolean> {
  const r = await (tx ?? getDb()).execute(sql`select 1 from mail_once where key = ${hashKey(key)}`);
  return r.rows.length > 0;
}

/** Gives a claim back, when the side effect it stood for didn't happen after all (so a retry can do it). */
export async function releaseOnce(key: string, tx?: DBOrTx): Promise<void> {
  await (tx ?? getDb()).execute(sql`delete from mail_once where key = ${hashKey(key)}`);
}

/** Maintenance: claims older than any resend or retry (SMTP clients give up after about 5 days). */
export async function pruneOnce(days = 30): Promise<void> {
  await getDb().execute(sql`delete from mail_once where created_at < now() - make_interval(days => ${days})`);
}
