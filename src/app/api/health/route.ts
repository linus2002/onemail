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
  try {
    await Promise.race([
      getPool().query("select 1"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS)),
    ]);
    return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ ok: false, error: "database unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
