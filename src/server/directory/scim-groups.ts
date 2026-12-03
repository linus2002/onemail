/**
 * SCIM 2.0 Groups (RFC 7643 §4.2): identity providers push groups and their members.
 * Each SCIM group is a Relaymail group provisioned by "scim" (admin/group-provisioning.ts); groups made
 * by administrators aren't listed or changed here. Member values are SCIM user ids (Relaymail user ids);
 * the group holds those people's own mailboxes. Deleting a SCIM group deletes the Relaymail group.
 */
import { and, asc, eq, ilike, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { env } from "../env";
import {
  addProvisionedMembers, deleteProvisionedGroup, ownMailboxesOf, removeProvisionedMembers, setProvisionedMembers, upsertProvisionedGroup,
} from "../admin/group-provisioning";
import { ScimError } from "./scim";

const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const G = schema.mailGroups;
type GroupRow = typeof G.$inferSelect;

async function scimGroup(orgId: string, id: string): Promise<GroupRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ScimError(404, "Group not found");
  const g = await getDb().query.mailGroups.findFirst({ where: and(eq(G.id, id), eq(G.orgId, orgId), eq(G.provisionedBy, "scim")) });
  if (!g) throw new ScimError(404, "Group not found");
  return g;
}

async function toScim(g: GroupRow, withMembers = true) {
  const members = withMembers ? await getDb().select({ userId: schema.users.id, email: schema.users.email })
    .from(schema.mailGroupMembers)
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.mailboxId, schema.mailGroupMembers.mailboxId), eq(schema.mailboxAccess.permission, "owner")))
    .innerJoin(schema.users, eq(schema.users.id, schema.mailboxAccess.userId))
    .where(eq(schema.mailGroupMembers.groupId, g.id)) : [];
  const origin = env().APP_ORIGIN.replace(/\/$/, "");
  return {
    schemas: [GROUP_SCHEMA], id: g.id, externalId: g.externalId ?? undefined, displayName: g.name,
    ...(withMembers ? { members: members.map((m) => ({ value: m.userId, display: m.email, $ref: `${origin}/api/scim/v2/Users/${m.userId}` })) } : {}),
    meta: { resourceType: "Group", created: g.createdAt.toISOString(), location: `${origin}/api/scim/v2/Groups/${g.id}` },
  };
}

/** Member user ids → their own mailboxes; ids that aren't people in this organization are refused. */
async function mailboxesFor(orgId: string, userIds: string[]) {
  const ids = [...new Set(userIds.filter((v) => /^[0-9a-f-]{36}$/i.test(v)))];
  const map = await ownMailboxesOf(orgId, ids);
  const unknown = userIds.filter((v) => !map.has(v));
  if (unknown.length) throw new ScimError(400, `Unknown member: ${unknown[0]}`, "invalidValue");
  return [...map.values()];
}

export async function listGroups(orgId: string, query: URLSearchParams) {
  const startIndex = Math.max(1, Number(query.get("startIndex") ?? 1) || 1);
  const count = Math.min(200, Math.max(0, Number(query.get("count") ?? 100) || 0));
  const excludeMembers = (query.get("excludedAttributes") ?? "").split(",").map((s) => s.trim().toLowerCase()).includes("members");
  const conds = [eq(G.orgId, orgId), eq(G.provisionedBy, "scim")];
  const filter = query.get("filter")?.trim();
  if (filter) {
    const f = filter.match(/^(displayName|externalId)\s+eq\s+"([^"]*)"$/i);
    if (!f) throw new ScimError(400, `Unsupported filter: ${filter.slice(0, 100)}`, "invalidFilter");
    conds.push(f[1]!.toLowerCase() === "externalid" ? eq(G.externalId, f[2]!) : ilike(G.name, f[2]!.replace(/[%_\\]/g, (c) => `\\${c}`)));
  }
  const where = and(...conds);
  const [{ n }] = (await getDb().select({ n: sql<number>`count(*)::int` }).from(G).where(where)) as [{ n: number }];
  const rows = count ? await getDb().select().from(G).where(where).orderBy(asc(G.createdAt)).limit(count).offset(startIndex - 1) : [];
  return { schemas: [LIST_SCHEMA], totalResults: n, startIndex, itemsPerPage: rows.length, Resources: await Promise.all(rows.map((g) => toScim(g, !excludeMembers))) };
}

export async function getGroup(orgId: string, id: string) {
  return toScim(await scimGroup(orgId, id));
}

const groupBody = z.object({
  displayName: z.string().trim().min(1, "displayName is required").max(200),
  externalId: z.string().max(255).optional(),
  members: z.array(z.object({ value: z.string() }).passthrough()).max(2000).default([]),
}).passthrough();

export async function createGroup(orgId: string, raw: unknown) {
  const b = groupBody.parse(raw);
  const mailboxIds = await mailboxesFor(orgId, b.members.map((m) => m.value));
  // Identity providers don't always send an externalId; the group's own id stands in until they do.
  const externalId = b.externalId ?? `scim:${crypto.randomUUID()}`;
  const g = await upsertProvisionedGroup(orgId, "scim", { externalId, name: b.displayName });
  if (!g.created) throw new ScimError(409, "A group with this externalId already exists", "uniqueness");
  await setProvisionedMembers(orgId, g.id, mailboxIds);
  return toScim(g);
}

export async function replaceGroup(orgId: string, id: string, raw: unknown) {
  const g = await scimGroup(orgId, id);
  const b = groupBody.parse(raw);
  if (b.displayName !== g.name) await getDb().update(G).set({ name: b.displayName.slice(0, 100) }).where(eq(G.id, g.id));
  if (b.externalId && b.externalId !== g.externalId) await getDb().update(G).set({ externalId: b.externalId }).where(eq(G.id, g.id));
  await setProvisionedMembers(orgId, g.id, await mailboxesFor(orgId, b.members.map((m) => m.value)));
  return toScim((await scimGroup(orgId, id)));
}

const patchBody = z.object({ Operations: z.array(z.object({ op: z.string(), path: z.string().optional(), value: z.unknown().optional() })).min(1).max(100) }).passthrough();
const memberValues = (v: unknown): string[] => (Array.isArray(v) ? v : v ? [v] : []).map((m) => (typeof m === "object" && m && "value" in m ? String((m as { value: unknown }).value) : String(m)));

/** PATCH as Okta and Entra ID send it: add / remove / replace members, rename. */
export async function patchGroup(orgId: string, id: string, raw: unknown) {
  const g = await scimGroup(orgId, id);
  const { Operations } = patchBody.parse(raw);
  for (const o of Operations) {
    const op = o.op.toLowerCase();
    const path = (o.path ?? "").trim();
    // members[value eq "id"] (remove one member, as Entra ID sends it)
    const one = path.match(/^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/i);
    if (one && op === "remove") { await removeProvisionedMembers(orgId, g.id, await mailboxesFor(orgId, [one[1]!]).catch(() => [])); continue; }
    if (path.toLowerCase() === "members") {
      const values = memberValues(o.value);
      if (op === "add") await addProvisionedMembers(orgId, g.id, await mailboxesFor(orgId, values));
      else if (op === "remove") await removeProvisionedMembers(orgId, g.id, values.length ? await mailboxesFor(orgId, values).catch(() => []) : (await getDb().select({ id: schema.mailGroupMembers.mailboxId }).from(schema.mailGroupMembers).where(eq(schema.mailGroupMembers.groupId, g.id))).map((r) => r.id));
      else if (op === "replace") await setProvisionedMembers(orgId, g.id, await mailboxesFor(orgId, values));
      else throw new ScimError(400, `Unsupported op ${o.op}`, "invalidSyntax");
      continue;
    }
    const attrs: [string, unknown][] = path ? [[path, o.value]] : Object.entries((o.value ?? {}) as Record<string, unknown>);
    for (const [k, v] of attrs) {
      const key = k.toLowerCase();
      if (key === "displayname" && (op === "replace" || op === "add")) await getDb().update(G).set({ name: String(v ?? "").trim().slice(0, 100) || g.name }).where(eq(G.id, g.id));
      else if (key === "externalid" && (op === "replace" || op === "add")) await getDb().update(G).set({ externalId: String(v ?? "") || g.externalId }).where(eq(G.id, g.id));
      else if (key === "members") {
        const values = memberValues(v);
        if (op === "add") await addProvisionedMembers(orgId, g.id, await mailboxesFor(orgId, values));
        else if (op === "replace") await setProvisionedMembers(orgId, g.id, await mailboxesFor(orgId, values));
      }
    }
  }
  return toScim(await scimGroup(orgId, id));
}

export async function deleteGroup(orgId: string, id: string) {
  const g = await scimGroup(orgId, id);
  await deleteProvisionedGroup(orgId, "scim", g.id);
}
