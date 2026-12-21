/**
 * The organization directory for addressing mail: the people and groups in the organizations a
 * person belongs to, so typing "@" or part of a colleague's name in To, Cc, Bcc or the message body
 * finds them without them being in the person's contacts first.
 */
import { and, asc, eq, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { getDb, schema } from "../db";

export type DirectoryEntry = { address: string; name: string; kind: "person" | "group" };

const escapeLike = (q: string) => `%${q.replace(/[\\%_]/g, (ch) => "\\" + ch)}%`;

/**
 * Colleagues (active members with a working mailbox, the person themselves left out) and the groups
 * they may send to: open to the organization or the public, or members-only groups they belong to, or
 * moderators-only groups they moderate. An empty query lists everyone, by name.
 */
export async function orgDirectory(userId: string, query: string, limit = 10): Promise<DirectoryEntry[]> {
  const db = getDb();
  const orgIds = (await db.select({ orgId: schema.orgMembers.orgId }).from(schema.orgMembers)
    .where(and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.status, "active")))).map((r) => r.orgId);
  if (!orgIds.length) return [];
  const q = query.trim();
  const like = q ? escapeLike(q) : null;

  const people = await db.selectDistinctOn([schema.mailboxes.address], { name: schema.users.displayName, address: sql<string>`${schema.mailboxes.address}::text` })
    .from(schema.orgMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.userId, schema.users.id), eq(schema.mailboxAccess.permission, "owner")))
    .innerJoin(schema.mailboxes, and(eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId), eq(schema.mailboxes.kind, "user"), isNull(schema.mailboxes.disabledAt)))
    .where(and(
      inArray(schema.orgMembers.orgId, orgIds), eq(schema.orgMembers.status, "active"), ne(schema.orgMembers.userId, userId),
      like ? or(ilike(schema.users.displayName, like), ilike(sql`${schema.mailboxes.address}::text`, like)) : undefined,
    ))
    .orderBy(schema.mailboxes.address).limit(200);

  // Mailboxes the person owns: membership of members-only and moderators-only groups goes by mailbox.
  const mine = db.select({ id: schema.mailboxAccess.mailboxId }).from(schema.mailboxAccess)
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner")));
  const G = schema.mailGroups, GM = schema.mailGroupMembers;
  const groups = await db.select({ name: G.name, address: sql<string>`${G.address}::text` }).from(G)
    .where(and(
      inArray(G.orgId, orgIds),
      or(
        inArray(G.access, ["public", "org"]),
        and(eq(G.access, "members"), sql`exists (select 1 from ${GM} where ${GM.groupId} = ${G.id} and ${GM.mailboxId} in (${mine}))`),
        and(eq(G.access, "moderators"), sql`exists (select 1 from ${GM} where ${GM.groupId} = ${G.id} and ${GM.role} = 'moderator' and ${GM.mailboxId} in (${mine}))`),
      ),
      like ? or(ilike(G.name, like), ilike(sql`${G.address}::text`, like)) : undefined,
    ))
    .orderBy(asc(G.name)).limit(100);

  const lower = q.toLowerCase();
  // Names or addresses that start with what was typed come first, then a later word of the name starting with it, then the rest; by name within each.
  const rank = (e: { name: string; address: string }) => {
    if (!lower) return 0;
    const name = e.name.toLowerCase();
    if (name.startsWith(lower) || e.address.toLowerCase().startsWith(lower)) return 0;
    return name.split(/[\s.\-_]+/).some((w) => w.startsWith(lower)) ? 1 : 2;
  };
  return [
    ...people.map((p) => ({ ...p, kind: "person" as const })),
    ...groups.map((g) => ({ ...g, kind: "group" as const })),
  ].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).slice(0, limit);
}
