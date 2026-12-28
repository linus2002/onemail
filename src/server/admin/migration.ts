/**
 * Admin console → Migration. Org admins create a batch for one IMAP server,
 * add accounts (source login → person here), test the connection, then start,
 * stop, resume or re-sync. Source passwords are encrypted at rest and are never
 * returned by the API; deleting the batch deletes them. Every change is audit-logged.
 */
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { enqueue } from "../platform/jobs";
import { encryptSecret, decryptSecret } from "../security/crypto";
import { defaultOptions, MAX_ATTEMPTS, MIGRATION_QUEUE, planFolders } from "../migration/engine";
import { HOST_RE, SourceAuthError, sourceFactory, vetHost } from "../migration/source";
import { adminContext, type AdminCtx } from "./admin";
import { scopedUserIds } from "./roles";
import type { RouteRegistrar } from "../api/router";

const uuid = z.string().uuid();
const MAX_ACCOUNTS = 1000;
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD");
const optionsSchema = z.object({
  skipSpamTrash: z.boolean().default(true),
  since: day.nullable().default(null),
  excludeFolders: z.array(z.string().trim().min(1).max(200)).max(100).default([]),
});
const migrationSchema = z.object({
  name: z.string().trim().min(1).max(80),
  host: z.string().trim().toLowerCase().max(253).regex(HOST_RE, "Enter a server name such as imap.example.com"),
  port: z.number().int().min(1).max(65535).default(993),
  secure: z.boolean().default(true),
  options: optionsSchema.prefault({}),
});
// No defaults here: a partial update must not reset fields that weren't sent.
const migrationPatch = z.object({
  name: z.string().trim().min(1).max(80),
  host: z.string().trim().toLowerCase().max(253).regex(HOST_RE, "Enter a server name such as imap.example.com"),
  port: z.number().int().min(1).max(65535),
  secure: z.boolean(),
  options: z.object({ skipSpamTrash: z.boolean(), since: day.nullable(), excludeFolders: z.array(z.string().trim().min(1).max(200)).max(100) }),
}).partial();
const accountInput = z.object({ username: z.string().trim().min(1).max(320), password: z.string().min(1).max(1000), mailboxId: uuid });
const ACTIVE = ["queued", "running"];

const M = schema.migrations, A = schema.migrationAccounts;
export const CONNECT_FAILED = "Couldn't connect to the server. Check the server name, port and security setting.";

async function orgMigration(ctx: AdminCtx, id: string) {
  const m = await getDb().query.migrations.findFirst({ where: and(eq(M.id, id), eq(M.orgId, ctx.orgId)) });
  if (!m) throw notFound("Migration");
  return m;
}

async function assertOrgMailboxes(ctx: AdminCtx, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const rows = await getDb().select({ id: schema.mailboxes.id }).from(schema.mailboxes).where(and(inArray(schema.mailboxes.id, unique), eq(schema.mailboxes.orgId, ctx.orgId)));
  if (rows.length !== unique.length) throw new AppError("invalid_input", "Destination mailboxes must belong to this organization");
  if (ctx.full) return;
  // A custom role copies mail only into mailboxes of people it could manage itself: never an administrator's (mail
  // put there could pass for real), and only people in its scope when it has one.
  const owners = await getDb().select({ mailboxId: schema.mailboxAccess.mailboxId, userId: schema.orgMembers.userId, role: schema.orgMembers.role, customRoleId: schema.orgMembers.customRoleId })
    .from(schema.mailboxAccess).innerJoin(schema.orgMembers, and(eq(schema.orgMembers.userId, schema.mailboxAccess.userId), eq(schema.orgMembers.orgId, ctx.orgId)))
    .where(and(inArray(schema.mailboxAccess.mailboxId, unique), eq(schema.mailboxAccess.permission, "owner")));
  if (owners.some((o) => o.role !== "user" || o.customRoleId)) throw new AppError("forbidden", "Your admin role can only manage people who don't have admin access");
  const inScope = await scopedUserIds(ctx);
  if (inScope && unique.some((id) => !owners.some((o) => o.mailboxId === id && inScope.has(o.userId)))) throw new AppError("forbidden", "This person is outside your admin role's scope");
}

const publicAccount = (a: typeof A.$inferSelect, mb?: { address: string; displayName: string }) => ({
  id: a.id, mailboxId: a.mailboxId, address: mb?.address ?? "", displayName: mb?.displayName ?? "", username: a.username, status: a.status,
  messagesTotal: a.messagesTotal, messagesImported: a.messagesImported, messagesSkipped: a.messagesSkipped, bytesImported: a.bytesImported,
  lastError: a.lastError, startedAt: a.startedAt, finishedAt: a.finishedAt, updatedAt: a.updatedAt,
  folders: Object.entries(a.folderState).map(([path, f]) => ({ path, total: f.total, imported: f.imported, skipped: f.skipped })),
});

export async function listMigrations(ctx: AdminCtx) {
  const db = getDb();
  const rows = await db.select().from(M).where(eq(M.orgId, ctx.orgId)).orderBy(desc(M.createdAt));
  if (!rows.length) return [];
  const stats = await db.select({
    migrationId: A.migrationId, status: A.status, n: sql<number>`count(*)::int`,
    total: sql<number>`coalesce(sum(${A.messagesTotal}),0)::int`, imported: sql<number>`coalesce(sum(${A.messagesImported}),0)::int`,
  }).from(A).where(inArray(A.migrationId, rows.map((r) => r.id))).groupBy(A.migrationId, A.status);
  return rows.map((m) => {
    const s = stats.filter((x) => x.migrationId === m.id);
    const by = (st: string) => s.filter((x) => x.status === st).reduce((t, x) => t + x.n, 0);
    return {
      id: m.id, name: m.name, host: m.host, port: m.port, secure: m.secure, createdAt: m.createdAt,
      accounts: s.reduce((t, x) => t + x.n, 0), active: by("queued") + by("running"), done: by("done"), failed: by("failed"),
      messagesTotal: s.reduce((t, x) => t + x.total, 0), messagesImported: s.reduce((t, x) => t + x.imported, 0),
    };
  });
}

export async function getMigration(ctx: AdminCtx, id: string) {
  const m = await orgMigration(ctx, id);
  const rows = await getDb().select({ a: A, address: schema.mailboxes.address, displayName: schema.mailboxes.displayName }).from(A)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, A.mailboxId)).where(eq(A.migrationId, m.id)).orderBy(asc(schema.mailboxes.displayName), asc(A.username));
  return {
    id: m.id, name: m.name, host: m.host, port: m.port, secure: m.secure, options: defaultOptions(m.options), createdAt: m.createdAt,
    accounts: rows.map((r) => publicAccount(r.a, r)),
  };
}

export async function createMigration(ctx: AdminCtx, raw: unknown) {
  const v = migrationSchema.parse(raw);
  await vetHost(v.host);
  const [m] = await getDb().insert(M).values({ orgId: ctx.orgId, name: v.name, host: v.host, port: v.port, secure: v.secure, options: v.options, createdBy: ctx.userId }).returning();
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.migration.create", targetType: "migration", targetId: m!.id, meta: { name: v.name, host: v.host, port: v.port } });
  return { id: m!.id };
}

export async function updateMigration(ctx: AdminCtx, id: string, raw: unknown) {
  const m = await orgMigration(ctx, id);
  const v = migrationPatch.parse(raw);
  const db = getDb();
  const busy = await db.query.migrationAccounts.findFirst({ where: and(eq(A.migrationId, m.id), inArray(A.status, ACTIVE)) });
  if (busy && (v.host !== undefined || v.port !== undefined || v.secure !== undefined || v.options !== undefined)) throw new AppError("conflict", "Stop the running accounts before changing the server or options");
  if (v.host && v.host !== m.host) await vetHost(v.host);
  await db.update(M).set({ ...v, updatedAt: new Date() }).where(eq(M.id, m.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.migration.update", targetType: "migration", targetId: m.id, meta: { name: v.name ?? m.name, ...v } });
}

export async function deleteMigration(ctx: AdminCtx, id: string) {
  const m = await orgMigration(ctx, id);
  await getDb().delete(M).where(eq(M.id, m.id)); // running jobs notice on their next progress write and stop
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.migration.delete", targetType: "migration", targetId: m.id, meta: { name: m.name } });
}

export async function addAccounts(ctx: AdminCtx, id: string, raw: unknown) {
  const m = await orgMigration(ctx, id);
  const list = z.array(accountInput).min(1).max(MAX_ACCOUNTS).parse(raw);
  await assertOrgMailboxes(ctx, list.map((a) => a.mailboxId));
  const db = getDb();
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(A).where(eq(A.migrationId, m.id)) as [{ n: number }];
  if (n + list.length > MAX_ACCOUNTS) throw new AppError("invalid_input", `A migration can have at most ${MAX_ACCOUNTS} accounts`);
  const inserted = await db.insert(A).values(list.map((a) => ({ migrationId: m.id, mailboxId: a.mailboxId, username: a.username, passwordEnc: encryptSecret(a.password) })))
    .onConflictDoNothing().returning({ id: A.id });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.migration.accounts_add", targetType: "migration", targetId: m.id, meta: { name: m.name, count: inserted.length } });
  return { added: inserted.length, duplicates: list.length - inserted.length };
}

async function orgAccount(ctx: AdminCtx, migrationId: string, accountId: string) {
  const m = await orgMigration(ctx, migrationId);
  const a = await getDb().query.migrationAccounts.findFirst({ where: and(eq(A.id, accountId), eq(A.migrationId, m.id)) });
  if (!a) throw notFound("Account");
  return { m, a };
}

export async function updateAccount(ctx: AdminCtx, migrationId: string, accountId: string, raw: unknown) {
  const { m, a } = await orgAccount(ctx, migrationId, accountId);
  const v = z.object({ username: z.string().trim().min(1).max(320).optional(), password: z.string().min(1).max(1000).optional() }).parse(raw);
  await assertOrgMailboxes(ctx, [a.mailboxId]); // new sign-in details are as good as a new account
  if (ACTIVE.includes(a.status)) throw new AppError("conflict", "Stop this account before changing its sign-in details");
  await getDb().update(A).set({ ...(v.username ? { username: v.username } : {}), ...(v.password ? { passwordEnc: encryptSecret(v.password) } : {}), updatedAt: new Date() }).where(eq(A.id, a.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.migration.account_update", targetType: "migration_account", targetId: a.id, meta: { name: m.name, username: v.username ?? a.username, password: v.password ? "changed" : undefined } });
}

export async function removeAccount(ctx: AdminCtx, migrationId: string, accountId: string) {
  const { m, a } = await orgAccount(ctx, migrationId, accountId);
  await getDb().delete(A).where(eq(A.id, a.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.migration.account_remove", targetType: "migration_account", targetId: a.id, meta: { name: m.name, username: a.username } });
}

/** Sign in to the source and list what would be copied. Uses a saved account or typed credentials. */
export async function testConnection(ctx: AdminCtx, migrationId: string, raw: unknown) {
  const m = await orgMigration(ctx, migrationId);
  const v = z.union([z.object({ accountId: uuid }), z.object({ username: z.string().min(1).max(320), password: z.string().min(1).max(1000) })]).parse(raw);
  let username: string, password: string;
  if ("accountId" in v) {
    const { a } = await orgAccount(ctx, migrationId, v.accountId);
    username = a.username; password = decryptSecret(a.passwordEnc);
  } else ({ username, password } = v);
  let source;
  try {
    source = await sourceFactory()({ host: m.host, port: m.port, secure: m.secure, username, password });
  } catch (e) {
    if (e instanceof AppError) throw e;
    // The connection error itself (refused, timed out, reset…) would let the console probe which ports are open
    // on a server: only the outcome is told.
    return { ok: false, error: e instanceof SourceAuthError ? e.message : CONNECT_FAILED, folders: [] };
  }
  try {
    const plans = planFolders(await source.listFolders(), defaultOptions(m.options));
    return { ok: true, error: null, folders: plans.map((p) => ("skip" in p ? { path: p.path, copy: false, note: p.skip } : { path: p.path, copy: true, note: p.kind === "custom" ? `Folder "${p.segments.join(" / ")}"` : ({ inbox: "Inbox", sent: "Sent", spam: "Spam", trash: "Trash", archive: "Archive" } as Record<string, string>)[p.kind]! })) };
  } finally {
    await source.close().catch(() => undefined);
  }
}

/** Queue accounts. Finished accounts copy only mail that arrived since ("sync again"). */
export async function startAccounts(ctx: AdminCtx, migrationId: string, accountIds?: string[]) {
  const m = await orgMigration(ctx, migrationId);
  const db = getDb();
  const where = [eq(A.migrationId, m.id), inArray(A.status, ["pending", "failed", "stopped", "done"])];
  if (accountIds?.length) where.push(inArray(A.id, accountIds));
  const rows = await db.update(A).set({ status: "queued", lastError: null, finishedAt: null, updatedAt: new Date() }).where(and(...where)).returning({ id: A.id });
  for (const r of rows) await enqueue(MIGRATION_QUEUE, { accountId: r.id }, { maxAttempts: MAX_ATTEMPTS });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.migration.start", targetType: "migration", targetId: m.id, meta: { name: m.name, count: rows.length } });
  return { started: rows.length };
}

export async function stopAccounts(ctx: AdminCtx, migrationId: string, accountIds?: string[]) {
  const m = await orgMigration(ctx, migrationId);
  const where = [eq(A.migrationId, m.id), inArray(A.status, ACTIVE)];
  if (accountIds?.length) where.push(inArray(A.id, accountIds));
  const rows = await getDb().update(A).set({ status: "stopped", updatedAt: new Date() }).where(and(...where)).returning({ id: A.id });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.migration.stop", targetType: "migration", targetId: m.id, meta: { name: m.name, count: rows.length } });
  return { stopped: rows.length };
}

export function registerMigrationRoutes(route: RouteRegistrar) {
  const c = (userId: string) => adminContext(userId);
  const ids = z.object({ accountIds: z.array(uuid).max(MAX_ACCOUNTS).optional() }).prefault({});
  route("GET", "admin/migrations", async ({ user }) => listMigrations(await c(user.userId)));
  route("POST", "admin/migrations", async ({ user, body }) => createMigration(await c(user.userId), body));
  route("GET", "admin/migrations/:id", async ({ user, params }) => getMigration(await c(user.userId), uuid.parse(params.id)));
  route("PATCH", "admin/migrations/:id", async ({ user, params, body }) => { await updateMigration(await c(user.userId), uuid.parse(params.id), body); return { ok: true }; });
  route("DELETE", "admin/migrations/:id", async ({ user, params }) => { await deleteMigration(await c(user.userId), uuid.parse(params.id)); return { ok: true }; });
  route("POST", "admin/migrations/:id/accounts", async ({ user, params, body }) => addAccounts(await c(user.userId), uuid.parse(params.id), (body as { accounts?: unknown })?.accounts));
  route("PATCH", "admin/migrations/:id/accounts/:aid", async ({ user, params, body }) => { await updateAccount(await c(user.userId), uuid.parse(params.id), uuid.parse(params.aid), body); return { ok: true }; });
  route("DELETE", "admin/migrations/:id/accounts/:aid", async ({ user, params }) => { await removeAccount(await c(user.userId), uuid.parse(params.id), uuid.parse(params.aid)); return { ok: true }; });
  route("POST", "admin/migrations/:id/test", async ({ user, params, body }) => testConnection(await c(user.userId), uuid.parse(params.id), body));
  route("POST", "admin/migrations/:id/start", async ({ user, params, body }) => startAccounts(await c(user.userId), uuid.parse(params.id), ids.parse(body ?? {}).accountIds));
  route("POST", "admin/migrations/:id/stop", async ({ user, params, body }) => stopAccounts(await c(user.userId), uuid.parse(params.id), ids.parse(body ?? {}).accountIds));
}
