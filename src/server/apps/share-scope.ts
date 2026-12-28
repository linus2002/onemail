/**
 * Shares (calendars, notes, bookmark collections) are made between people of one organization. They count only while
 * that's still so: someone removed or suspended, or now in another organization, no longer gets in through a share
 * made before (checked when the share is used, so nothing has to remember to delete them).
 */
import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * SQL: `owner` and `recipient` are both active members of one organization. A suspended owner's calendars, notes and
 * bookmarks stop showing to colleagues too (only shares go through this: an owner's own access never does).
 */
export function shareStillValid(owner: AnyPgColumn | SQL | string, recipient: AnyPgColumn | SQL | string): SQL {
  return sql`exists (select 1 from org_members share_o join org_members share_r on share_r.org_id = share_o.org_id
    where share_o.user_id = ${owner} and share_r.user_id = ${recipient} and share_o.status = 'active' and share_r.status = 'active')`;
}
