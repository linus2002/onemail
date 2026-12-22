/**
 * The organization directory for addressing mail: the people and groups in the organizations a
 * person belongs to, so typing "@" or part of a colleague's name in To, Cc, Bcc or the message body
 * finds them without them being in the person's contacts first.
 */
import { and, eq, ilike, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { getDb, schema } from "../db";

export type DirectoryEntry = { address: string; name: string; kind: "person" | "group" };

const escape = (q: string) => q.replace(/[\\%_]/g, (ch) => "\\" + ch);

/**
 * An ILIKE pattern for an address: what was typed is looked for in the part before the "@" (so the
 * organization's own domain doesn't match everyone), or anywhere once the query itself has an "@".
 * Written as "%q%@%" rather than split_part(...) so the trigram index on the address can serve it.
 */
const addressLike = (q: string) => (q.includes("@") ? `%${escape(q)}%` : `%${escape(q)}%@%`);

/**
 * Ranking done by the database before the limit, so a big organization still returns the best
 * matches: 0 = the name or the address's local part starts with the query, 1 = a later word of the
 * name does, 2 = the rest. An empty query ranks everyone 0 (then by name).
 */
function rankSql(q: string, name: SQL | typeof schema.users.displayName, address: SQL): SQL<number> {
  if (!q) return sql<number>`0::int`; // an expression: a bare 0 in ORDER BY would mean "column 0"
  const n = q.length;
  return sql<number>`case
    when left(lower(${name}), ${n}) = ${q} or left(lower(split_part(${address}, '@', 1)), ${n}) = ${q} then 0
    when position(${" " + q} in ' ' || regexp_replace(lower(${name}), '[[:space:]._-]+', ' ', 'g')) > 0 then 1
    else 2 end`;
}

/**
 * Colleagues (active people, with an active membership and a working mailbox in the same organization
 * as the person asking, the person themselves left out) and the groups of those organizations they may
 * send to: open to the organization or the public, or members-only groups they belong to, or
 * moderators-only groups they moderate. An empty query lists everyone, by name.
 */
export async function orgDirectory(userId: string, query: string, limit = 10): Promise<DirectoryEntry[]> {
  const db = getDb();
  const orgIds = (await db.select({ orgId: schema.orgMembers.orgId }).from(schema.orgMembers)
    .where(and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.status, "active")))).map((r) => r.orgId);
  if (!orgIds.length) return [];
  const q = query.trim().toLowerCase();
  const like = q ? `%${escape(q)}%` : null;

  const M = schema.mailboxes, U = schema.users;
  const mAddress = sql`${M.address}::text`;
  const peopleRank = rankSql(q, U.displayName, mAddress);
  const people = await db.select({ name: U.displayName, address: sql<string>`${M.address}::text`, rank: peopleRank })
    .from(schema.orgMembers)
    .innerJoin(U, and(eq(U.id, schema.orgMembers.userId), eq(U.status, "active")))
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.userId, U.id), eq(schema.mailboxAccess.permission, "owner")))
    // The mailbox must belong to the organization the membership is in: someone in two organizations
    // is only shown here with their address in the organization shared with the person asking.
    .innerJoin(M, and(eq(M.id, schema.mailboxAccess.mailboxId), eq(M.orgId, schema.orgMembers.orgId), eq(M.kind, "user"), isNull(M.disabledAt)))
    .where(and(
      inArray(schema.orgMembers.orgId, orgIds), eq(schema.orgMembers.status, "active"), ne(schema.orgMembers.userId, userId),
      like ? or(ilike(U.displayName, like), ilike(mAddress, addressLike(q))) : undefined,
    ))
    .groupBy(M.address, U.displayName)
    .orderBy(peopleRank, U.displayName, M.address).limit(limit);

  // Mailboxes the person owns: membership of members-only and moderators-only groups goes by mailbox.
  const mine = db.select({ id: schema.mailboxAccess.mailboxId }).from(schema.mailboxAccess)
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner")));
  const G = schema.mailGroups, GM = schema.mailGroupMembers;
  const gAddress = sql`${G.address}::text`;
  const groupRank = rankSql(q, sql`${G.name}`, gAddress);
  const groups = await db.select({ name: G.name, address: sql<string>`${G.address}::text`, rank: groupRank }).from(G)
    .where(and(
      inArray(G.orgId, orgIds),
      or(
        inArray(G.access, ["public", "org"]),
        and(eq(G.access, "members"), sql`exists (select 1 from ${GM} where ${GM.groupId} = ${G.id} and ${GM.mailboxId} in (${mine}))`),
        and(eq(G.access, "moderators"), sql`exists (select 1 from ${GM} where ${GM.groupId} = ${G.id} and ${GM.role} = 'moderator' and ${GM.mailboxId} in (${mine}))`),
      ),
      like ? or(ilike(G.name, like), ilike(gAddress, addressLike(q))) : undefined,
    ))
    .orderBy(groupRank, G.name, G.address).limit(limit);

  // Both lists come ranked from the database; merge them the same way (rank, then name).
  return [
    ...people.map((p) => ({ name: p.name, address: p.address, rank: Number(p.rank), kind: "person" as const })),
    ...groups.map((g) => ({ name: g.name, address: g.address, rank: Number(g.rank), kind: "group" as const })),
  ].sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map(({ name, address, kind }) => ({ name, address, kind }));
}
