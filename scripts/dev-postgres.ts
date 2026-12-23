/**
 * Local development PostgreSQL using real Postgres binaries (embedded-postgres).
 * Production uses a managed/self-hosted PostgreSQL via DATABASE_URL — this script
 * exists only so contributors do not need Docker or a system Postgres install.
 */
import EmbeddedPostgres from "embedded-postgres";
import { existsSync } from "node:fs";
import path from "node:path";

const dataDir = path.resolve(".data/postgres");
const port = Number(process.env.DEV_PG_PORT || 54329);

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

/**
 * A cluster made before initdbFlags asked for UTF-8 (or by another tool) can hold databases in the
 * Windows code page, which can't store emoji or most non-Latin text: saving them fails with 22P05.
 * The flags only apply to a new cluster, so say so rather than fail later in confusing ways.
 */
async function warnIfNotUtf8() {
  const client = pg.getPgClient("postgres");
  try {
    await client.connect();
    const { rows } = await client.query<{ datname: string; enc: string }>(
      "select datname, pg_encoding_to_char(encoding) as enc from pg_database where datname like 'relaymail%' and encoding <> pg_char_to_encoding('UTF8') order by datname",
    );
    if (rows.length) {
      console.warn(
        `[dev-postgres] not UTF-8: ${rows.map((r) => `${r.datname} (${r.enc})`).join(", ")}. ` +
          "Emoji and most non-Latin text can't be saved there. To fix, stop this script, move .data/postgres aside and start it again " +
          "(a new UTF-8 cluster; run db:migrate and the seed again), or recreate one database with " +
          "CREATE DATABASE … ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0.",
      );
    }
  } catch {
    // only a hint: never stop the database over it
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const fresh = !existsSync(path.join(dataDir, "PG_VERSION"));
  if (fresh) await pg.initialise();
  await pg.start();
  if (fresh) {
    await pg.createDatabase("relaymail");
    await pg.createDatabase("relaymail_test");
  }
  await warnIfNotUtf8();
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
