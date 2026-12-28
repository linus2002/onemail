/**
 * Creates the first organization and its administrator account (src/server/admin/first-org.ts), so a
 * production install needs no public sign-up. Settings come from the environment, so the password doesn't
 * show up in the process list:
 *
 *   ORG_NAME="Example Ltd" ORG_DOMAIN=example.com ADMIN_PASSWORD='…' npm run create-org
 *   docker compose run --rm -e ORG_NAME=… -e ORG_DOMAIN=… -e ADMIN_PASSWORD=… web create-org
 *
 * ADMIN_PASSWORD_FILE=/run/secrets/admin_password instead of ADMIN_PASSWORD reads the password from a file.
 * Optional: ADMIN_LOCAL_PART (default admin), ADMIN_NAME (default Administrator). Applies pending database migrations
 * first (as scripts/migrate.ts), so it works on a fresh install. Refuses when an organization already exists, unless
 * --allow-more is given.
 */
import { ZodError } from "zod";
import { getPool } from "../src/server/db";
import { runMigrations } from "../src/server/db/migrate";
import { createFirstOrganization, firstOrgInputFromEnv } from "../src/server/admin/first-org";

const allowMore = process.argv.includes("--allow-more");
const url = process.env.DATABASE_URL || "postgres://relaymail:relaymail@127.0.0.1:54329/relaymail";

runMigrations(url).then(() => createFirstOrganization(firstOrgInputFromEnv(), { allowMore })).then(
  async (r) => {
    console.log(`[create-org] created organization "${r.orgName}" (${r.orgId}) with administrator ${r.email}`);
    console.log("[create-org] sign in at APP_ORIGIN with that address and password, then add and verify the domain's DNS records.");
    await getPool().end();
  },
  async (e: unknown) => {
    if (e instanceof ZodError) {
      for (const i of e.issues) console.error(`[create-org] ${i.path.join(".") || "input"}: ${i.message}`);
      console.error("[create-org] set ORG_NAME, ORG_DOMAIN and ADMIN_PASSWORD or ADMIN_PASSWORD_FILE (optional: ADMIN_LOCAL_PART, ADMIN_NAME)");
    } else console.error(`[create-org] ${e instanceof Error ? e.message : String(e)}`);
    await getPool().end().catch(() => undefined);
    process.exit(1);
  },
);
