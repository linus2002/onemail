/**
 * One-time backfill for smart views (migration 0104): sorts received mail stored before then into Newsletters and
 * Notifications, from the headers kept with each message (messages.headers), by the same rules as new mail
 * (src/server/mail/smart-views.ts). Safe to run again: it only looks at received mail without a category, and
 * senders a mailbox took out of the views ("Not a newsletter") are left alone.
 *
 *   npx tsx --env-file-if-exists=.env scripts/backfill-smart-views.ts
 *   DATABASE_URL=postgres://… npx tsx scripts/backfill-smart-views.ts
 */
import { getPool } from "../src/server/db";
import { backfillCategories } from "../src/server/mail/smart-views";

process.env.DATABASE_URL ??= "postgres://relaymail:relaymail@127.0.0.1:54329/relaymail";

backfillCategories({ log: (s) => console.log(`[smart views] ${s}`) }).then(
  async (r) => { console.log(`[smart views] done: ${r.categorized} of ${r.scanned} message(s) categorized`); await getPool().end(); },
  async (e: unknown) => { console.error(e); await getPool().end().catch(() => undefined); process.exit(1); },
);
