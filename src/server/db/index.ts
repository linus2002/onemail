import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";
import { env } from "../env";

export type DB = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
export type DBOrTx = DB | Tx;

const globalForDb = globalThis as unknown as { __rmPool?: pg.Pool; __rmDb?: DB };

export function getPool(): pg.Pool {
  if (!globalForDb.__rmPool) {
    const pool = new pg.Pool({ connectionString: env().DATABASE_URL, max: Number(process.env.DB_POOL_MAX ?? 10) });
    // An idle connection dropped by the server (restart, network reset) emits 'error' on the pool.
    // Without a listener Node treats it as fatal and the process exits; pg already discards the
    // broken client and the next query opens a fresh one, so logging is enough.
    pool.on("error", (err) => console.error("[db] idle connection error (will reconnect):", err.message));
    globalForDb.__rmPool = pool;
  }
  return globalForDb.__rmPool;
}

export function getDb(): DB {
  if (!globalForDb.__rmDb) globalForDb.__rmDb = drizzle(getPool(), { schema });
  return globalForDb.__rmDb;
}

export { schema };
