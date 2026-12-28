import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";
import { env, numEnv } from "../env";

export type DB = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];
export type DBOrTx = DB | Tx;

// __rmSchema: the schema module the cached Drizzle instance was built from. In `next dev`, hot reload
// re-evaluates schema.ts (e.g. after a migration adds a table) while globalThis keeps the old instance,
// whose db.query.<table> would then be undefined; rebuilding when the module changes avoids that.
const globalForDb = globalThis as unknown as { __rmPool?: pg.Pool; __rmDb?: DB; __rmSchema?: unknown };

export function getPool(): pg.Pool {
  if (!globalForDb.__rmPool) {
    // connectionTimeoutMillis: when every connection is busy, a request waits at most this long for one and
    // then fails, instead of hanging forever (and taking the app down with it).
    const pool = new pg.Pool({
      connectionString: env().DATABASE_URL, max: Number(process.env.DB_POOL_MAX || 10),
      connectionTimeoutMillis: numEnv("DB_CONNECT_TIMEOUT_MS", 15_000, { min: 1000 }),
    });
    // An idle connection dropped by the server (restart, network reset) emits 'error' on the pool.
    // Without a listener Node treats it as fatal and the process exits; pg already discards the
    // broken client and the next query opens a fresh one, so logging is enough.
    pool.on("error", (err) => console.error("[db] idle connection error (will reconnect):", err.message));
    globalForDb.__rmPool = pool;
  }
  return globalForDb.__rmPool;
}

export function getDb(): DB {
  if (!globalForDb.__rmDb || globalForDb.__rmSchema !== schema) {
    globalForDb.__rmDb = drizzle(getPool(), { schema });
    globalForDb.__rmSchema = schema;
  }
  return globalForDb.__rmDb;
}

export { schema };
