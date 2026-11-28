import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import path from "node:path";

export async function runMigrations(url: string): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await pool.query("create extension if not exists citext");
    await migrate(drizzle(pool), { migrationsFolder: path.resolve("drizzle") });
  } finally {
    await pool.end();
  }
}
