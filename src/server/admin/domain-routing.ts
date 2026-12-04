/**
 * Admin console → Domains: domain aliases and catch-all addresses.
 *
 *  - Domain alias: mail to name@alias is delivered as name@target (people, email
 *    aliases, groups and the target's catch-all). An alias domain has no
 *    addresses of its own, can't be primary, and aliases never chain.
 *  - Catch-all: mail to an address on the domain that matches nothing else goes
 *    to one mailbox (a person's or a shared mailbox) of the organization.
 *
 * Both only take effect once the domain's ownership is verified (see resolveRecipient).
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { adminContext, type AdminCtx } from "./admin";
import type { RouteRegistrar } from "../api/router";
import { setDomainBimi } from "../mail/bimi";

const uuid = z.string().uuid();

async function orgDomain(ctx: AdminCtx, id: string) {
  const d = await getDb().query.domains.findFirst({ where: and(eq(schema.domains.id, id), eq(schema.domains.orgId, ctx.orgId)) });
  if (!d) throw notFound("Domain");
  return d;
}

/** Why a domain can't become an alias (it holds addresses of its own), or null. */
async function addressesOnDomain(ctx: AdminCtx, d: { id: string; name: string }): Promise<string | null> {
  const db = getDb();
  if (await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.domainId, d.id) })) return "It has mailboxes. Move or remove them first.";
  if (await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.domainId, d.id) })) return "It has groups. Delete them first.";
  const suffix = `%@${d.name.replace(/[%_\\]/g, "\\$&")}`;
  if ((await db.execute(sql`select 1 from mailbox_aliases a join mailboxes b on b.id = a.mailbox_id where b.org_id = ${ctx.orgId} and a.address like ${suffix}`)).rows.length) return "It has email aliases. Remove them first.";
  if ((await db.execute(sql`select 1 from auth_tokens where org_id = ${ctx.orgId} and kind = 'org_invite' and used_at is null and expires_at > now() and email like ${suffix}`)).rows.length) return "It has pending invitations. Revoke them first.";
  return null;
}

export async function setDomainAlias(ctx: AdminCtx, domainId: string, targetId: string | null) {
  const db = getDb();
  const d = await orgDomain(ctx, domainId);
  if (targetId === null) {
    if (!d.aliasOfDomainId) return { ok: true };
    await db.update(schema.domains).set({ aliasOfDomainId: null }).where(eq(schema.domains.id, d.id));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.alias_remove", targetType: "domain", targetId: d.id, meta: { name: d.name } });
    return { ok: true };
  }
  const target = await orgDomain(ctx, targetId);
  if (target.id === d.id) throw new AppError("invalid_input", "A domain can't be an alias of itself");
  if (target.aliasOfDomainId) throw new AppError("invalid_input", `${target.name} is itself a domain alias. Choose the domain it points to.`);
  if (d.isPrimary) throw new AppError("invalid_input", "The primary domain can't be an alias. Make another domain primary first.");
  if (d.catchAllMailboxId) throw new AppError("invalid_input", "Turn off this domain's catch-all first (the target domain's catch-all applies to an alias)");
  if (await db.query.domains.findFirst({ where: eq(schema.domains.aliasOfDomainId, d.id) })) throw new AppError("invalid_input", `Other domains are aliases of ${d.name}. Aliases can't point at an alias.`);
  const busy = await addressesOnDomain(ctx, d);
  if (busy) throw new AppError("invalid_input", `${d.name} can't become an alias: ${busy}`);
  // Conditional update: a concurrent change (another alias pointed here, catch-all set) loses.
  const done = await db.update(schema.domains).set({ aliasOfDomainId: target.id }).where(and(
    eq(schema.domains.id, d.id), eq(schema.domains.isPrimary, false), isNull(schema.domains.catchAllMailboxId),
    sql`not exists (select 1 from domains o where o.alias_of_domain_id = ${d.id})`,
  )).returning({ id: schema.domains.id });
  if (!done.length) throw new AppError("conflict", "The domain changed meanwhile. Reload and try again.");
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.alias_set", targetType: "domain", targetId: d.id, meta: { name: d.name, target: target.name } });
  return { ok: true };
}

export async function setCatchAll(ctx: AdminCtx, domainId: string, mailboxId: string | null) {
  const db = getDb();
  const d = await orgDomain(ctx, domainId);
  if (mailboxId === null) {
    if (!d.catchAllMailboxId) return { ok: true };
    await db.update(schema.domains).set({ catchAllMailboxId: null }).where(eq(schema.domains.id, d.id));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.catch_all_remove", targetType: "domain", targetId: d.id, meta: { name: d.name } });
    return { ok: true };
  }
  if (d.aliasOfDomainId) throw new AppError("invalid_input", "An alias domain uses its target domain's catch-all");
  const mb = await db.query.mailboxes.findFirst({ where: and(eq(schema.mailboxes.id, mailboxId), eq(schema.mailboxes.orgId, ctx.orgId)) });
  if (!mb) throw notFound("Mailbox");
  if (mb.disabledAt) throw new AppError("invalid_input", "That mailbox is turned off");
  const done = await db.update(schema.domains).set({ catchAllMailboxId: mb.id }).where(and(eq(schema.domains.id, d.id), isNull(schema.domains.aliasOfDomainId))).returning({ id: schema.domains.id });
  if (!done.length) throw new AppError("conflict", "The domain changed meanwhile. Reload and try again.");
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.catch_all_set", targetType: "domain", targetId: d.id, meta: { name: d.name, mailbox: mb.address } });
  return { ok: true };
}

/** Mailboxes that can receive a catch-all: active personal and shared mailboxes of the organization. */
export async function catchAllTargets(ctx: AdminCtx) {
  return getDb().select({ id: schema.mailboxes.id, address: schema.mailboxes.address, displayName: schema.mailboxes.displayName, kind: schema.mailboxes.kind })
    .from(schema.mailboxes).where(and(eq(schema.mailboxes.orgId, ctx.orgId), isNull(schema.mailboxes.disabledAt))).orderBy(asc(schema.mailboxes.address));
}

export const disclaimerSchema = z.object({ text: z.string().trim().max(2000), externalOnly: z.boolean().default(true) }).nullable();

/** Footer for mail sent from the domain (plain text; empty text turns it off). */
export async function setDisclaimer(ctx: AdminCtx, domainId: string, raw: unknown) {
  const d = await orgDomain(ctx, domainId);
  const v = disclaimerSchema.parse(raw);
  const disclaimer = v && v.text ? v : null;
  await getDb().update(schema.domains).set({ disclaimer }).where(eq(schema.domains.id, d.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: disclaimer ? "admin.domain.disclaimer" : "admin.domain.disclaimer_remove", targetType: "domain", targetId: d.id, meta: { name: d.name, externalOnly: disclaimer?.externalOnly } });
  return { ok: true };
}

export function registerDomainRoutingRoutes(route: RouteRegistrar) {
  route("PUT", "admin/domains/:id/disclaimer", async ({ user, params, body }) => setDisclaimer(await adminContext(user.userId), uuid.parse(params.id!), (body as { disclaimer?: unknown } | null)?.disclaimer ?? null));
  route("PUT", "admin/domains/:id/bimi", async ({ user, params, body }) => setDomainBimi(await adminContext(user.userId), uuid.parse(params.id!), body));
  route("GET", "admin/domains/catch-all-targets", async ({ user }) => catchAllTargets(await adminContext(user.userId)));
  route("PUT", "admin/domains/:id/alias", async ({ user, params, body }) => {
    const { targetId } = z.object({ targetId: uuid.nullable() }).parse(body);
    return setDomainAlias(await adminContext(user.userId), uuid.parse(params.id!), targetId);
  });
  route("PUT", "admin/domains/:id/catch-all", async ({ user, params, body }) => {
    const { mailboxId } = z.object({ mailboxId: uuid.nullable() }).parse(body);
    return setCatchAll(await adminContext(user.userId), uuid.parse(params.id!), mailboxId);
  });
}
