/**
 * Directory sync: keep the organization's people in step with LDAP / Active
 * Directory.
 *
 * Each run reads the directory (service account, read-only) and:
 * - creates accounts and mailboxes for new directory users on the
 *   organization's domains (when "create users" is on);
 * - links existing accounts with the same address (when "link existing" is
 *   on). The super admin is never linked, so there is always a way in if the
 *   directory breaks;
 * - updates display names;
 * - suspends people who are disabled or gone in the directory, and restores
 *   them when they come back. Only suspensions made by a sync are undone, and
 *   administrators are never suspended automatically.
 *
 * Safety net: if the directory returns nobody, or a run would suspend more
 * than 30% of synced people (and more than 5), the suspension step is skipped
 * and the report asks an admin to check the filter or confirm with "Run anyway".
 *
 * Directory-managed people sign in with their directory password (web and
 * mail apps; two-factor and app passwords still apply). Bishnoi's own
 * password change, reset and expiry don't apply to them.
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { enqueue, type JobHandler } from "../platform/jobs";
import { decryptSecret, encryptSecret, verifyPassword } from "../security/crypto";
import { dropDelegatedForwardingForUser } from "../auth/authz";
import { createMailbox } from "../org/provisioning";
import { allowUnverifiedDomainAccounts } from "../env";
import type { DirectoryChange } from "../admin/super-alert";
import { directoryFactory, parseLdapUrl, PRESETS, type DirectoryConnection, type DirectoryEntry, type DirectoryGroup } from "./ldap";
import { deleteProvisionedGroup, findProvisioned, ownMailboxesOf, setProvisionedMembers, upsertProvisionedGroup } from "../admin/group-provisioning";

export const DIRECTORY_QUEUE = "directory.sync";
export const MAX_DIRECTORY_USERS = 10_000;
export const MAX_DIRECTORY_GROUPS = 2_000;
const REPORT_LIST_MAX = 200;
/** Password hash for accounts that sign in through the directory: never matches any password. */
export const DIRECTORY_PASSWORD_HASH = "!directory";
const D = schema.directoryConfigs;

const attrName = z.string().trim().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/, "Use an LDAP attribute name such as mail");
const filter = z.string().trim().min(3).max(1000).refine((f) => {
  if (!f.startsWith("(") || !f.endsWith(")")) return false;
  let depth = 0;
  for (const c of f.replace(/\\./g, "")) { if (c === "(") depth++; else if (c === ")" && --depth < 0) return false; }
  return depth === 0;
}, "The filter must be a valid LDAP filter in parentheses, such as (objectClass=person)");
const configInput = z.object({
  preset: z.enum(["ad", "openldap", "custom"]).default("ad"),
  url: z.string().trim().max(300),
  startTls: z.boolean().default(false),
  bindDn: z.string().trim().min(1).max(500),
  bindPassword: z.string().max(500).optional(),
  baseDn: z.string().trim().min(1).max(500),
  userFilter: filter.optional(),
  attributes: z.object({ id: attrName, email: attrName, name: attrName, firstName: attrName, lastName: attrName }).partial().optional(),
  groupDn: z.string().trim().max(500).nullable().optional(),
  syncGroups: z.boolean().default(false),
  groupFilter: filter.nullable().optional(),
  createUsers: z.boolean().default(true),
  linkExisting: z.boolean().default(true),
  onRemoved: z.enum(["suspend", "ignore"]).default("suspend"),
  intervalHours: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12), z.literal(24)]).default(6),
  enabled: z.boolean().default(false),
});

/** Settings without encryption (plain ldap://, no StartTLS), refused in production unless DIRECTORY_ALLOW_PLAINTEXT=true. */
export const plaintextBlocked = (c: { url: string; startTls: boolean }) => {
  try { return !parseLdapUrl(c.url).secure && !c.startTls && !directoryPlaintextAllowed(); } catch { return false; }
};
export const DIRECTORY_PLAINTEXT_BLOCKED = "The directory connection isn't encrypted (ldap:// without StartTLS), which this server no longer allows: passwords would cross the network in clear text. Switch to ldaps:// or turn on StartTLS in Admin console → Directory sync.";

/** The connection settings, refused when they would send passwords unencrypted (saved before that was refused). */
const connectionOf = (c: typeof D.$inferSelect): DirectoryConnection => {
  if (plaintextBlocked(c)) throw new AppError("invalid_input", DIRECTORY_PLAINTEXT_BLOCKED);
  return connectionFields(c);
};
const connectionFields = (c: typeof D.$inferSelect): DirectoryConnection => ({
  url: c.url, startTls: c.startTls, bindDn: c.bindDn, bindPassword: decryptSecret(c.bindPasswordEnc), baseDn: c.baseDn, userFilter: c.userFilter,
  attributes: { ...PRESETS.ad.attributes, ...(c.attributes as Partial<DirectoryConnection["attributes"]>) }, groupDn: c.groupDn,
});

const publicConfig = (c: typeof D.$inferSelect | undefined) => c && ({
  enabled: c.enabled, url: c.url, startTls: c.startTls, bindDn: c.bindDn, hasBindPassword: true, baseDn: c.baseDn, userFilter: c.userFilter, attributes: c.attributes,
  groupDn: c.groupDn, syncGroups: c.syncGroups, groupFilter: c.groupFilter, createUsers: c.createUsers, linkExisting: c.linkExisting, onRemoved: c.onRemoved, intervalHours: c.intervalHours,
  lastRunAt: c.lastRunAt, lastStatus: c.lastStatus, lastError: c.lastError, lastReport: c.lastReport,
});

export async function directoryOverview(orgId: string) {
  const c = await getDb().query.directoryConfigs.findFirst({ where: eq(D.orgId, orgId) });
  const [{ n }] = await getDb().select({ n: sql<number>`count(*)::int` }).from(schema.users).innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.users.directoryManaged, true))) as [{ n: number }];
  return { config: publicConfig(c) ?? null, managedUsers: n, presets: PRESETS, plaintextBlocked: c ? plaintextBlocked(c) : false };
}

/** Plain ldap:// without StartTLS: only outside production, or with DIRECTORY_ALLOW_PLAINTEXT=true. */
export const directoryPlaintextAllowed = () => process.env.DIRECTORY_ALLOW_PLAINTEXT === "true" || process.env.NODE_ENV !== "production";

/**
 * Save settings. The bind password is kept when not re-entered, but only while the server, service account and
 * StartTLS stay the same. Returns the saved row.
 */
export async function saveDirectoryConfig(orgId: string, actorUserId: string, raw: unknown) {
  const v = configInput.parse(raw);
  const { secure } = parseLdapUrl(v.url);
  // Without TLS the service account's password and everyone's sign-in password cross the network in clear text.
  if (!secure && !v.startTls && !directoryPlaintextAllowed()) throw new AppError("invalid_input", "Use ldaps:// or turn on StartTLS: without encryption, passwords would cross the network in clear text");
  const db = getDb();
  const existing = await db.query.directoryConfigs.findFirst({ where: eq(D.orgId, orgId) });
  if (!v.bindPassword && !existing) throw new AppError("invalid_input", "Enter the service account's password");
  // The saved password is only reused against the same server, account and encryption: otherwise whoever edits the
  // settings could point them at their own server and receive it (and then everyone's sign-in passwords).
  if (!v.bindPassword && existing && (existing.url !== v.url || existing.bindDn !== v.bindDn || (existing.startTls && !v.startTls))) {
    throw new AppError("invalid_input", "Enter the service account's password again: it's needed whenever the server, the service account or StartTLS changes");
  }
  const preset = v.preset === "custom" ? PRESETS.ad : PRESETS[v.preset];
  const values = {
    url: v.url, startTls: v.startTls, bindDn: v.bindDn, bindPasswordEnc: v.bindPassword ? encryptSecret(v.bindPassword) : existing!.bindPasswordEnc, baseDn: v.baseDn,
    userFilter: v.userFilter ?? preset.userFilter, attributes: { ...preset.attributes, ...(v.attributes ?? {}) }, groupDn: v.groupDn || null,
    syncGroups: v.syncGroups, groupFilter: v.groupFilter || null,
    createUsers: v.createUsers, linkExisting: v.linkExisting, onRemoved: v.onRemoved, intervalHours: v.intervalHours, enabled: v.enabled, updatedAt: new Date(),
  };
  const [row] = existing
    ? await db.update(D).set(values).where(eq(D.id, existing.id)).returning()
    : await db.insert(D).values({ orgId, ...values }).returning();
  await audit({ orgId, actorUserId, action: "admin.directory.update", targetType: "org", targetId: orgId, meta: { url: v.url, baseDn: v.baseDn, enabled: v.enabled, passwordChanged: Boolean(v.bindPassword) } });
  const { alertSuperAdmins } = await import("../admin/super-alert");
  const alert = (a: Parameters<typeof alertSuperAdmins>[1]) => alertSuperAdmins(orgId, a).catch((e: unknown) => console.error("[directory] couldn't alert the super admin:", e));
  if (!existing || existing.url !== v.url) {
    // People's passwords are checked against this server: the super admin hears about every new one.
    await alert({ kind: "admin.directory_server", template: "directoryServer", values: { url: v.url }, actorUserId });
  }
  // Other changes that decide who gets an account and which accounts the directory takes over.
  const changes: DirectoryChange[] = [];
  if (values.enabled && !existing?.enabled) changes.push("enabled");
  if (values.linkExisting && (!existing || !existing.linkExisting)) changes.push("linkExisting");
  if (existing && existing.baseDn !== values.baseDn) changes.push("baseDn");
  if (existing && existing.userFilter !== values.userFilter) changes.push("userFilter");
  const sorted = (a: unknown) => JSON.stringify(Object.entries((a ?? {}) as Record<string, unknown>).sort(([x], [y]) => x.localeCompare(y)));
  if (existing && sorted(existing.attributes) !== sorted(values.attributes)) changes.push("attributes");
  if (changes.length) await alert({ kind: "admin.directory_settings", template: "directorySettings", changes, actorUserId });
  if (row!.enabled) await enqueue(DIRECTORY_QUEUE, { orgId }, { dedupeKey: `dir:${orgId}`, maxAttempts: 3 });
  return publicConfig(row!)!;
}

export async function removeDirectoryConfig(orgId: string, actorUserId: string) {
  const db = getDb();
  await db.delete(D).where(eq(D.orgId, orgId));
  // Disconnecting: people keep their accounts but need a Bishnoi password (an admin sends reset links).
  const ids = (await db.select({ id: schema.users.id }).from(schema.users).innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.users.directoryManaged, true)))).map((r) => r.id);
  if (ids.length) await db.update(schema.users).set({ directoryManaged: false, directorySuspended: false }).where(inArray(schema.users.id, ids));
  await audit({ orgId, actorUserId, action: "admin.directory.remove", targetType: "org", targetId: orgId, meta: { released: ids.length } });
  return { released: ids.length };
}

/** Sign in with the service account and read a few users (no changes). */
export async function testDirectory(orgId: string) {
  const c = await getDb().query.directoryConfigs.findFirst({ where: eq(D.orgId, orgId) });
  if (!c) throw notFound("Directory settings");
  const client = await directoryFactory().open(connectionOf(c));
  try {
    const users = await client.users(MAX_DIRECTORY_USERS + 1);
    return { ok: true, count: users.length, tooMany: users.length > MAX_DIRECTORY_USERS, sample: users.slice(0, 10).map(({ email, name, disabled, dn }) => ({ email, name, disabled, dn })) };
  } finally { await client.close(); }
}

type Item = { email: string; name?: string; reason?: string };
export type SyncReport = {
  dryRun: boolean; directoryUsers: number; created: Item[]; linked: Item[]; updated: Item[]; suspended: Item[]; restored: Item[]; skipped: Item[];
  removalSkipped: string | null; counts: Record<string, number>;
  /** Group sync (when on): Bishnoi groups created, changed (name or members) and removed. */
  groups?: { directoryGroups: number; created: Item[]; changed: Item[]; removed: Item[]; skipped: string | null };
};

export async function syncDirectory(orgId: string, actorUserId: string | null, opts: { dryRun?: boolean; force?: boolean } = {}): Promise<SyncReport> {
  const db = getDb();
  const dry = Boolean(opts.dryRun);
  const c = await db.query.directoryConfigs.findFirst({ where: eq(D.orgId, orgId) });
  if (!c) throw notFound("Directory settings");
  const report: SyncReport = { dryRun: dry, directoryUsers: 0, created: [], linked: [], updated: [], suspended: [], restored: [], skipped: [], removalSkipped: null, counts: {} };
  const push = (list: Item[], item: Item) => { if (list.length < REPORT_LIST_MAX) list.push(item); };
  const tally: Record<string, number> = { created: 0, linked: 0, updated: 0, suspended: 0, restored: 0, skipped: 0 };
  const add = (k: keyof typeof tally, list: Item[], item: Item) => { tally[k]!++; push(list, item); };

  let entries: DirectoryEntry[];
  let dirGroups: DirectoryGroup[] | null = null;
  try {
    const client = await directoryFactory().open(connectionOf(c));
    try {
      entries = await client.users(MAX_DIRECTORY_USERS + 1);
      if (c.syncGroups && client.groups) {
        const presetFilter = (c.attributes as { id?: string }).id === "entryUUID" ? PRESETS.openldap.groupFilter : PRESETS.ad.groupFilter;
        dirGroups = await client.groups(c.groupFilter ?? presetFilter, MAX_DIRECTORY_GROUPS + 1);
      }
    } finally { await client.close(); }
  } catch (e) {
    if (!dry) await db.update(D).set({ lastRunAt: new Date(), lastStatus: "error", lastError: (e as Error).message.slice(0, 500) }).where(eq(D.id, c.id));
    throw e;
  }
  if (entries.length > MAX_DIRECTORY_USERS) throw new AppError("invalid_input", `The directory returned more than ${MAX_DIRECTORY_USERS} users. Narrow the filter or base DN.`);
  report.directoryUsers = entries.length;

  const org = (await db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) }))!;
  const domains = await db.select().from(schema.domains).where(eq(schema.domains.orgId, orgId));
  // An alias domain stands for its target: name@alias is name@target.
  const domainByName = new Map(domains.map((d) => [d.name.toLowerCase(), d.aliasOfDomainId ? domains.find((t) => t.id === d.aliasOfDomainId) : d]));
  const members = await db.select({ u: schema.users, m: schema.orgMembers }).from(schema.orgMembers).innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId)).where(eq(schema.orgMembers.orgId, orgId));
  const managed = members.filter((x) => x.u.directoryManaged);
  const byEmail = new Map(members.map((x) => [x.u.email.toLowerCase(), x]));
  const seen = new Set<string>();

  const setStatus = async (userId: string, suspend: boolean) => {
    if (dry) return;
    await db.transaction(async (tx) => {
      const status = suspend ? "suspended" as const : "active" as const;
      await tx.update(schema.orgMembers).set({ status }).where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.userId, userId)));
      await tx.update(schema.users).set({ status, directorySuspended: suspend, updatedAt: new Date() }).where(eq(schema.users.id, userId));
      if (suspend) {
        await tx.update(schema.sessions).set({ revokedAt: new Date() }).where(and(eq(schema.sessions.userId, userId), isNull(schema.sessions.revokedAt)));
        await dropDelegatedForwardingForUser(tx, userId);
      }
    });
  };
  const suspend = async (x: (typeof members)[number], why: string) => {
    if (x.m.role !== "user" || x.m.customRoleId) return add("skipped", report.skipped, { email: x.u.email, reason: `${why}, but administrators aren't suspended automatically` });
    await setStatus(x.u.id, true);
    add("suspended", report.suspended, { email: x.u.email, name: x.u.displayName, reason: why });
  };

  const seenEmails = new Set<string>();
  for (const e of entries) {
    if (!e.email) { add("skipped", report.skipped, { email: e.dn, reason: "No email address in the directory" }); continue; }
    const target = domainByName.get(e.email.split("@")[1] ?? "");
    if (target && target.name.toLowerCase() !== e.email.split("@")[1]) e.email = `${e.email.split("@")[0]}@${target.name}`.toLowerCase();
    if (seenEmails.has(e.email)) { add("skipped", report.skipped, { email: e.email, reason: "Two directory entries have this address" }); continue; }
    seenEmails.add(e.email);
    const domain = domainByName.get(e.email.split("@")[1] ?? "");
    if (!domain) { add("skipped", report.skipped, { email: e.email, reason: "Not on one of your organization's domains" }); continue; }
    const match = managed.find((x) => x.u.directoryId === e.id) ?? managed.find((x) => x.u.email.toLowerCase() === e.email);
    if (match) {
      seen.add(match.u.id);
      if (match.u.email.toLowerCase() !== e.email) add("skipped", report.skipped, { email: match.u.email, reason: `The directory now says ${e.email}; email addresses aren't changed automatically` });
      const patch: Partial<typeof schema.users.$inferInsert> = {};
      if (e.name && e.name !== match.u.displayName) { patch.displayName = e.name.slice(0, 100); add("updated", report.updated, { email: match.u.email, name: e.name, reason: `Name was "${match.u.displayName}"` }); }
      if (e.dn !== match.u.directoryDn) patch.directoryDn = e.dn;
      if (e.id !== match.u.directoryId) patch.directoryId = e.id;
      if (Object.keys(patch).length && !dry) await db.update(schema.users).set({ ...patch, updatedAt: new Date() }).where(eq(schema.users.id, match.u.id));
      const isActive = match.u.status === "active" && match.m.status === "active";
      if (e.disabled && isActive && c.onRemoved === "suspend") await suspend(match, "Disabled in the directory");
      else if (!e.disabled && match.u.directorySuspended) { await setStatus(match.u.id, false); add("restored", report.restored, { email: match.u.email, name: match.u.displayName }); }
      continue;
    }
    const existing = byEmail.get(e.email);
    if (existing) {
      if (existing.m.role === "super_admin") { add("skipped", report.skipped, { email: e.email, reason: "The super admin keeps a Bishnoi password, so the organization can't be locked out" }); continue; }
      // Linking hands the account's password check to the directory server, which whoever edits the
      // connection controls: administrators (and holders of a custom admin role) keep their own password.
      if (existing.m.role !== "user" || existing.m.customRoleId) { add("skipped", report.skipped, { email: e.email, reason: "Administrators keep their Bishnoi password and aren't linked to the directory" }); continue; }
      if (!c.linkExisting) { add("skipped", report.skipped, { email: e.email, reason: "Already has an account (linking is off)" }); continue; }
      seen.add(existing.u.id);
      if (!dry) await db.update(schema.users).set({ directoryManaged: true, directoryDn: e.dn, directoryId: e.id, displayName: e.name ? e.name.slice(0, 100) : existing.u.displayName, updatedAt: new Date() }).where(eq(schema.users.id, existing.u.id));
      add("linked", report.linked, { email: e.email, name: e.name });
      if (e.disabled && existing.u.status === "active" && c.onRemoved === "suspend") await suspend(existing, "Disabled in the directory");
      continue;
    }
    if (e.disabled) { add("skipped", report.skipped, { email: e.email, reason: "Disabled in the directory" }); continue; }
    if (!c.createUsers) { add("skipped", report.skipped, { email: e.email, reason: "No account here (creating users is off)" }); continue; }
    const taken = (await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, e.email) })) ?? (await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, e.email) }))
      ?? (await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.address, e.email) })) ?? (await db.query.users.findFirst({ where: eq(schema.users.email, e.email) }));
    if (taken) { add("skipped", report.skipped, { email: e.email, reason: "The address is already used by a mailbox, alias or group" }); continue; }
    if (!domain.verifiedAt && !allowUnverifiedDomainAccounts()) { add("skipped", report.skipped, { email: e.email, reason: "The domain isn't verified yet" }); continue; }
    if (!dry) {
      await db.transaction(async (tx) => {
        const [u] = await tx.insert(schema.users).values({ email: e.email, passwordHash: DIRECTORY_PASSWORD_HASH, displayName: (e.name || e.email).slice(0, 100), emailVerifiedAt: new Date(), directoryManaged: true, directoryDn: e.dn, directoryId: e.id }).returning({ id: schema.users.id });
        await tx.insert(schema.orgMembers).values({ orgId, userId: u!.id, role: "user" });
        await createMailbox(tx, { orgId, domainId: domain.id, address: e.email, displayName: (e.name || e.email).slice(0, 100), quotaBytes: org.defaultQuotaBytes, ownerUserId: u!.id });
      });
    }
    add("created", report.created, { email: e.email, name: e.name });
  }

  // People who are no longer in the directory (or no longer match the filter).
  if (c.onRemoved === "suspend") {
    const gone = managed.filter((x) => !seen.has(x.u.id) && x.u.status === "active" && x.m.status === "active");
    const limit = Math.max(5, Math.ceil(managed.length * 0.3));
    if (gone.length && !entries.length) report.removalSkipped = "The directory returned no users, so nobody was suspended. Check the base DN and filter.";
    else if (gone.length > limit && !opts.force) report.removalSkipped = `This run would suspend ${gone.length} of ${managed.length} synced people. Nobody was suspended: check the filter, or choose “Run anyway” to confirm.`;
    else for (const x of gone) await suspend(x, "No longer in the directory");
  }

  if (dirGroups) report.groups = await syncGroups(orgId, dirGroups, dry);

  report.counts = tally;
  if (!dry) {
    await db.update(D).set({ lastRunAt: new Date(), lastStatus: report.removalSkipped ? "warning" : "ok", lastError: report.removalSkipped, lastReport: report as unknown as Record<string, unknown> }).where(eq(D.id, c.id));
    await audit({ orgId, actorUserId, action: "admin.directory.sync", targetType: "org", targetId: orgId, meta: { ...tally, directoryUsers: entries.length, forced: Boolean(opts.force), removalSkipped: Boolean(report.removalSkipped) } });
  }
  return report;
}

/**
 * For sign-in: true / false, or throws when the directory can't be checked.
 * Anyone with admin access (an administrator, or a custom admin role) always signs in with their Bishnoi
 * password, never the directory's: whoever can change the directory settings (a custom role can) could otherwise
 * point them at a server of their own and sign in as that administrator.
 */
export async function checkDirectoryPassword(user: { id: string; directoryDn: string | null; passwordHash: string }, password: string): Promise<boolean> {
  const db = getDb();
  const m = await db.query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.id) });
  if (m && (m.role !== "user" || m.customRoleId)) return verifyPassword(password, user.passwordHash);
  const c = m ? await db.query.directoryConfigs.findFirst({ where: eq(D.orgId, m.orgId) }) : undefined;
  // Sign-in works whenever a directory is connected; "enabled" only controls the automatic schedule.
  if (!c) throw new AppError("forbidden", "Your organization's directory is no longer connected. Contact your administrator.");
  // Never send someone's password over an unencrypted connection.
  if (plaintextBlocked(c)) throw new AppError("internal", "Your organization's directory can't be reached right now. Try again in a few minutes.");
  try {
    return await directoryFactory().verifyPassword(connectionOf(c), user.directoryDn ?? "", password);
  } catch {
    throw new AppError("internal", "Your organization's directory can't be reached right now. Try again in a few minutes.");
  }
}

export const directoryJob: JobHandler = async (p) => {
  const orgId = String(p.orgId ?? "");
  const c = await getDb().query.directoryConfigs.findFirst({ where: eq(D.orgId, orgId) });
  if (!c?.enabled) return; // turned off or removed: the schedule ends
  await syncDirectory(orgId, null).catch(() => undefined); // errors are recorded on the settings
  return { requeueAt: new Date(Date.now() + c.intervalHours * 3600_000) };
};

/** Maintenance: every enabled directory has a run scheduled. */
export async function ensureDirectorySyncScheduled() {
  const rows = await getDb().select({ orgId: D.orgId }).from(D).where(and(eq(D.enabled, true),
    sql`not exists (select 1 from jobs j where j.queue = ${DIRECTORY_QUEUE} and j.dedupe_key = 'dir:' || ${D.orgId}::text and j.status in ('pending','running'))`));
  for (const r of rows) await enqueue(DIRECTORY_QUEUE, { orgId: r.orgId }, { dedupeKey: `dir:${r.orgId}`, maxAttempts: 3 });
}

/**
 * Group sync: each directory group becomes (or updates) a Bishnoi group provisioned by "directory",
 * with the synced people among its members (matched by their directory DN). Directory groups that are
 * gone are removed, unless the directory returned no groups at all (then nothing is removed).
 */
async function syncGroups(orgId: string, groups: DirectoryGroup[], dry: boolean): Promise<NonNullable<SyncReport["groups"]>> {
  const db = getDb();
  const out: NonNullable<SyncReport["groups"]> = { directoryGroups: groups.length, created: [], changed: [], removed: [], skipped: null };
  if (groups.length > MAX_DIRECTORY_GROUPS) { out.skipped = `The directory returned more than ${MAX_DIRECTORY_GROUPS} groups. Narrow the group filter.`; return out; }
  const people = await db.select({ id: schema.users.id, dn: schema.users.directoryDn }).from(schema.users)
    .innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.users.directoryManaged, true)));
  const userByDn = new Map(people.filter((p) => p.dn).map((p) => [p.dn!.toLowerCase(), p.id]));
  const mailboxOf = await ownMailboxesOf(orgId, people.map((p) => p.id));
  const seen = new Set<string>();
  for (const g of groups) {
    seen.add(g.id);
    const mailboxIds = g.memberDns.map((dn) => userByDn.get(dn.toLowerCase())).filter((id): id is string => Boolean(id)).map((id) => mailboxOf.get(id)).filter((m): m is string => Boolean(m));
    if (dry) {
      const existing = await findProvisioned(orgId, "directory", g.id);
      if (!existing) { if (out.created.length < 200) out.created.push({ email: g.email || g.name, name: g.name, reason: `${mailboxIds.length} members` }); }
      continue;
    }
    const row = await upsertProvisionedGroup(orgId, "directory", { externalId: g.id, name: g.name, email: g.email || null });
    const diff = await setProvisionedMembers(orgId, row.id, mailboxIds);
    if (row.created) { if (out.created.length < 200) out.created.push({ email: row.address, name: row.name, reason: `${mailboxIds.length} members` }); }
    else if (diff.added || diff.removed) { if (out.changed.length < 200) out.changed.push({ email: row.address, name: row.name, reason: `${diff.added} added, ${diff.removed} removed` }); }
  }
  const ours = await db.select({ id: schema.mailGroups.id, address: schema.mailGroups.address, name: schema.mailGroups.name, externalId: schema.mailGroups.externalId })
    .from(schema.mailGroups).where(and(eq(schema.mailGroups.orgId, orgId), eq(schema.mailGroups.provisionedBy, "directory")));
  const gone = ours.filter((g) => !seen.has(g.externalId ?? ""));
  if (gone.length && !groups.length) out.skipped = "The directory returned no groups, so no groups were removed. Check the group filter.";
  else for (const g of gone) {
    if (!dry) await deleteProvisionedGroup(orgId, "directory", g.id);
    if (out.removed.length < 200) out.removed.push({ email: g.address, name: g.name });
  }
  return out;
}
