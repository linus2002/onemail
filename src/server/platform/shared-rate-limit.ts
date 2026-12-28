/**
 * Rate limits shared by every app instance, counted in the database (table rate_limit_counters, migration 0116).
 * For limits that matter across instances: public pages anyone can hit (passkey sign-in options, booking pages,
 * confidential-mail links) and API tokens. Per-process limits (platform/rate-limit.ts) stay for cheap, chatty
 * things where an instance's own count is enough.
 *
 * Counting: fixed windows, with the previous window's count weighted by how much of it still overlaps the sliding
 * window (the usual "sliding window counter" approximation). Keys are stored hashed. A hit is counted even when
 * refused, so hammering a limit keeps it shut.
 *
 * If the database can't be asked (the table isn't there yet during an upgrade, a hiccup), this instance's own
 * memory counts instead, so a limit never simply turns off.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb } from "../db";
import { SlidingWindow } from "./rate-limit";

const local = new Map<string, SlidingWindow>();
function localTake(bucket: string, key: string, limit: number, windowMs: number) {
  const id = `${bucket}:${windowMs}`;
  let w = local.get(id);
  if (!w) local.set(id, (w = new SlidingWindow(windowMs)));
  return w.take(key, limit);
}

const hashKey = (key: string) => createHash("sha256").update(key).digest("base64url").slice(0, 32);

/** Counts a hit for `key` in `bucket`; false when `limit` hits are already inside the last `windowMs`. */
export async function takeShared(bucket: string, key: string, limit: number, windowMs: number, now = Date.now()): Promise<boolean> {
  const start = Math.floor(now / windowMs) * windowMs;
  const k = hashKey(key);
  try {
    const { rows } = await getDb().execute<{ cur: number; prev: number }>(sql`
      with hit as (
        insert into rate_limit_counters (bucket, key, window_start, hits, expires_at)
        values (${bucket}, ${k}, ${new Date(start)}, 1, ${new Date(start + 2 * windowMs)})
        on conflict (bucket, key, window_start) do update set hits = rate_limit_counters.hits + 1
        returning hits)
      select (select hits from hit)::int as cur,
        coalesce((select hits from rate_limit_counters where bucket = ${bucket} and key = ${k} and window_start = ${new Date(start - windowMs)}), 0)::int as prev`);
    const r = rows[0];
    if (!r) return true;
    const overlap = 1 - (now - start) / windowMs;
    return r.prev * overlap + r.cur <= limit;
  } catch {
    return localTake(bucket, key, limit, windowMs);
  }
}

/** Maintenance: counters whose windows are over. */
export async function pruneRateLimits() {
  await getDb().execute(sql`delete from rate_limit_counters where expires_at < now()`);
}
