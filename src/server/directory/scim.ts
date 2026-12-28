/**
 * SCIM 2.0 user provisioning (RFC 7643 / 7644) for identity providers such as Okta, Microsoft Entra ID,
 * OneLogin and JumpCloud. Base URL: <APP_ORIGIN>/api/scim/v2, authenticated with a bearer token an
 * administrator creates in Admin → Directory sync (stored as a hash, shown once).
 *
 * Users:
 * - userName is the email address. Creating a user makes an account and mailbox when the address is on
 *   one of the organization's domains (an alias domain stands for its target). New accounts have no
 *   Bishnoi password: people sign in with single sign-on (or a reset link from an administrator).
 * - Existing people are found by userName (the identity provider's "match existing users"), and become
 *   SCIM-managed when the provider updates them.
 * - active = false (PUT / PATCH) or DELETE suspends the person and ends their sessions; nothing is deleted.
 *   active = true restores them. The super admin can't be suspended through SCIM.
 * - Email addresses aren't changed through SCIM (they are the mailbox address).
 * Groups: see scim-groups.ts.
 */
import { and, asc, eq, ilike, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb, schema } from "../db";
import { allowUnverifiedDomainAccounts, env } from "../env";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { hashToken, randomToken } from "../security/crypto";
import { createMailbox } from "../org/provisioning";
import { accessFor } from "../admin/roles";
import { dropDelegatedForwardingForUser } from "../auth/authz";
import { chatAccessChanged } from "../chat/service";

export const SCIM_PASSWORD_HASH = "!scim"; // never matches a password
const MAX_TOKENS = 10;
const U = schema.users;
const M = schema.orgMembers;
const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

// ---------------------------------------------------------------- tokens (admin console)

export async function listScimTokens(orgId: string) {
  return getDb().select({ id: schema.scimTokens.id, name: schema.scimTokens.name, createdAt: schema.scimTokens.createdAt, lastUsedAt: schema.scimTokens.lastUsedAt })
    .from(schema.scimTokens).where(and(eq(schema.scimTokens.orgId, orgId), isNull(schema.scimTokens.revokedAt))).orderBy(asc(schema.scimTokens.createdAt));
}

export async function createScimToken(orgId: string, actorUserId: string, rawName: unknown) {
  const name = z.string().trim().min(1, "Give the token a name").max(60).parse(rawName);
  if ((await listScimTokens(orgId)).length >= MAX_TOKENS) throw new AppError("invalid_input", `At most ${MAX_TOKENS} SCIM tokens`);
  const token = `scim_${randomToken(32)}`;
  const [row] = await getDb().insert(schema.scimTokens).values({ orgId, name, tokenHash: hashToken(token), createdBy: actorUserId }).returning({ id: schema.scimTokens.id });
  await audit({ orgId, actorUserId, action: "admin.scim.token_create", targetType: "scim_token", targetId: row!.id, meta: { name } });
  return { id: row!.id, name, token, baseUrl: `${env().APP_ORIGIN.replace(/\/$/, "")}/api/scim/v2` };
}

export async function revokeScimToken(orgId: string, actorUserId: string, id: string) {
  const res = await getDb().update(schema.scimTokens).set({ revokedAt: new Date() })
    .where(and(eq(schema.scimTokens.id, id), eq(schema.scimTokens.orgId, orgId), isNull(schema.scimTokens.revokedAt))).returning({ name: schema.scimTokens.name });
  if (!res.length) throw new AppError("not_found", "Token not found");
  await audit({ orgId, actorUserId, action: "admin.scim.token_revoke", targetType: "scim_token", targetId: id, meta: { name: res[0]!.name } });
}

// ---------------------------------------------------------------- protocol helpers

export class ScimError extends Error {
  constructor(public status: number, message: string, public scimType?: string) { super(message); }
}

export function scimResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  if (status === 204) return new NextResponse(null, { status });
  return NextResponse.json(body, { status, headers: { "Content-Type": "application/scim+json", "Cache-Control": "no-store", ...headers } });
}

export function scimErrorResponse(e: unknown) {
  if (e instanceof ScimError) return scimResponse({ schemas: [ERROR_SCHEMA], status: String(e.status), ...(e.scimType ? { scimType: e.scimType } : {}), detail: e.message }, e.status);
  if (e instanceof z.ZodError) return scimResponse({ schemas: [ERROR_SCHEMA], status: "400", scimType: "invalidValue", detail: e.issues[0]?.message ?? "Invalid request" }, 400);
  if (e instanceof AppError) return scimResponse({ schemas: [ERROR_SCHEMA], status: String(e.status), detail: e.message }, e.status);
  console.error("[scim] unhandled", e);
  return scimResponse({ schemas: [ERROR_SCHEMA], status: "500", detail: "Internal error" }, 500);
}

/** The organization a bearer token belongs to; throws 401 for a missing, unknown or revoked token. */
export async function scimOrg(authorization: string | null): Promise<string> {
  const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) throw new ScimError(401, "Missing bearer token");
  const row = await getDb().query.scimTokens.findFirst({ where: and(eq(schema.scimTokens.tokenHash, hashToken(token)), isNull(schema.scimTokens.revokedAt)) });
  if (!row) throw new ScimError(401, "Invalid or revoked token");
  // A token lasts only as long as the person who made it can still manage the directory: someone who
  // left, or lost the role, doesn't keep provisioning power through a copy of it.
  if (row.createdBy) {
    const m = await getDb().query.orgMembers.findFirst({ where: and(eq(M.orgId, row.orgId), eq(M.userId, row.createdBy), eq(M.status, "active")) });
    const u = m && await getDb().query.users.findFirst({ where: eq(U.id, row.createdBy) });
    if (!m || !u || u.status !== "active" || !(await accessFor(m)).permissions.has("directory")) throw new ScimError(401, "This token's creator no longer manages the directory; make a new token");
  }
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) await getDb().update(schema.scimTokens).set({ lastUsedAt: new Date() }).where(eq(schema.scimTokens.id, row.id));
  return row.orgId;
}

type Member = { u: typeof U.$inferSelect; m: typeof M.$inferSelect };

function toScim(x: Member) {
  const [givenName, ...rest] = x.u.displayName.split(/\s+/);
  return {
    schemas: [USER_SCHEMA], id: x.u.id, ...(x.u.scimExternalId ? { externalId: x.u.scimExternalId } : {}),
    userName: x.u.email, displayName: x.u.displayName,
    name: { formatted: x.u.displayName, givenName: givenName ?? "", familyName: rest.join(" ") },
    emails: [{ value: x.u.email, type: "work", primary: true }],
    active: x.u.status === "active" && x.m.status === "active",
    meta: { resourceType: "User", created: x.u.createdAt.toISOString(), lastModified: (x.u.updatedAt ?? x.u.createdAt).toISOString(), location: `${env().APP_ORIGIN.replace(/\/$/, "")}/api/scim/v2/Users/${x.u.id}` },
  };
}

async function member(orgId: string, id: string): Promise<Member> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ScimError(404, "User not found");
  const [row] = await getDb().select({ u: U, m: M }).from(M).innerJoin(U, eq(U.id, M.userId)).where(and(eq(M.orgId, orgId), eq(U.id, id))).limit(1);
  if (!row || row.u.status === "deleted") throw new ScimError(404, "User not found");
  return row;
}

const nameOf = (b: { displayName?: string; name?: { formatted?: string; givenName?: string; familyName?: string } }) =>
  (b.displayName || b.name?.formatted || [b.name?.givenName, b.name?.familyName].filter(Boolean).join(" ")).trim().slice(0, 100);

const userBody = z.object({
  userName: z.string().trim().toLowerCase().email("userName must be the person's email address").max(320),
  externalId: z.string().max(255).optional(),
  displayName: z.string().max(200).optional(),
  name: z.object({ formatted: z.string().max(200).optional(), givenName: z.string().max(100).optional(), familyName: z.string().max(100).optional() }).partial().optional(),
  active: z.boolean().optional(),
}).passthrough();

// ---------------------------------------------------------------- Users

export async function listUsers(orgId: string, query: URLSearchParams) {
  const startIndex = Math.max(1, Number(query.get("startIndex") ?? 1) || 1);
  const count = Math.min(200, Math.max(0, Number(query.get("count") ?? 100) || 0));
  const filter = query.get("filter")?.trim();
  const conds = [eq(M.orgId, orgId), sql`${U.status} <> 'deleted'`];
  if (filter) {
    // The filters identity providers send: userName / emails / externalId equality.
    const f = filter.match(/^(userName|emails(?:\.value)?|externalId)\s+eq\s+"([^"]*)"$/i);
    if (!f) throw new ScimError(400, `Unsupported filter: ${filter.slice(0, 100)}`, "invalidFilter");
    conds.push(f[1]!.toLowerCase() === "externalid" ? eq(U.scimExternalId, f[2]!) : ilike(U.email, f[2]!.replace(/[%_\\]/g, (c) => `\\${c}`)));
  }
  const where = and(...conds);
  const [{ n }] = (await getDb().select({ n: sql<number>`count(*)::int` }).from(M).innerJoin(U, eq(U.id, M.userId)).where(where)) as [{ n: number }];
  const rows = count ? await getDb().select({ u: U, m: M }).from(M).innerJoin(U, eq(U.id, M.userId)).where(where).orderBy(asc(U.createdAt)).limit(count).offset(startIndex - 1) : [];
  return { schemas: [LIST_SCHEMA], totalResults: n, startIndex, itemsPerPage: rows.length, Resources: rows.map(toScim) };
}

export async function getUser(orgId: string, id: string) {
  return toScim(await member(orgId, id));
}

export async function createUser(orgId: string, raw: unknown) {
  const b = userBody.parse(raw);
  const db = getDb();
  const existing = await db.query.users.findFirst({ where: eq(U.email, b.userName) });
  if (existing) throw new ScimError(409, "A user with this userName already exists", "uniqueness");
  const [local, domainName] = b.userName.split("@") as [string, string];
  const domains = await db.select().from(schema.domains).where(eq(schema.domains.orgId, orgId));
  let domain = domains.find((d) => d.name.toLowerCase() === domainName);
  if (domain?.aliasOfDomainId) domain = domains.find((d) => d.id === domain!.aliasOfDomainId);
  if (!domain) throw new ScimError(400, `${domainName} isn't one of this organization's domains`, "invalidValue");
  // Accounts go only on domains the organization has verified (org/provisioning.ts assertDomainUsable).
  if (!domain.verifiedAt && !allowUnverifiedDomainAccounts()) throw new ScimError(400, `${domain.name} isn't verified yet: verify it in the admin console before provisioning people on it`, "invalidValue");
  const address = `${local}@${domain.name}`.toLowerCase();
  const taken = (await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, address) })) ?? (await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, address) }))
    ?? (await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.address, address) })) ?? (await db.query.users.findFirst({ where: eq(U.email, address) }));
  if (taken) throw new ScimError(409, "The address is already used by a mailbox, alias or group", "uniqueness");
  const org = (await db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) }))!;
  const displayName = nameOf(b) || address;
  const active = b.active !== false;
  const userId = await db.transaction(async (tx) => {
    const [u] = await tx.insert(U).values({ email: address, passwordHash: SCIM_PASSWORD_HASH, displayName, emailVerifiedAt: new Date(), scimManaged: true, scimExternalId: b.externalId ?? null, status: active ? "active" : "suspended" }).returning({ id: U.id });
    await tx.insert(M).values({ orgId, userId: u!.id, role: "user", status: active ? "active" : "suspended" });
    await createMailbox(tx, { orgId, domainId: domain!.id, address, displayName, quotaBytes: org.defaultQuotaBytes, ownerUserId: u!.id });
    return u!.id;
  });
  await audit({ orgId, action: "scim.user_create", targetType: "user", targetId: userId, meta: { email: address, active } });
  return toScim(await member(orgId, userId));
}

async function setActive(orgId: string, x: Member, active: boolean) {
  const isActive = x.u.status === "active" && x.m.status === "active";
  if (active === isActive) return;
  if (!active && x.m.role === "super_admin") throw new ScimError(400, "The organization's super admin can't be deactivated through SCIM", "mutability");
  // A SCIM token can be made by a custom directory role: it acts only on people without admin access, either way
  // (reactivating an administrator the super admin suspended is as much a change of their access).
  if (x.m.role !== "user" || x.m.customRoleId) throw new ScimError(400, `Administrators can't be ${active ? "reactivated" : "deactivated"} through SCIM; change their access in the admin console`, "mutability");
  const status = active ? "active" as const : "suspended" as const;
  await getDb().transaction(async (tx) => {
    await tx.update(M).set({ status }).where(and(eq(M.orgId, orgId), eq(M.userId, x.u.id)));
    await tx.update(U).set({ status, updatedAt: new Date() }).where(eq(U.id, x.u.id));
    if (!active) {
      await tx.update(schema.sessions).set({ revokedAt: new Date() }).where(and(eq(schema.sessions.userId, x.u.id), isNull(schema.sessions.revokedAt)));
      await dropDelegatedForwardingForUser(tx, x.u.id);
    }
    // Their open event streams reload chat access now (stop or resume chat events), not on the next refresh.
    await chatAccessChanged([x.u.id], tx);
  });
  await audit({ orgId, action: active ? "scim.user_restore" : "scim.user_suspend", targetType: "user", targetId: x.u.id, meta: { email: x.u.email } });
}

async function applyChanges(orgId: string, x: Member, c: { displayName?: string; externalId?: string | null; active?: boolean; userName?: string }) {
  if (c.userName && c.userName.toLowerCase() !== x.u.email.toLowerCase()) throw new ScimError(400, "userName (the email address) can't be changed through SCIM", "mutability");
  // Administrators (and custom-role holders) aren't managed through SCIM: a token a directory role made must not
  // rename them or relink them to another directory identity. Identity providers push whole records, so their
  // name and externalId are left as they are without failing the request (a real change of "active" still fails).
  if (x.m.role !== "user" || x.m.customRoleId) {
    // First link only: an administrator never linked to the directory gets its id (so the identity provider finds
    // them again); an existing link is never replaced.
    if (c.externalId && !x.u.scimExternalId) await getDb().update(U).set({ scimExternalId: c.externalId, updatedAt: new Date() }).where(and(eq(U.id, x.u.id), isNull(U.scimExternalId)));
    if (c.active !== undefined) await setActive(orgId, x, c.active);
    return;
  }
  const patch: Partial<typeof U.$inferInsert> = { scimManaged: true };
  if (c.displayName && c.displayName !== x.u.displayName) patch.displayName = c.displayName.slice(0, 100);
  if (c.externalId !== undefined) patch.scimExternalId = c.externalId;
  await getDb().update(U).set({ ...patch, updatedAt: new Date() }).where(eq(U.id, x.u.id));
  if (patch.displayName) await getDb().update(schema.mailboxes).set({ displayName: patch.displayName })
    .where(sql`${schema.mailboxes.id} in (select mailbox_id from mailbox_access where user_id = ${x.u.id} and permission = 'owner')`);
  if (c.active !== undefined) await setActive(orgId, x, c.active);
}

/** PUT: replace the user's attributes. */
export async function replaceUser(orgId: string, id: string, raw: unknown) {
  const x = await member(orgId, id);
  const b = userBody.parse(raw);
  await applyChanges(orgId, x, { userName: b.userName, displayName: nameOf(b) || undefined, externalId: b.externalId ?? null, active: b.active });
  return toScim(await member(orgId, id));
}

const patchBody = z.object({
  schemas: z.array(z.string()).optional(),
  Operations: z.array(z.object({ op: z.string(), path: z.string().optional(), value: z.unknown().optional() })).min(1).max(50),
});
const asBool = (v: unknown) => (typeof v === "boolean" ? v : typeof v === "string" ? v.toLowerCase() === "true" : Boolean(v));

/** PATCH: the operations identity providers actually send (Entra ID, Okta). */
export async function patchUser(orgId: string, id: string, raw: unknown) {
  const x = await member(orgId, id);
  const { Operations, schemas } = patchBody.parse(raw);
  if (schemas && !schemas.includes(PATCH_SCHEMA)) throw new ScimError(400, "Expected a PatchOp request", "invalidSyntax");
  const c: { displayName?: string; externalId?: string | null; active?: boolean } = {};
  let given: string | undefined, family: string | undefined;
  for (const o of Operations) {
    const op = o.op.toLowerCase();
    if (op !== "replace" && op !== "add" && op !== "remove") throw new ScimError(400, `Unsupported op ${o.op}`, "invalidSyntax");
    const entries: [string, unknown][] = o.path ? [[o.path, o.value]] : Object.entries((o.value ?? {}) as Record<string, unknown>);
    for (const [rawPath, value] of entries) {
      const path = rawPath.replace(/^urn:ietf:params:scim:schemas:core:2\.0:User:/i, "").toLowerCase();
      if (path === "active") c.active = op === "remove" ? false : asBool(value);
      else if (path === "displayname") c.displayName = String(value ?? "").trim() || undefined;
      else if (path === "name.formatted") c.displayName = String(value ?? "").trim() || undefined;
      else if (path === "name.givenname") given = String(value ?? "");
      else if (path === "name.familyname") family = String(value ?? "");
      else if (path === "name" && value && typeof value === "object") { const n = value as { givenName?: string; familyName?: string; formatted?: string }; if (n.formatted) c.displayName = n.formatted; given = n.givenName ?? given; family = n.familyName ?? family; }
      else if (path === "externalid") c.externalId = op === "remove" ? null : String(value ?? "");
      // Anything else (title, phone numbers, emails, enterprise extension…) isn't stored here and is accepted as a no-op.
    }
  }
  if (!c.displayName && (given !== undefined || family !== undefined)) {
    const [g0, ...f0] = x.u.displayName.split(/\s+/);
    c.displayName = [given ?? g0, family ?? f0.join(" ")].filter(Boolean).join(" ").trim() || undefined;
  }
  await applyChanges(orgId, x, c);
  return toScim(await member(orgId, id));
}

/** DELETE: suspends (mail and data stay, so an administrator can still decide what to keep). */
export async function deleteUser(orgId: string, id: string) {
  const x = await member(orgId, id);
  await applyChanges(orgId, x, { active: false });
}

// ---------------------------------------------------------------- discovery

export function serviceProviderConfig() {
  return {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
    documentationUri: `${env().APP_ORIGIN.replace(/\/$/, "")}/admin`,
    patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 }, changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
    authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "A token from Admin console → Directory sync → SCIM", primary: true }],
  };
}

export function resourceTypes() {
  const rt = (id: string, endpoint: string, schema: string) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id, name: id, endpoint, schema });
  return { schemas: [LIST_SCHEMA], totalResults: 2, Resources: [rt("User", "/Users", USER_SCHEMA), rt("Group", "/Groups", "urn:ietf:params:scim:schemas:core:2.0:Group")] };
}
