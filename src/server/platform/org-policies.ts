/**
 * The organization's settings document (organizations.policies), one key per area (security, spam, retention,
 * journal, ai, audit, …). Each area writes only its own key with jsonb_set, so two administrators saving different
 * areas at the same moment can't undo each other's change (a read-modify-write of the whole document could).
 * Areas whose checks depend on the stored value read it with lockOrgPolicies inside the same transaction.
 */
import { eq, sql } from "drizzle-orm";
import { schema, type DBOrTx } from "../db";

/** The settings document, locked (SELECT … FOR UPDATE) until the transaction ends. */
export async function lockOrgPolicies(tx: DBOrTx, orgId: string): Promise<Record<string, unknown> | null> {
  const row = (await tx.execute(sql`select policies from organizations where id = ${orgId} for update`)).rows[0] as { policies: Record<string, unknown> | null } | undefined;
  return row ? row.policies ?? {} : null;
}

/** Replaces one key of the settings document, leaving the others as they are in the database. */
export async function setOrgPolicy(tx: DBOrTx, orgId: string, key: string, value: unknown): Promise<void> {
  await tx.update(schema.organizations).set({
    policies: sql`jsonb_set(coalesce(${schema.organizations.policies}, '{}'::jsonb), ${`{${key}}`}::text[], ${JSON.stringify(value)}::jsonb, true)`,
    updatedAt: new Date(),
  }).where(eq(schema.organizations.id, orgId));
}
