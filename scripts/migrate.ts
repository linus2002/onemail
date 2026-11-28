import { runMigrations } from "../src/server/db/migrate";

const url = process.env.DATABASE_URL ?? "postgres://relaymail:relaymail@127.0.0.1:54329/relaymail";
runMigrations(url).then(
  () => console.log("migrations applied"),
  (e: unknown) => {
    console.error(e);
    process.exit(1);
  },
);
