/**
 * Domain aliases: name@alias-domain is delivered as name@target-domain (see
 * resolveRecipient). This adds the alias-domain spellings of a mailbox's own
 * addresses, so "only me" filters and "direct only" vacation replies treat
 * ann@alias.example the same as ann@example.com.
 */
import { and, eq, isNotNull } from "drizzle-orm";
import { alias as aliasTable } from "drizzle-orm/pg-core";
import { getDb, schema } from "../db";
import { domainOf } from "./address";

/** Verified alias domains of an organization, as [aliasName, targetName]. */
export async function orgDomainAliases(orgId: string): Promise<[string, string][]> {
  const target = aliasTable(schema.domains, "target");
  const rows = await getDb().select({ alias: schema.domains.name, target: target.name }).from(schema.domains)
    .innerJoin(target, eq(target.id, schema.domains.aliasOfDomainId))
    .where(and(eq(schema.domains.orgId, orgId), eq(target.orgId, orgId), isNotNull(schema.domains.verifiedAt)));
  return rows.map((r) => [r.alias.toLowerCase(), r.target.toLowerCase()]);
}

/** The given addresses plus their spellings on the organization's alias domains (lower-case, no duplicates). */
export async function withDomainAliases(orgId: string, addresses: string[]): Promise<string[]> {
  const out = new Set(addresses.map((a) => a.toLowerCase()));
  const pairs = await orgDomainAliases(orgId);
  if (!pairs.length) return [...out];
  for (const a of [...out]) {
    const local = a.slice(0, a.lastIndexOf("@"));
    for (const [aliasName, targetName] of pairs) if (domainOf(a) === targetName) out.add(`${local}@${aliasName}`);
  }
  return [...out];
}

/** Primary address and aliases of a mailbox, with alias-domain spellings. */
export async function mailboxAddressSet(mailbox: { id: string; orgId: string; address: string }): Promise<string[]> {
  const aliases = await getDb().select({ address: schema.mailboxAliases.address }).from(schema.mailboxAliases).where(eq(schema.mailboxAliases.mailboxId, mailbox.id));
  return withDomainAliases(mailbox.orgId, [mailbox.address, ...aliases.map((a) => a.address)]);
}
