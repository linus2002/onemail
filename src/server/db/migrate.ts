import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import path from "node:path";

/** Session-level advisory lock key: one migration run at a time (web start-up, scripts/create-org.ts, …). */
export const MIGRATION_LOCK_KEY = "bishnoi:migrate";

export async function runMigrations(url: string): Promise<void> {
  // One connection: the advisory lock below belongs to it, and drizzle's migrator runs on the same one.
  const pool = new pg.Pool({ connectionString: url, max: 1, idleTimeoutMillis: 0 });
  try {
    // Whoever starts second waits here, then finds the migrations already applied.
    await pool.query("select pg_advisory_lock(hashtext($1))", [MIGRATION_LOCK_KEY]);
    try {
      await pool.query("create extension if not exists citext");
      await migrate(drizzle(pool), { migrationsFolder: path.resolve("drizzle") });
    } finally {
      await pool.query("select pg_advisory_unlock(hashtext($1))", [MIGRATION_LOCK_KEY]).catch(() => undefined);
    }
  } finally {
    await pool.end();
  }
}
