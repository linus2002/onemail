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

export function startHeartbeat(kind: ServiceKind): () => void {
  const instance = `${kind}:${hostname()}:${process.pid}`;
  const startedAt = new Date();
  const beat = () => getDb().insert(schema.serviceHeartbeats).values({ instance, kind, host: hostname(), startedAt, lastSeenAt: new Date() })
    .onConflictDoUpdate({ target: schema.serviceHeartbeats.instance, set: { lastSeenAt: new Date() } })
    .catch((e: unknown) => console.error(`[${kind}] heartbeat failed`, e));
  void beat();
  const t = setInterval(beat, 60_000);
  t.unref();
  return () => { clearInterval(t); void getDb().delete(schema.serviceHeartbeats).where(sql`${schema.serviceHeartbeats.instance} = ${instance}`).catch(() => undefined); };
}

/** Maintenance: forget processes not seen for a day. */
export async function pruneHeartbeats() {
  await getDb().execute(sql`delete from service_heartbeats where last_seen_at < now() - interval '1 day'`);
}
