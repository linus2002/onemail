/**
 * Service heartbeats: each long-running process (worker, smtp, mail-access, dav) records that it's
 * alive every minute, so Admin console → Status can show what is running and what has stopped.
 */
import { hostname } from "node:os";
import { sql } from "drizzle-orm";
import { getDb, schema } from "../db";

export type ServiceKind = "worker" | "smtp" | "mail-access" | "dav";
export const SERVICE_KINDS: ServiceKind[] = ["worker", "smtp", "mail-access", "dav"];
/** A service not heard from for this long counts as stopped. */
export const STALE_MS = 3 * 60_000;

/**
 * state: what the service reports with each beat (the worker: whether its relay settings hold outgoing mail; inbound
 * SMTP: why it runs without TLS, if it does).
 */
export function startHeartbeat(kind: ServiceKind, state?: () => { outgoingPaused?: boolean; tlsProblem?: string | null }): () => void {
  const instance = `${kind}:${hostname()}:${process.pid}`;
  const startedAt = new Date();
  const beat = () => {
    const s = state?.();
    const extra = { outgoingPaused: s?.outgoingPaused ?? null, tlsProblem: s?.tlsProblem ?? null };
    return getDb().insert(schema.serviceHeartbeats).values({ instance, kind, host: hostname(), startedAt, lastSeenAt: new Date(), ...extra })
      .onConflictDoUpdate({ target: schema.serviceHeartbeats.instance, set: { lastSeenAt: new Date(), ...extra } })
      .catch((e: unknown) => console.error(`[${kind}] heartbeat failed`, e));
  };
  void beat();
  const t = setInterval(beat, 60_000);
  t.unref();
  return () => { clearInterval(t); void getDb().delete(schema.serviceHeartbeats).where(sql`${schema.serviceHeartbeats.instance} = ${instance}`).catch(() => undefined); };
}

/** Whether at least one process of this kind has been heard from recently (a read of a few rows: cheap enough for every signed-in person). */
export async function serviceRunning(kind: ServiceKind): Promise<boolean> {
  const { rows } = await getDb().execute<{ ok: boolean }>(sql`
    select exists (select 1 from service_heartbeats where kind = ${kind} and last_seen_at > now() - make_interval(secs => ${STALE_MS / 1000})) as ok`);
  return Boolean(rows[0]?.ok);
}

/**
 * The running workers' own view of outgoing mail: paused when any of them reports its relay settings hold it; null when
 * no running worker reports it (none running, or older workers), so the caller falls back to its own check.
 */
export async function workerOutgoingPaused(): Promise<boolean | null> {
  const { rows } = await getDb().execute<{ paused: boolean | null }>(sql`
    select bool_or(outgoing_paused) as paused from service_heartbeats
    where kind = 'worker' and outgoing_paused is not null and last_seen_at > now() - make_interval(secs => ${STALE_MS / 1000})`);
  return rows[0]?.paused ?? null;
}

/**
 * Whether every running inbound SMTP process reports that it has no TLS (no readable certificate): senders that
 * require TLS (an MTA-STS policy in enforce mode) can't deliver at all. One instance of several without its
 * certificate doesn't downgrade the published policy for all of them (Admin console → Status still shows it).
 */
export async function inboundTlsMissing(): Promise<boolean> {
  const { rows } = await getDb().execute<{ missing: boolean | null }>(sql`
    select bool_and(tls_problem is not null) as missing from service_heartbeats
    where kind = 'smtp' and last_seen_at > now() - make_interval(secs => ${STALE_MS / 1000})`);
  return Boolean(rows[0]?.missing);
}

/** Maintenance: forget processes not seen for a day. */
export async function pruneHeartbeats() {
  await getDb().execute(sql`delete from service_heartbeats where last_seen_at < now() - interval '1 day'`);
}
