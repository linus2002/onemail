import { sql } from "drizzle-orm";

/**
 * A row (alias `table`) written by a transaction that finished before every transaction still in flight.
 *
 * Change numbers (IMAP mod-sequences, DAV change log) are taken when a transaction writes, not when it commits: a
 * slow transaction can hold number 100 while a quicker one has committed 105, and "changes after 105" would never
 * report 100. Counting only settled rows for the "latest change" handed to a client (with the same margin as
 * emailState in jmap.ts) can make that number a little lower, so a client is told a few changes twice, never none.
 */
export const settledRow = (table: string) => sql.raw(`(not exists (select 1 from pg_snapshot_xip(pg_current_snapshot()))
  or age(${table}.xmin) > (pg_snapshot_xmax(pg_current_snapshot())::text::bigint - pg_snapshot_xmin(pg_current_snapshot())::text::bigint + 16))`);
