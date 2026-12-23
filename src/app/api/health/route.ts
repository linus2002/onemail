/**
 * Liveness and readiness for container platforms (Docker HEALTHCHECK, Coolify, load balancers).
 * 200 when the web app is up and the database answers; 503 otherwise. No session needed and nothing
 * about the install is revealed beyond "ok" / "database unavailable".
 */
import { getPool } from "@/server/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TIMEOUT_MS = 3000;

export async function GET() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // query_timeout bounds the query on the client side (a pool with no free connection, a stuck server); the race
    // also covers acquiring the connection. The timer is cleared either way, so health checks don't pile up timers.
    const query = getPool().query({ text: "select 1", query_timeout: TIMEOUT_MS } as { text: string });
    query.catch(() => undefined); // after a timeout its rejection is no longer awaited
    await Promise.race([
      query,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS); }),
    ]);
    return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ ok: false, error: "database unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
  } finally {
    if (timer) clearTimeout(timer);
  }
}
