/**
 * Group provisioning: groups kept in step with an outside source.
 *  - "scim": an identity provider (Okta, Entra ID…) pushing groups through SCIM (directory/scim.ts);
 *  - "directory": LDAP / Active Directory groups read by directory sync (directory/sync.ts).
 *
 * A provisioned group is an ordinary Bishnoi group (mailing address, members, policies) marked with
 * its source and the source's id. Only groups from that source are created, changed or deleted by it:
 * groups administrators made themselves are never touched. Members are the people's own mailboxes; the
 * source decides who is in the group, so members added by hand to a provisioned group are removed at the
 * next sync (moderators set by an administrator stay, as long as the source still lists them).
 *
 * Address: the source's email when it is on one of the organization's domains and free, otherwise one
 * made from the name on the primary domain (sales-team@…, then sales-team-2@… if taken).
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { audit } from "../platform/audit";
import { AppError } from "../platform/errors";
import { allowUnverifiedDomainAccounts } from "../env";
import { UNVERIFIED_DOMAIN_ERROR } from "../org/provisioning";

export type GroupSource = "scim" | "directory";
const G = schema.mailGroups;
const GM = schema.mailGroupMembers;
export const MAX_PROVISIONED_MEMBERS = 2000;

const slug = (name: string) => name.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "group";

async function addressTaken(address: string) {
  const db = getDb();
  return Boolean((await db.query.users.findFirst({ where: eq(schema.users.email, address) }))
    ?? (await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, address) }))
    ?? (await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, address) }))
    ?? (await db.query.mailGroups.findFirst({ where: eq(G.address, address) })));
}

/** A free address for a new provisioned group (and the domain it's on). */
async function chooseAddress(orgId: string, name: string, preferred?: string | null): Promise<{ address: string; domainId: string }> {
  const domains = await getDb().select().from(schema.domains).where(eq(schema.domains.orgId, orgId));
  // Only domains the organization has verified (see allowUnverifiedDomainAccounts).
  const own = domains.filter((d) => !d.aliasOfDomainId && (d.verifiedAt || allowUnverifiedDomainAccounts()));
  if (!own.length && domains.length) throw new AppError("invalid_input", UNVERIFIED_DOMAIN_ERROR);
  if (preferred) {
    const p = preferred.trim().toLowerCase();
    const d = own.find((x) => p.endsWith(`@${x.name.toLowerCase()}`));
    if (d && /^[a-z0-9._+-]{1,64}@/.test(p) && !(await addressTaken(p))) return { address: p, domainId: d.id };
  }
  const primary = own.find((d) => d.isPrimary) ?? own[0];
  if (!primary) throw new AppError("invalid_input", "The organization has no domain to put the group on");
  const base = slug(name);
  for (let i = 1; i < 100; i++) {
    const address = `${i === 1 ? base : `${base}-${i}`}@${primary.name}`.toLowerCase();
    if (!(await addressTaken(address))) return { address, domainId: primary.id };
  }
  throw new AppError("conflict", "Couldn't find a free address for the group");
}

export async function findProvisioned(orgId: string, source: GroupSource, externalId: string) {
  return getDb().query.mailGroups.findFirst({ where: and(eq(G.orgId, orgId), eq(G.provisionedBy, source), eq(G.externalId, externalId)) });
}

/** Creates the group if it doesn't exist yet; renames it when the source's name changed. Returns the group. */
export async function upsertProvisionedGroup(orgId: string, source: GroupSource, g: { externalId: string; name: string; email?: string | null; description?: string }) {
  const name = (g.name.trim() || "Group").slice(0, 100);
  const existing = await findProvisioned(orgId, source, g.externalId);
  if (existing) {
    if (existing.name !== name) await getDb().update(G).set({ name }).where(eq(G.id, existing.id));
    return { ...existing, name, created: false };
  }
  const { address, domainId } = await chooseAddress(orgId, name, g.email);
  const [row] = await getDb().insert(G).values({
    orgId, domainId, address, name, description: (g.description ?? (source === "scim" ? "Managed by your identity provider" : "Managed by directory sync")).slice(0, 500),
    access: "org", provisionedBy: source, externalId: g.externalId,
  }).returning();
  await audit({ orgId, action: `${source}.group_create`, targetType: "group", targetId: row!.id, meta: { address, name } });
  return { ...row!, created: true };
}

/** Makes the group's members exactly these mailboxes (of this organization). Returns what changed. */
export async function setProvisionedMembers(orgId: string, groupId: string, mailboxIds: string[]) {
  const db = getDb();
  const wanted = [...new Set(mailboxIds)].slice(0, MAX_PROVISIONED_MEMBERS);
  const valid = wanted.length ? (await db.select({ id: schema.mailboxes.id }).from(schema.mailboxes).where(and(inArray(schema.mailboxes.id, wanted), eq(schema.mailboxes.orgId, orgId)))).map((r) => r.id) : [];
  const current = (await db.select({ id: GM.mailboxId }).from(GM).where(eq(GM.groupId, groupId))).map((r) => r.id);
  const add = valid.filter((id) => !current.includes(id));
  const remove = current.filter((id) => !valid.includes(id));
  if (add.length) await db.insert(GM).values(add.map((mailboxId) => ({ groupId, mailboxId, role: "member" as const }))).onConflictDoNothing();
  if (remove.length) await db.delete(GM).where(and(eq(GM.groupId, groupId), inArray(GM.mailboxId, remove)));
  return { added: add.length, removed: remove.length };
}

export async function addProvisionedMembers(orgId: string, groupId: string, mailboxIds: string[]) {
  const current = (await getDb().select({ id: GM.mailboxId }).from(GM).where(eq(GM.groupId, groupId))).map((r) => r.id);
  return setProvisionedMembers(orgId, groupId, [...current, ...mailboxIds]);
}

export async function removeProvisionedMembers(orgId: string, groupId: string, mailboxIds: string[]) {
  const current = (await getDb().select({ id: GM.mailboxId }).from(GM).where(eq(GM.groupId, groupId))).map((r) => r.id);
  return setProvisionedMembers(orgId, groupId, current.filter((id) => !mailboxIds.includes(id)));
}

export async function deleteProvisionedGroup(orgId: string, source: GroupSource, groupId: string) {
  const res = await getDb().delete(G).where(and(eq(G.id, groupId), eq(G.orgId, orgId), eq(G.provisionedBy, source))).returning({ address: G.address, archive: G.archiveMailboxId });
  // Its archive stops but is kept (retention, eDiscovery), as when an admin deletes a group.
  if (res[0]?.archive) await getDb().update(schema.mailboxes).set({ disabledAt: new Date() }).where(eq(schema.mailboxes.id, res[0].archive));
  if (res.length) await audit({ orgId, action: `${source}.group_delete`, targetType: "group", targetId: groupId, meta: { address: res[0]!.address } });
  return res.length > 0;
}

/** People's own mailboxes, by user id (SCIM member values are user ids). */
export async function ownMailboxesOf(orgId: string, userIds: string[]): Promise<Map<string, string>> {
  if (!userIds.length) return new Map();
  const rows = await getDb().select({ userId: schema.mailboxAccess.userId, mailboxId: schema.mailboxes.id }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(inArray(schema.mailboxAccess.userId, userIds), eq(schema.mailboxAccess.permission, "owner"), eq(schema.mailboxes.orgId, orgId), eq(schema.mailboxes.kind, "user")))
    .orderBy(sql`${schema.mailboxes.createdAt}`);
  const out = new Map<string, string>();
  for (const r of rows) if (!out.has(r.userId)) out.set(r.userId, r.mailboxId);
  return out;
}
