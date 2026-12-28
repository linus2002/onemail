/**
 * Admin console → Mail policies: the organization's mail rules (mail/org-mail-rules.ts), with a test ("would this
 * message match?"), and encrypted delivery (mail/strict-tls.ts). Needs the "policies" permission (roles.ts); every
 * change is audit-logged. Lock / hide settings and apps per policy live in the policies themselves (policies.ts).
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { lockOrgPolicies, setOrgPolicy } from "../platform/org-policies";
import { domainOf } from "../mail/address";
import { orgDomainNames } from "../mail/policy";
import { clearMailRulesCache, evaluateMailRules, mailRulesSchema, parseMailRules, type MailRule } from "../mail/org-mail-rules";
import { clearStrictTlsCache, parseStrictTls, strictTlsSchema, type StrictTls } from "../mail/strict-tls";
import { adminContext, type AdminCtx } from "./admin";
import type { RouteRegistrar } from "../api/router";

// ================================================================ mail rules
async function orgPolicies(orgId: string): Promise<Record<string, unknown>> {
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId), columns: { policies: true } });
  return (org?.policies ?? {}) as Record<string, unknown>;
}

export async function getMailRules(ctx: AdminCtx): Promise<MailRule[]> {
  return parseMailRules((await orgPolicies(ctx.orgId)).mailRules);
}

export async function saveMailRules(ctx: AdminCtx, raw: unknown): Promise<MailRule[]> {
  const list = mailRulesSchema.parse((raw as { rules?: unknown } | null)?.rules ?? raw);
  // "Deliver to a different mailbox" is for a mailbox of this organization.
  const own = await orgDomainNames(ctx.orgId);
  for (const r of list) {
    if (r.action.type === "redirect" && !own.has(domainOf(r.action.address))) {
      throw new AppError("invalid_input", `${r.name}: deliver to an address on one of your organization's domains`);
    }
  }
  const rules: MailRule[] = list.map((r) => ({ ...r, id: r.id ?? randomUUID() }));
  await getDb().transaction(async (tx) => {
    const policies = await lockOrgPolicies(tx, ctx.orgId);
    if (!policies) throw notFound("Organization");
    await setOrgPolicy(tx, ctx.orgId, "mailRules", { rules });
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.mail_rules.update", targetType: "org", targetId: ctx.orgId,
      meta: { count: rules.length, rules: rules.map((r) => ({ name: r.name, enabled: r.enabled, direction: r.direction, action: r.action.type })) } }, tx);
  });
  clearMailRulesCache(ctx.orgId);
  return rules;
}

const testSchema = z.object({
  direction: z.enum(["inbound", "outbound"]),
  sender: z.string().trim().max(320).default(""),
  recipient: z.string().trim().max(320).default(""),
  subject: z.string().max(998).default(""),
  /** The rules being edited (not saved yet); the saved ones when left out. */
  rules: z.unknown().optional(),
});

/** Which rules a message would match, in order, and what would happen to it. Nothing is recorded. */
export async function testMailRules(ctx: AdminCtx, raw: unknown) {
  const v = testSchema.parse(raw);
  const rules = v.rules === undefined ? await getMailRules(ctx) : mailRulesSchema.parse(v.rules).map((r, i) => ({ ...r, id: r.id ?? `new-${i}` }));
  const o = evaluateMailRules(rules, v.direction, { senders: v.sender ? [v.sender.toLowerCase()] : [], recipients: v.recipient ? [v.recipient.toLowerCase()] : [], subject: v.subject });
  return {
    matched: o.matched.map((r) => ({ id: r.id, name: r.name, action: r.action.type })),
    result: o.reject ? "reject" : o.quarantine ? "quarantine" : o.redirect ? "redirect" : "deliver",
    rejectMessage: o.reject?.message ?? null, redirectTo: o.redirect?.address ?? null, tags: o.tags, headers: o.headers, bcc: o.bcc,
  };
}

// ================================================================ encrypted delivery
export async function getStrictTls(ctx: AdminCtx): Promise<StrictTls> {
  return parseStrictTls((await orgPolicies(ctx.orgId)).strictTls);
}

export async function saveStrictTls(ctx: AdminCtx, raw: unknown): Promise<StrictTls> {
  const v = strictTlsSchema.parse(raw);
  // One entry per domain (the stricter certificate setting wins).
  const out = new Map<string, boolean>();
  for (const e of v.outbound) out.set(e.domain, (out.get(e.domain) ?? false) || e.verifyCertificate);
  const next: StrictTls = {
    outbound: [...out].map(([domain, verifyCertificate]) => ({ domain, verifyCertificate })),
    inbound: [...new Set(v.inbound.map((e) => e.domain))].map((domain) => ({ domain })),
  };
  await getDb().transaction(async (tx) => {
    const policies = await lockOrgPolicies(tx, ctx.orgId);
    if (!policies) throw notFound("Organization");
    await setOrgPolicy(tx, ctx.orgId, "strictTls", next);
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.strict_tls.update", targetType: "org", targetId: ctx.orgId, meta: next }, tx);
  });
  clearStrictTlsCache();
  return next;
}

// ================================================================ routes
export function registerPolicyControlRoutes(route: RouteRegistrar) {
  route("GET", "admin/mail-rules", async ({ user }) => ({ rules: await getMailRules(await adminContext(user.userId)) }));
  route("PUT", "admin/mail-rules", async ({ user, body }) => ({ rules: await saveMailRules(await adminContext(user.userId), body) }));
  route("POST", "admin/mail-rules/test", async ({ user, body }) => testMailRules(await adminContext(user.userId), body));
  route("GET", "admin/strict-tls", async ({ user }) => getStrictTls(await adminContext(user.userId)));
  route("PUT", "admin/strict-tls", async ({ user, body }) => saveStrictTls(await adminContext(user.userId), body));
}
