/**
 * Local development PostgreSQL using real Postgres binaries (embedded-postgres).
 * Production uses a managed/self-hosted PostgreSQL via DATABASE_URL — this script
 * exists only so contributors do not need Docker or a system Postgres install.
 */
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import path from "node:path";

const dataDir = path.resolve(".data/postgres");
const port = Number(process.env.DEV_PG_PORT ?? 54329);

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: "relaymail",
  password: "relaymail",
  port,
  persistent: true,
  // UTF-8 regardless of the OS locale (on Windows initdb would otherwise pick WIN1252,
  // which can't store most non-English text found in real mail).
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
});

async function main() {
  const fresh = !existsSync(path.join(dataDir, "PG_VERSION"));
  if (fresh) await pg.initialise();
  await pg.start();
  if (fresh) {
    await pg.createDatabase("relaymail");
    await pg.createDatabase("relaymail_test");
  }
  console.log(`[dev-postgres] ready: postgres://relaymail:relaymail@127.0.0.1:${port}/relaymail`);
  const stop = async () => {
    await pg.stop();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
