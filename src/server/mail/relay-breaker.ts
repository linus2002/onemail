/**
 * The server's relay refusing our login (535 5.7.8): a server setting (SMTP_RELAY_USER / SMTP_RELAY_PASS) nobody but
 * the operator can fix. Instead of every held delivery logging in again every few minutes (which can get the account
 * locked by the relay), one row (table relay_breaker, migration 0114) says until when nobody tries: held deliveries
 * wait without connecting, and when the time is up one delivery (the probe) tries. While the relay keeps refusing,
 * the pause grows: 5, 10, 20, 40 minutes, then every hour. Any other outcome of a relay attempt (accepted, a sender
 * or recipient refused, a connection problem) means the login is no longer what stops mail: the pause ends, and mail
 * held by it is tried right away.
 */
import { sql } from "drizzle-orm";
import { getDb } from "../db";

/** The pause after `failures` refusals in a row: 5 minutes, doubled each time, at most an hour. */
export function relayBackoffMs(failures: number): number {
  return Math.min(60, 5 * 2 ** Math.max(0, Math.min(failures, 10) - 1)) * 60_000;
}

/**
 * Whether this delivery may try the relay now: yes when it isn't refusing us, or when the pause is over and this
 * delivery claimed the probe (the others then wait for the probe's outcome). waitMs: how long to wait otherwise.
 */
export async function relayGate(): Promise<{ allowed: boolean; waitMs: number }> {
  const db = getDb();
  const { rows } = await db.execute<{ failures: number; until: string | null }>(sql`select failures, refused_until as until from relay_breaker where id = 1`);
  const row = rows[0];
  if (!row || row.failures <= 0 || !row.until) return { allowed: true, waitMs: 0 };
  const until = new Date(row.until).getTime();
  if (until > Date.now()) return { allowed: false, waitMs: until - Date.now() };
  // The pause is over: the first to move it on is the probe; the others wait for that probe's outcome.
  const probeMs = relayBackoffMs(row.failures + 1);
  const claimed = await db.execute(sql`update relay_breaker set probe_at = now(), refused_until = now() + make_interval(secs => ${probeMs / 1000}), updated_at = now()
    where id = 1 and failures > 0 and refused_until <= now() returning id`);
  return claimed.rows.length ? { allowed: true, waitMs: 0 } : { allowed: false, waitMs: probeMs };
}

/**
 * The relay refused our login. Counted once per pause: refusals from deliveries that were already connecting when the
 * pause began don't lengthen it; the probe's refusal does. Returns until when nobody tries.
 */
export async function relayRefused(detail: string): Promise<{ failures: number; until: Date }> {
  const { rows } = await getDb().execute<{ failures: number; until: string }>(sql`
    insert into relay_breaker (id, failures, refused_until, probe_at, detail, updated_at)
    values (1, 1, now() + make_interval(secs => ${relayBackoffMs(1) / 1000}), null, ${detail.slice(0, 1000)}, now())
    on conflict (id) do update set
      failures = case when relay_breaker.probe_at is not null or relay_breaker.refused_until is null or relay_breaker.refused_until <= now()
        then relay_breaker.failures + 1 else greatest(relay_breaker.failures, 1) end,
      refused_until = case when relay_breaker.probe_at is not null or relay_breaker.refused_until is null or relay_breaker.refused_until <= now()
        then now() + least(60, 5 * power(2, least(relay_breaker.failures, 10)))::int * interval '1 minute' else relay_breaker.refused_until end,
      probe_at = null, detail = excluded.detail, updated_at = now()
    returning failures, refused_until as until`);
  const row = rows[0]!;
  return { failures: row.failures, until: new Date(row.until) };
}

/** A relay attempt that got past the login: the pause ends. True when there was one (held mail can go now). */
export async function relayAccepted(): Promise<boolean> {
  const r = await getDb().execute(sql`update relay_breaker set failures = 0, refused_until = null, probe_at = null, detail = null, updated_at = now()
    where id = 1 and failures > 0 returning id`);
  return r.rows.length > 0;
}

/** Whether the relay is refusing our login right now (Admin console → Status, the senders' sending status). */
export async function relayRefusing(): Promise<boolean> {
  const { rows } = await getDb().execute<{ on: boolean }>(sql`select (failures > 0 and refused_until is not null) as on from relay_breaker where id = 1`);
  return Boolean(rows[0]?.on);
}
