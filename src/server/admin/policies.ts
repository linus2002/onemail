/**
 * Admin console: mail policies (named rule sets assigned to users, one default
 * per organization) and spam control (organization settings, allow / block
 * lists, and the quarantine). Org admins only; every change is audit-logged.
 */
import { learningStats, resetLearning } from "../mail/spam-learning";
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { lockOrgPolicies, setOrgPolicy } from "../platform/org-policies";
import { blobStore } from "../platform/storage";
import { ingestRaw } from "../mail/ingest";
import { DEFAULT_RULES, orgSpam, parseListValue, parseRules, parseSpamSettings, policyRulesSchema, spamSettingsSchema } from "../mail/policy";
import { adminContext, type AdminCtx } from "./admin";
import { clearManagedCache } from "../mail/managed-settings";
import { registerPolicyControlRoutes } from "./policy-controls";
import type { RouteRegistrar } from "../api/router";

const uuid = z.string().uuid();
const MAX_POLICIES = 50;
const MAX_LIST_ENTRIES = 5000;
const policyBody = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).default(""),
  rules: policyRulesSchema.optional(),
});
const policyPatch = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(300).optional(),
  rules: policyRulesSchema.optional(),
});

// ================================================================ mail policies
/** Every organization has a default policy; create it on first use. */
export async function ensureDefaultPolicy(orgId: string) {
  const db = getDb();
  const existing = await db.query.mailPolicies.findFirst({ where: and(eq(schema.mailPolicies.orgId, orgId), eq(schema.mailPolicies.isDefault, true)) });
  if (existing) return existing;
  await db.insert(schema.mailPolicies).values({ orgId, name: "Default policy", description: "Applies to everyone who has no other policy", isDefault: true, rules: DEFAULT_RULES }).onConflictDoNothing();
  return (await db.query.mailPolicies.findFirst({ where: and(eq(schema.mailPolicies.orgId, orgId), eq(schema.mailPolicies.isDefault, true)) }))!;
}

async function orgPolicy(ctx: AdminCtx, id: string) {
  const p = await getDb().query.mailPolicies.findFirst({ where: and(eq(schema.mailPolicies.id, id), eq(schema.mailPolicies.orgId, ctx.orgId)) });
  if (!p) throw notFound("Policy");
  return p;
}

async function nameFree(orgId: string, name: string, exceptId?: string) {
  const clash = await getDb().query.mailPolicies.findFirst({
    where: and(eq(schema.mailPolicies.orgId, orgId), sql`lower(${schema.mailPolicies.name}) = lower(${name})`, exceptId ? ne(schema.mailPolicies.id, exceptId) : undefined),
  });
  if (clash) throw new AppError("conflict", "A policy with this name already exists");
}

/** Mailboxes governed by a policy: explicitly assigned ones, plus unassigned ones for the default policy. */
const governedBy = (p: { id: string; isDefault: boolean }) => p.isDefault
  ? or(eq(schema.mailboxes.policyId, p.id), isNull(schema.mailboxes.policyId))
  : eq(schema.mailboxes.policyId, p.id);

export async function listPolicies(ctx: AdminCtx) {
  await ensureDefaultPolicy(ctx.orgId);
  const db = getDb();
  const policies = await db.select().from(schema.mailPolicies).where(eq(schema.mailPolicies.orgId, ctx.orgId))
    .orderBy(desc(schema.mailPolicies.isDefault), asc(schema.mailPolicies.name));
  const counts = await db.select({ policyId: schema.mailboxes.policyId, n: sql<number>`count(*)::int` }).from(schema.mailboxes)
    .where(and(eq(schema.mailboxes.orgId, ctx.orgId), eq(schema.mailboxes.kind, "user"), isNull(schema.mailboxes.disabledAt)))
    .groupBy(schema.mailboxes.policyId);
  const byId = new Map(counts.map((c) => [c.policyId, c.n]));
  return policies.map((p) => ({
    id: p.id, name: p.name, description: p.description, isDefault: p.isDefault, rules: parseRules(p.rules), updatedAt: p.updatedAt,
    users: (byId.get(p.id) ?? 0) + (p.isDefault ? byId.get(null) ?? 0 : 0),
  }));
}

export async function createPolicy(ctx: AdminCtx, raw: unknown) {
  const v = policyBody.parse(raw);
  const db = getDb();
  const base = await ensureDefaultPolicy(ctx.orgId);
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.mailPolicies).where(eq(schema.mailPolicies.orgId, ctx.orgId));
  if (n >= MAX_POLICIES) throw new AppError("invalid_input", `An organization can have at most ${MAX_POLICIES} policies`);
  await nameFree(ctx.orgId, v.name);
  // New policies start as a copy of the default policy's rules unless rules are given.
  const [p] = await db.insert(schema.mailPolicies).values({ orgId: ctx.orgId, name: v.name, description: v.description, rules: v.rules ?? parseRules(base.rules) }).returning();
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.policy.create", targetType: "policy", targetId: p!.id, meta: { name: v.name } });
  return p!;
}

export async function policyDetail(ctx: AdminCtx, id: string) {
  const p = await orgPolicy(ctx, id);
  const users = await getDb().select({ mailboxId: schema.mailboxes.id, address: schema.mailboxes.address, displayName: schema.mailboxes.displayName })
    .from(schema.mailboxes)
    .where(and(eq(schema.mailboxes.orgId, ctx.orgId), eq(schema.mailboxes.kind, "user"), isNull(schema.mailboxes.disabledAt), governedBy(p)))
    .orderBy(asc(schema.mailboxes.displayName));
  return { id: p.id, name: p.name, description: p.description, isDefault: p.isDefault, rules: parseRules(p.rules), updatedAt: p.updatedAt, users };
}

export async function updatePolicy(ctx: AdminCtx, id: string, raw: unknown) {
  const p = await orgPolicy(ctx, id);
  const v = policyPatch.parse(raw);
  if (v.name) await nameFree(ctx.orgId, v.name, p.id);
  await getDb().update(schema.mailPolicies).set({ ...v, updatedAt: new Date() }).where(eq(schema.mailPolicies.id, p.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.policy.update", targetType: "policy", targetId: p.id, meta: { name: v.name ?? p.name, rulesChanged: Boolean(v.rules), ...(v.rules ? { settingsAccess: v.rules.settingsAccess, hiddenApps: v.rules.hiddenApps } : {}) } });
  clearManagedCache();
}

/** Assign mailboxes to a policy. Assigning to the default policy clears the explicit assignment. */
export async function assignPolicy(ctx: AdminCtx, id: string, mailboxIds: string[]) {
  const p = await orgPolicy(ctx, id);
  const ids = [...new Set(mailboxIds)];
  if (!ids.length) return { assigned: 0 };
  const db = getDb();
  const valid = await db.select({ id: schema.mailboxes.id }).from(schema.mailboxes).where(and(inArray(schema.mailboxes.id, ids), eq(schema.mailboxes.orgId, ctx.orgId)));
  if (valid.length !== ids.length) throw new AppError("invalid_input", "Users must belong to this organization");
  await db.update(schema.mailboxes).set({ policyId: p.isDefault ? null : p.id }).where(inArray(schema.mailboxes.id, ids));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.policy.assign", targetType: "policy", targetId: p.id, meta: { name: p.name, count: ids.length } });
  clearManagedCache();
  return { assigned: ids.length };
}

export async function makeDefaultPolicy(ctx: AdminCtx, id: string) {
  const p = await orgPolicy(ctx, id);
  if (p.isDefault) return;
  await getDb().transaction(async (tx) => {
    await tx.update(schema.mailPolicies).set({ isDefault: false }).where(and(eq(schema.mailPolicies.orgId, ctx.orgId), eq(schema.mailPolicies.isDefault, true)));
    await tx.update(schema.mailPolicies).set({ isDefault: true, updatedAt: new Date() }).where(eq(schema.mailPolicies.id, p.id));
    // Users explicitly on this policy now simply follow the default.
    await tx.update(schema.mailboxes).set({ policyId: null }).where(eq(schema.mailboxes.policyId, p.id));
  });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.policy.default", targetType: "policy", targetId: p.id, meta: { name: p.name } });
  clearManagedCache();
}

export async function deletePolicy(ctx: AdminCtx, id: string) {
  const p = await orgPolicy(ctx, id);
  if (p.isDefault) throw new AppError("invalid_input", "The default policy cannot be deleted. Make another policy the default first.");
  await getDb().delete(schema.mailPolicies).where(eq(schema.mailPolicies.id, p.id)); // assigned mailboxes fall back to the default
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.policy.delete", targetType: "policy", targetId: p.id, meta: { name: p.name } });
  clearManagedCache();
}

// ================================================================ spam control
export async function spamOverview(ctx: AdminCtx) {
  const db = getDb();
  const s = await orgSpam(ctx.orgId);
  const lists = await db.select().from(schema.orgSenderLists).where(eq(schema.orgSenderLists.orgId, ctx.orgId)).orderBy(asc(schema.orgSenderLists.value));
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.quarantinedMessages).where(eq(schema.quarantinedMessages.orgId, ctx.orgId));
  return { settings: s.settings, lists: lists.map((l) => ({ id: l.id, list: l.list, kind: l.kind, value: l.value, note: l.note, createdAt: l.createdAt })), quarantined: n,
    learning: await learningStats(ctx.orgId) };
}

export async function updateSpamSettings(ctx: AdminCtx, raw: unknown) {
  const patch = z.record(z.string(), z.unknown()).parse(raw);
  return getDb().transaction(async (tx) => {
    // Read under a lock and written back as this key only, so a save of another area meanwhile isn't undone.
    const policies = await lockOrgPolicies(tx, ctx.orgId);
    if (!policies) throw notFound("Organization");
    const current = parseSpamSettings((policies as { spam?: unknown }).spam);
    const next = spamSettingsSchema.parse({ ...current, ...patch });
    if (next.highScore <= next.threshold) throw new AppError("invalid_input", "The high-score level must be above the spam level");
    await setOrgPolicy(tx, ctx.orgId, "spam", next);
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.spam.update", targetType: "org", targetId: ctx.orgId, meta: next }, tx);
    return next;
  });
}

export async function addListEntry(ctx: AdminCtx, input: { list: "allow" | "block"; value: string; note?: string }) {
  const db = getDb();
  const { kind, value } = parseListValue(input.value);
  const existing = await db.query.orgSenderLists.findFirst({ where: and(eq(schema.orgSenderLists.orgId, ctx.orgId), eq(schema.orgSenderLists.value, value)) });
  if (existing) throw new AppError("conflict", `${value} is already on the ${existing.list === "allow" ? "allowed" : "blocked"} list`);
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.orgSenderLists).where(eq(schema.orgSenderLists.orgId, ctx.orgId));
  if (n >= MAX_LIST_ENTRIES) throw new AppError("invalid_input", `Spam control lists can hold at most ${MAX_LIST_ENTRIES} entries`);
  const [row] = await db.insert(schema.orgSenderLists).values({ orgId: ctx.orgId, list: input.list, kind, value, note: (input.note ?? "").slice(0, 200) }).returning();
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.spam.list_add", targetType: "org", targetId: ctx.orgId, meta: { list: input.list, kind, value } });
  return row!;
}

export async function removeListEntry(ctx: AdminCtx, id: string) {
  const res = await getDb().delete(schema.orgSenderLists).where(and(eq(schema.orgSenderLists.id, id), eq(schema.orgSenderLists.orgId, ctx.orgId))).returning();
  if (!res.length) throw notFound("Entry");
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.spam.list_remove", targetType: "org", targetId: ctx.orgId, meta: { list: res[0]!.list, value: res[0]!.value } });
}

// ================================================================ quarantine
export async function listQuarantine(ctx: AdminCtx) {
  const q = schema.quarantinedMessages;
  return getDb().select({
    id: q.id, fromAddress: q.fromAddress, fromName: q.fromName, mailFrom: q.mailFrom, subject: q.subject, snippet: q.snippet, reason: q.reason,
    score: q.score, remoteIp: q.remoteIp, sizeBytes: q.sizeBytes, createdAt: q.createdAt, recipient: schema.mailboxes.address, recipientName: schema.mailboxes.displayName,
  }).from(q).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, q.mailboxId))
    .where(eq(q.orgId, ctx.orgId)).orderBy(desc(q.createdAt)).limit(500);
}

async function orgQuarantined(ctx: AdminCtx, id: string) {
  const row = await getDb().query.quarantinedMessages.findFirst({ where: and(eq(schema.quarantinedMessages.id, id), eq(schema.quarantinedMessages.orgId, ctx.orgId)) });
  if (!row) throw notFound("Quarantined message");
  return row;
}

/** Deliver a quarantined message to its recipient, optionally allowing the sender from now on. */
export async function releaseQuarantined(ctx: AdminCtx, id: string, opts: { allowSender?: boolean } = {}) {
  const db = getDb();
  const row = await orgQuarantined(ctx, id);
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, row.mailboxId) });
  if (!mailbox) throw notFound("Mailbox");
  // Claim the row first so two admins releasing at once deliver one copy.
  const claimed = await db.delete(schema.quarantinedMessages).where(eq(schema.quarantinedMessages.id, row.id)).returning();
  if (!claimed.length) throw notFound("Quarantined message");
  const raw = await blobStore().get(row.rawBlobKey);
  const [result] = await ingestRaw(raw, { mailFrom: row.mailFrom ?? row.fromAddress ?? "", rcptTo: [mailbox.address], remoteIp: row.remoteIp ?? undefined }, { bypassSpam: true });
  if (opts.allowSender && row.fromAddress) {
    const exists = await db.query.orgSenderLists.findFirst({ where: and(eq(schema.orgSenderLists.orgId, ctx.orgId), eq(schema.orgSenderLists.value, row.fromAddress.toLowerCase())) });
    if (!exists) await addListEntry(ctx, { list: "allow", value: row.fromAddress, note: "Released from quarantine" });
  }
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.quarantine.release", targetType: "mailbox", targetId: mailbox.id, meta: { from: row.fromAddress, subject: row.subject.slice(0, 200), status: result?.status } });
  return { status: result?.status ?? "unknown" };
}

export async function deleteQuarantined(ctx: AdminCtx, id: string) {
  const row = await orgQuarantined(ctx, id);
  await getDb().delete(schema.quarantinedMessages).where(eq(schema.quarantinedMessages.id, row.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.quarantine.delete", targetType: "mailbox", targetId: row.mailboxId, meta: { from: row.fromAddress, subject: row.subject.slice(0, 200) } });
}

// ================================================================ routes
export function registerPolicyRoutes(route: RouteRegistrar) {
  registerPolicyControlRoutes(route);
  const ctxOf = (userId: string) => adminContext(userId);

  route("GET", "admin/mail-policies", async ({ user }) => listPolicies(await ctxOf(user.userId)));
  route("POST", "admin/mail-policies", async ({ user, body }) => createPolicy(await ctxOf(user.userId), body));
  route("GET", "admin/mail-policies/:id", async ({ user, params }) => policyDetail(await ctxOf(user.userId), uuid.parse(params.id)));
  route("PATCH", "admin/mail-policies/:id", async ({ user, params, body }) => { await updatePolicy(await ctxOf(user.userId), uuid.parse(params.id), body); return { ok: true }; });
  route("DELETE", "admin/mail-policies/:id", async ({ user, params }) => { await deletePolicy(await ctxOf(user.userId), uuid.parse(params.id)); return { ok: true }; });
  route("POST", "admin/mail-policies/:id/default", async ({ user, params }) => { await makeDefaultPolicy(await ctxOf(user.userId), uuid.parse(params.id)); return { ok: true }; });
  route("POST", "admin/mail-policies/:id/assign", async ({ user, params, body }) => {
    const { mailboxIds } = z.object({ mailboxIds: z.array(uuid).min(1).max(5000) }).parse(body);
    return assignPolicy(await ctxOf(user.userId), uuid.parse(params.id), mailboxIds);
  });

  route("GET", "admin/spam", async ({ user }) => spamOverview(await ctxOf(user.userId)));
  route("PATCH", "admin/spam", async ({ user, body }) => updateSpamSettings(await ctxOf(user.userId), body));
  route("POST", "admin/spam/lists", async ({ user, body }) => {
    const v = z.object({ list: z.enum(["allow", "block"]), value: z.string().min(1).max(320), note: z.string().max(200).optional() }).parse(body);
    return addListEntry(await ctxOf(user.userId), v);
  });
  route("DELETE", "admin/spam/lists/:id", async ({ user, params }) => { await removeListEntry(await ctxOf(user.userId), uuid.parse(params.id)); return { ok: true }; });
  // The learned filter starts over (spam-learning.ts).
  route("POST", "admin/spam/learning/reset", async ({ user }) => {
    const ctx = await ctxOf(user.userId);
    await resetLearning(ctx.orgId);
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.spam.learning_reset", targetType: "org", targetId: ctx.orgId });
    return { ok: true };
  });

  route("GET", "admin/quarantine", async ({ user }) => listQuarantine(await ctxOf(user.userId)));
  route("POST", "admin/quarantine/:id/release", async ({ user, params, body }) => {
    const v = z.object({ allowSender: z.boolean().default(false) }).parse(body ?? {});
    return releaseQuarantined(await ctxOf(user.userId), uuid.parse(params.id), v);
  });
  route("DELETE", "admin/quarantine/:id", async ({ user, params }) => { await deleteQuarantined(await ctxOf(user.userId), uuid.parse(params.id)); return { ok: true }; });
}
