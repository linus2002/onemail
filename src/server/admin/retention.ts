/**
 * Admin console retention: minimum retention period, retention rules
 * (automatic permanent deletion), and legal holds. Org admins only; audit-logged.
 */
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { applyPolicy, previewPolicy, RETENTION_FOLDERS, retentionForOrg, retentionSettingsSchema, runRetention, parseRetention } from "../mail/retention";
import { adminContext, type AdminCtx } from "./admin";
import type { RouteRegistrar } from "../api/router";

const uuid = z.string().uuid();
const MAX_RULES = 50;
/** Tag names (as people see them), and senders: an address, or a domain ("example.com" or "@example.com"). */
const tagList = z.array(z.string().trim().min(1).max(25)).max(50).transform((l) => [...new Set(l.map((t) => t.toLowerCase()))]);
const senderList = z.array(z.string().trim().toLowerCase().max(320).refine((v) => /^@?[a-z0-9.-]+\.[a-z]{2,}$/.test(v) || /^[^\s@]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(v), "Senders must be an email address or a domain such as example.com"))
  .max(200).transform((l) => [...new Set(l.map((v) => v.replace(/^@/, "")))]);
const ruleSchema = z.object({
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  folderKinds: z.array(z.enum(RETENTION_FOLDERS)).min(1, "Choose at least one folder"),
  days: z.number().int().min(1).max(3650),
  appliesToAll: z.boolean().default(true),
  mailboxIds: z.array(uuid).max(5000).default([]),
  tagNames: tagList.default([]),
  senders: senderList.default([]),
});
// No defaults: a partial update (e.g. "Turn off") must not reset who the rule applies to.
const rulePatch = z.object({
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  folderKinds: z.array(z.enum(RETENTION_FOLDERS)).min(1, "Choose at least one folder"),
  days: z.number().int().min(1).max(3650),
  appliesToAll: z.boolean(),
  mailboxIds: z.array(uuid).max(5000),
  tagNames: tagList,
  senders: senderList,
}).partial();

async function orgMailboxes(ctx: AdminCtx, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const rows = await getDb().select({ id: schema.mailboxes.id }).from(schema.mailboxes).where(and(inArray(schema.mailboxes.id, unique), eq(schema.mailboxes.orgId, ctx.orgId)));
  if (rows.length !== unique.length) throw new AppError("invalid_input", "People must belong to this organization");
  return unique;
}

async function orgRule(ctx: AdminCtx, id: string) {
  const r = await getDb().query.retentionPolicies.findFirst({ where: and(eq(schema.retentionPolicies.id, id), eq(schema.retentionPolicies.orgId, ctx.orgId)) });
  if (!r) throw notFound("Retention rule");
  return r;
}

async function assertAboveMinimum(ctx: AdminCtx, days: number) {
  const { minimumDays } = await retentionForOrg(ctx.orgId);
  if (minimumDays && days < minimumDays) throw new AppError("invalid_input", `Rules cannot delete mail sooner than the minimum retention period of ${minimumDays} days`);
}

export async function retentionOverview(ctx: AdminCtx) {
  const db = getDb();
  const settings = await retentionForOrg(ctx.orgId);
  const rules = await db.select().from(schema.retentionPolicies).where(eq(schema.retentionPolicies.orgId, ctx.orgId)).orderBy(asc(schema.retentionPolicies.createdAt));
  const members = rules.length ? await db.select().from(schema.retentionPolicyMembers).where(inArray(schema.retentionPolicyMembers.policyId, rules.map((r) => r.id))) : [];
  const holds = await db.select({ mailboxId: schema.mailboxes.id, address: schema.mailboxes.address, displayName: schema.mailboxes.displayName, legalHoldAt: schema.mailboxes.legalHoldAt, note: schema.mailboxes.legalHoldNote })
    .from(schema.mailboxes).where(and(eq(schema.mailboxes.orgId, ctx.orgId), isNotNull(schema.mailboxes.legalHoldAt))).orderBy(asc(schema.mailboxes.displayName));
  return {
    settings,
    rules: await Promise.all(rules.map(async (r) => ({
      id: r.id, name: r.name, enabled: r.enabled, folderKinds: r.folderKinds, days: r.days, appliesToAll: r.appliesToAll, tagNames: r.tagNames, senders: r.senders,
      mailboxIds: members.filter((m) => m.policyId === r.id).map((m) => m.mailboxId),
      lastRunAt: r.lastRunAt, lastDeleted: r.lastDeleted, matching: await previewPolicy(r),
    }))),
    holds,
  };
}

export async function updateRetentionSettings(ctx: AdminCtx, raw: unknown) {
  const db = getDb();
  // Partial update: settings not sent stay as they are.
  const current = parseRetention(((await db.query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) }))?.policies as { retention?: unknown } | undefined)?.retention);
  const next = retentionSettingsSchema.parse({ ...current, ...(raw as object) });
  if (next.minimumDays) {
    const short = await db.query.retentionPolicies.findFirst({ where: and(eq(schema.retentionPolicies.orgId, ctx.orgId), eq(schema.retentionPolicies.enabled, true)) , orderBy: asc(schema.retentionPolicies.days) });
    if (short && short.days < next.minimumDays) throw new AppError("invalid_input", `The rule "${short.name}" deletes mail after ${short.days} days. Lengthen or turn it off first.`);
  }
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) });
  if (!org) throw notFound("Organization");
  await db.update(schema.organizations).set({ policies: { ...org.policies, retention: next }, updatedAt: new Date() }).where(eq(schema.organizations.id, ctx.orgId));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.retention.settings", targetType: "org", targetId: ctx.orgId, meta: next });
  return next;
}

export async function createRule(ctx: AdminCtx, raw: unknown) {
  const v = ruleSchema.parse(raw);
  const db = getDb();
  await assertAboveMinimum(ctx, v.days);
  const existing = await db.select({ id: schema.retentionPolicies.id }).from(schema.retentionPolicies).where(eq(schema.retentionPolicies.orgId, ctx.orgId));
  if (existing.length >= MAX_RULES) throw new AppError("invalid_input", `An organization can have at most ${MAX_RULES} retention rules`);
  if (!v.appliesToAll && !v.mailboxIds.length) throw new AppError("invalid_input", "Choose the people this rule applies to");
  const ids = await orgMailboxes(ctx, v.appliesToAll ? [] : v.mailboxIds);
  const [r] = await db.insert(schema.retentionPolicies).values({ orgId: ctx.orgId, name: v.name, enabled: v.enabled, folderKinds: v.folderKinds, days: v.days, appliesToAll: v.appliesToAll, tagNames: v.tagNames, senders: v.senders }).returning();
  if (ids.length) await db.insert(schema.retentionPolicyMembers).values(ids.map((mailboxId) => ({ policyId: r!.id, mailboxId })));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.retention.rule_create", targetType: "retention_policy", targetId: r!.id, meta: { name: v.name, days: v.days, folders: v.folderKinds, people: v.appliesToAll ? "all" : ids.length, tags: v.tagNames, senders: v.senders } });
  return r!;
}

export async function updateRule(ctx: AdminCtx, id: string, raw: unknown) {
  const r = await orgRule(ctx, id);
  const v = rulePatch.parse(raw);
  if (v.days !== undefined) await assertAboveMinimum(ctx, v.days);
  else if (v.enabled) await assertAboveMinimum(ctx, r.days);
  const appliesToAll = v.appliesToAll ?? r.appliesToAll;
  const db = getDb();
  await db.transaction(async (tx) => {
    const { mailboxIds, ...cols } = v;
    await tx.update(schema.retentionPolicies).set({ ...cols, updatedAt: new Date() }).where(eq(schema.retentionPolicies.id, r.id));
    if (appliesToAll) await tx.delete(schema.retentionPolicyMembers).where(eq(schema.retentionPolicyMembers.policyId, r.id));
    else if (mailboxIds) {
      if (!mailboxIds.length) throw new AppError("invalid_input", "Choose the people this rule applies to");
      const ids = await orgMailboxes(ctx, mailboxIds);
      await tx.delete(schema.retentionPolicyMembers).where(eq(schema.retentionPolicyMembers.policyId, r.id));
      await tx.insert(schema.retentionPolicyMembers).values(ids.map((mailboxId) => ({ policyId: r.id, mailboxId })));
    }
  });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.retention.rule_update", targetType: "retention_policy", targetId: r.id, meta: { name: v.name ?? r.name, ...v, mailboxIds: v.mailboxIds?.length } });
}

export async function deleteRule(ctx: AdminCtx, id: string) {
  const r = await orgRule(ctx, id);
  await getDb().delete(schema.retentionPolicies).where(eq(schema.retentionPolicies.id, r.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.retention.rule_delete", targetType: "retention_policy", targetId: r.id, meta: { name: r.name } });
}

export async function placeHold(ctx: AdminCtx, mailboxIds: string[], note: string) {
  const ids = await orgMailboxes(ctx, mailboxIds);
  await getDb().update(schema.mailboxes).set({ legalHoldAt: new Date(), legalHoldNote: note.slice(0, 300) || null }).where(inArray(schema.mailboxes.id, ids));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.retention.hold_place", targetType: "org", targetId: ctx.orgId, meta: { count: ids.length, note } });
  return { held: ids.length };
}

export async function releaseHold(ctx: AdminCtx, mailboxId: string) {
  const [id] = await orgMailboxes(ctx, [mailboxId]);
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, id!) });
  if (!mb?.legalHoldAt) throw notFound("Legal hold");
  await getDb().update(schema.mailboxes).set({ legalHoldAt: null, legalHoldNote: null }).where(eq(schema.mailboxes.id, id!));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.retention.hold_release", targetType: "mailbox", targetId: id!, meta: { address: mb.address } });
}

export function registerRetentionRoutes(route: RouteRegistrar) {
  const ctxOf = (userId: string) => adminContext(userId);
  route("GET", "admin/retention", async ({ user }) => retentionOverview(await ctxOf(user.userId)));
  route("PUT", "admin/retention/settings", async ({ user, body }) => updateRetentionSettings(await ctxOf(user.userId), body));
  route("POST", "admin/retention/rules", async ({ user, body }) => createRule(await ctxOf(user.userId), body));
  route("PATCH", "admin/retention/rules/:id", async ({ user, params, body }) => { await updateRule(await ctxOf(user.userId), uuid.parse(params.id), body); return { ok: true }; });
  route("DELETE", "admin/retention/rules/:id", async ({ user, params }) => { await deleteRule(await ctxOf(user.userId), uuid.parse(params.id)); return { ok: true }; });
  route("POST", "admin/retention/rules/:id/run", async ({ user, params }) => {
    const ctx = await ctxOf(user.userId);
    const r = await orgRule(ctx, uuid.parse(params.id));
    return { deleted: await applyPolicy(r) };
  });
  route("POST", "admin/retention/run", async ({ user }) => ({ deleted: await runRetention((await ctxOf(user.userId)).orgId) }));
  route("POST", "admin/retention/holds", async ({ user, body }) => {
    const v = z.object({ mailboxIds: z.array(uuid).min(1).max(5000), note: z.string().max(300).default("") }).parse(body);
    return placeHold(await ctxOf(user.userId), v.mailboxIds, v.note);
  });
  route("DELETE", "admin/retention/holds/:mailboxId", async ({ user, params }) => { await releaseHold(await ctxOf(user.userId), uuid.parse(params.mailboxId)); return { ok: true }; });
}
