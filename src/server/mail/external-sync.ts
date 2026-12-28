/**
 * External account sync: people connect an outside IMAP or POP3 account and new
 * mail is copied into Bishnoi on a schedule.
 *
 * - Read-only on the source (folders are opened read-only; nothing is deleted
 *   or marked), so the other provider keeps working as before.
 * - Incremental: per source folder we keep UIDVALIDITY + the highest UID
 *   fetched. A changed UIDVALIDITY re-reads the last 30 days; per-folder
 *   Message-ID dedupe in ingest prevents copies.
 * - POP3 (Inbox only): we keep the UIDLs already fetched that are still on the
 *   server; anything else is new. Nothing is ever deleted on the server (no DELE).
 *   "Last 30 days" on the first sync reads each message's Date header (TOP n 0).
 * - Scheduling: each `external.sync` job returns { requeueAt } for the next
 *   run (dedupe key `ext:<id>`, so there is never more than one waiting).
 *   Maintenance re-creates a missing schedule; "Sync now" pulls it forward.
 * - A rejected password stops the schedule (status "error") so we don't keep
 *   hammering the provider; other errors are shown and retried with backoff: each
 *   failed run in a row doubles the wait (up to MAX_BACKOFF_MS).
 * - Sign-in: a password, or a Microsoft / Google sign-in (IMAP with XOAUTH2, the
 *   organization's app; migration/oauth.ts), renewed before each run.
 * - Mode: periodic, or once (a one-time import: the account is "done" after the
 *   first full pass). POP3 can delete mail on the server once it is copied
 *   (leaveOnServer false).
 */
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { enqueue, type JobHandler } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { decryptSecret, encryptSecret } from "../security/crypto";
import { folderByKind } from "../org/provisioning";
import { importFailureKind, importGivenUp, ingestRaw, isTransientIngestError, nextImportFailure } from "./ingest";
import { policyForMailbox } from "./policy";
import { normalizeEmail } from "./address";
import { HOST_RE, SourceAuthError, sourceFactory, vetHost, type MailSource } from "../migration/source";
import { ensureFolderPath, planFolders, sourceProvider } from "../migration/engine";
import type { MailboxContext } from "../auth/authz";
import { Pop3Client, Pop3TooLargeError } from "./pop3-client";
import { beginSignIn, connectWithToken, consentReady, consentToken, isOAuthProvider, OAuthGrantError, orgApp, providerImap, sealTokens, OAUTH_PROVIDERS, type OAuthProvider, type TokenSet } from "../migration/oauth";

export const SYNC_QUEUE = "external.sync";
export const MAX_ACCOUNTS = 5;
export const INTERVALS = [5, 10, 15, 30, 60] as const;
const CHUNK = 25;
const MAX_MESSAGE_BYTES = 50 * 1024 * 1024;
const RECENT_DAYS = 30;
/** Longest wait between runs after repeated failures. */
const MAX_BACKOFF_MS = 24 * 3600_000;
/** Minutes until the next run after `fails` failed runs in a row: the interval, doubled per failure. */
export const backoffMinutes = (intervalMinutes: number, fails: number) => Math.min(MAX_BACKOFF_MS / 60_000, intervalMinutes * 2 ** Math.min(Math.max(fails, 0), 10));
/** POP3: longest time between progress saves (see syncPop3). */
const SAVE_EVERY_MS = 5_000;
/** The save on a failed run is retried this many times, waiting EXIT_SAVE_DELAY_MS longer each time. */
const EXIT_SAVE_RETRIES = 2;
const EXIT_SAVE_DELAY_MS = 2_000;
let BUDGET_MS = 2 * 60_000;
/** Tests: shorten the per-run time budget. */
export function setSyncBudgetMs(ms: number) { BUDGET_MS = ms; }

const X = schema.externalAccounts;
const dedupe = (id: string) => `ext:${id}`;

const interval = z.number().int().refine((n) => (INTERVALS as readonly number[]).includes(n), `Check every ${INTERVALS.join(", ")} minutes`);
export const accountInput = z.object({
  protocol: z.enum(["imap", "pop3"]).default("imap"),
  email: z.string().trim().toLowerCase().email("Enter the email address of the account").max(320),
  host: z.string().trim().toLowerCase().max(253).regex(HOST_RE, "Enter a server name such as imap.gmail.com or pop.gmail.com"),
  port: z.number().int().min(1).max(65535).default(993),
  secure: z.boolean().default(true),
  username: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(1000),
  folderScope: z.enum(["inbox", "all"]).default("inbox"),
  /** A folder named after the account, the Inbox, or an existing folder (its id). */
  deliverTo: z.union([z.enum(["folder", "inbox"]), z.string().uuid()]).default("folder"),
  intervalMinutes: interval.default(10),
  initialSync: z.enum(["new", "recent", "all"]).default("recent"),
  mode: z.enum(["periodic", "once"]).default("periodic"),
  /** POP3 only: false deletes mail on the other server once it is copied here. */
  leaveOnServer: z.boolean().default(true),
});
/** The same settings for a provider sign-in (no server or password). */
export const providerImportInput = accountInput.pick({ folderScope: true, deliverTo: true, intervalMinutes: true, initialSync: true, mode: true })
  .extend({ provider: z.enum(OAUTH_PROVIDERS) });
// No defaults: a partial update must not reset settings that weren't sent.
const patchInput = z.object({
  password: z.string().min(1).max(1000),
  intervalMinutes: interval,
  folderScope: z.enum(["inbox", "all"]),
  paused: z.boolean(),
  leaveOnServer: z.boolean(),
}).partial();

async function assertAllowed(mailboxId: string) {
  const { rules } = await policyForMailbox(mailboxId);
  if (!rules.externalAccounts) throw new AppError("forbidden", "Your organization doesn't allow connecting outside mail accounts");
}

const publicAccount = (a: typeof X.$inferSelect, folderName: string | null) => ({
  id: a.id, protocol: a.protocol, email: a.email, host: a.host, port: a.port, secure: a.secure, username: a.username, status: a.status,
  authKind: a.authKind, oauthProvider: a.oauthProvider, mode: a.mode, leaveOnServer: a.leaveOnServer, failCount: a.failCount,
  folderScope: a.folderScope, intervalMinutes: a.intervalMinutes, initialSync: a.initialSync, targetFolderId: a.targetFolderId, targetFolderName: folderName ?? "Inbox",
  messagesImported: a.messagesImported, lastSyncAt: a.lastSyncAt, lastSuccessAt: a.lastSuccessAt, lastError: a.lastError, createdAt: a.createdAt,
});

async function orgAccount(mailboxId: string, id: string) {
  const a = await getDb().query.externalAccounts.findFirst({ where: and(eq(X.id, id), eq(X.mailboxId, mailboxId)) });
  if (!a) throw notFound("External account");
  return a;
}

type SignIn = { protocol?: string; host: string; port: number; secure: boolean; username: string; password: string };

/**
 * Sign-in attempts to outside servers per mailbox (testing or adding an account): 10 in 10 minutes, so this server
 * can't be used to guess passwords on someone else's mail server or to probe hosts and ports.
 */
const SIGN_IN_WINDOW_MS = 10 * 60_000, SIGN_IN_MAX = 10;
const signIns = new Map<string, number[]>();
function countSignIn(mailboxId: string) {
  const now = Date.now();
  const recent = (signIns.get(mailboxId) ?? []).filter((t) => now - t < SIGN_IN_WINDOW_MS);
  if (recent.length >= SIGN_IN_MAX) throw new AppError("rate_limited", "Too many sign-in attempts. Wait a few minutes and try again.");
  recent.push(now);
  signIns.set(mailboxId, recent);
  if (signIns.size > 10_000) for (const [k, v] of signIns) if (!v.some((t) => now - t < SIGN_IN_WINDOW_MS)) signIns.delete(k);
}

/**
 * A short reason for a failed connection, not the raw socket error (which would describe hosts and ports beyond the
 * mail server the person entered).
 */
function connectReason(e: unknown): string {
  const err = e as { code?: string; message?: string };
  const msg = `${err.code ?? ""} ${err.message ?? ""}`;
  return /ENOTFOUND|EAI_AGAIN|could not be found/i.test(msg) ? "Couldn't connect: the server name couldn't be found"
    : /ECONNREFUSED/.test(msg) ? "Couldn't connect: the connection was refused (check the server name and port)"
      : /ETIMEDOUT|timeout|timed out/i.test(msg) ? "Couldn't connect: the connection timed out"
        : /certificate|TLS|SSL|self[- ]signed|STARTTLS/i.test(msg) ? "Couldn't connect: the secure connection failed (check the port and SSL/TLS setting)"
          : /auth|login|password|credential/i.test(msg) ? "The server rejected the sign-in"
            : "Couldn't connect to the server";
}

/** Sign in and close; throws a friendly error on failure. Returns the folder count (IMAP) or message count (POP3). */
async function trySignIn(cfg: SignIn, mailboxId?: string) {
  if (mailboxId) countSignIn(mailboxId);
  if (cfg.protocol === "pop3") {
    let pop: Pop3Client;
    try {
      pop = await Pop3Client.connect(cfg);
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError("invalid_input", e instanceof SourceAuthError
        ? "The server rejected the username or password. Gmail, Outlook and Yahoo need POP turned on in their settings, and an app password when two-step verification is on."
        : connectReason(e));
    }
    try { await pop.uidl(); return await pop.count(); } catch (e) { throw new AppError("invalid_input", connectReason(e)); } finally { await pop.quit(); }
  }
  let src: MailSource;
  try {
    src = await sourceFactory()(cfg);
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError("invalid_input", e instanceof SourceAuthError
      ? "The server rejected the username or password. Gmail, Outlook and Yahoo need an app password when two-step verification is on."
      : connectReason(e));
  }
  try { return (await src.listFolders()).length; } finally { await src.close().catch(() => undefined); }
}

/** Providers people can sign in with here: the organization set up the app and lets people import. */
export async function importProviders(mailboxId: string): Promise<OAuthProvider[]> {
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } });
  if (!mb) return [];
  const apps = await getDb().select().from(schema.migrationOauthApps).where(eq(schema.migrationOauthApps.orgId, mb.orgId));
  return OAUTH_PROVIDERS.filter((p) => apps.some((a) => a.provider === p && a.allowUserImport && consentReady(a)));
}

export async function listAccounts(mailboxId: string) {
  const rows = await getDb().select({ a: X, folder: schema.folders.name }).from(X).leftJoin(schema.folders, eq(schema.folders.id, X.targetFolderId)).where(eq(X.mailboxId, mailboxId)).orderBy(X.createdAt);
  const { rules } = await policyForMailbox(mailboxId);
  return { allowed: rules.externalAccounts, maxAccounts: MAX_ACCOUNTS, providers: rules.externalAccounts ? await importProviders(mailboxId) : [], accounts: rows.map((r) => publicAccount(r.a, r.folder)) };
}

/** Where fetched mail goes: a folder named after the account, the Inbox (null), or one of the mailbox's folders. */
async function targetFolder(mailboxId: string, deliverTo: string, email: string): Promise<{ id: string | null; name: string | null }> {
  if (deliverTo === "inbox") return { id: null, name: null };
  if (deliverTo === "folder") return { id: await ensureFolderPath(mailboxId, null, [email.replace(/[/\\]/g, "-").slice(0, 100)]), name: email };
  const f = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.id, deliverTo), eq(schema.folders.mailboxId, mailboxId)) });
  if (!f || !["inbox", "archive", "custom"].includes(f.kind)) throw new AppError("invalid_input", "Choose your Inbox, Archive or one of your own folders");
  return { id: f.kind === "inbox" ? null : f.id, name: f.kind === "inbox" ? null : f.name };
}

/** Limits shared by accounts added with a password and with a provider sign-in. */
async function assertCanAdd(ctx: MailboxContext, v: { email: string; host: string; username: string; mode: string; initialSync: string }) {
  const existing = await getDb().select({ id: X.id, host: X.host, username: X.username }).from(X).where(eq(X.mailboxId, ctx.mailboxId));
  if (existing.length >= MAX_ACCOUNTS) throw new AppError("invalid_input", `You can connect up to ${MAX_ACCOUNTS} accounts`);
  if (existing.some((e) => e.host === v.host && e.username.toLowerCase() === v.username.toLowerCase())) throw new AppError("conflict", "This account is already connected");
  if (normalizeEmail(v.email) === ctx.address) throw new AppError("invalid_input", "That's this mailbox's own address");
  if (v.mode === "once" && v.initialSync === "new") throw new AppError("invalid_input", "A one-time import needs mail to copy: choose all mail or the last 30 days");
}

export async function testAccount(mailboxId: string, raw: unknown) {
  await assertAllowed(mailboxId);
  const v = accountInput.pick({ protocol: true, host: true, port: true, secure: true, username: true, password: true }).parse(raw);
  const n = await trySignIn(v, mailboxId);
  return v.protocol === "pop3" ? { ok: true, folders: 1, messages: n } : { ok: true, folders: n };
}

export async function addAccount(ctx: MailboxContext, userId: string, raw: unknown) {
  await assertAllowed(ctx.mailboxId);
  const v = accountInput.parse(raw);
  const db = getDb();
  await assertCanAdd(ctx, v);
  await vetHost(v.host);
  await trySignIn(v, ctx.mailboxId); // only save details that work
  const target = await targetFolder(ctx.mailboxId, v.deliverTo, v.email);
  const [a] = await db.insert(X).values({
    mailboxId: ctx.mailboxId, protocol: v.protocol, email: v.email, host: v.host, port: v.port, secure: v.secure, username: v.username, passwordEnc: encryptSecret(v.password),
    targetFolderId: target.id, folderScope: v.protocol === "pop3" ? "inbox" : v.folderScope, intervalMinutes: v.intervalMinutes, initialSync: v.initialSync,
    mode: v.mode, leaveOnServer: v.protocol === "pop3" ? v.leaveOnServer : true,
  }).returning();
  await enqueue(SYNC_QUEUE, { accountId: a!.id }, { dedupeKey: dedupe(a!.id), maxAttempts: 3 });
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "user.external_account_add", targetType: "external_account", targetId: a!.id, meta: { email: v.email, host: v.host, protocol: v.protocol, mode: v.mode, leaveOnServer: a!.leaveOnServer } });
  return publicAccount(a!, target.name);
}

export async function updateAccount(ctx: MailboxContext, userId: string, id: string, raw: unknown) {
  const a = await orgAccount(ctx.mailboxId, id);
  const v = patchInput.parse(raw);
  const set: Partial<typeof X.$inferInsert> = { updatedAt: new Date() };
  if (v.password) {
    if (a.authKind === "oauth") throw new AppError("invalid_input", "This account signs in with the provider. Choose Sign in again.");
    await trySignIn({ protocol: a.protocol, host: a.host, port: a.port, secure: a.secure, username: a.username, password: v.password }, ctx.mailboxId);
    Object.assign(set, { passwordEnc: encryptSecret(v.password), status: "active", lastError: null });
  }
  if (v.intervalMinutes) set.intervalMinutes = v.intervalMinutes;
  if (v.folderScope && a.protocol !== "pop3") set.folderScope = v.folderScope;
  if (v.leaveOnServer !== undefined && a.protocol === "pop3") set.leaveOnServer = v.leaveOnServer;
  if (v.paused !== undefined && a.status !== "done") set.status = v.paused ? "paused" : "active";
  if (set.status === "active") await assertAllowed(ctx.mailboxId);
  await getDb().update(X).set(set).where(eq(X.id, a.id));
  if (set.status === "active") await syncNow(ctx.mailboxId, a.id);
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "user.external_account_update", targetType: "external_account", targetId: a.id, meta: { email: a.email, password: v.password ? "changed" : undefined, paused: v.paused, leaveOnServer: v.leaveOnServer } });
}

export async function removeAccount(ctx: MailboxContext, userId: string, id: string) {
  const a = await orgAccount(ctx.mailboxId, id);
  await getDb().delete(X).where(eq(X.id, a.id)); // its scheduled job finds nothing and stops
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "user.external_account_remove", targetType: "external_account", targetId: a.id, meta: { email: a.email } });
}

/** Run as soon as possible: pull a waiting run forward, or queue one if none is waiting or running. */
export async function syncNow(mailboxId: string, id: string) {
  let a = await orgAccount(mailboxId, id);
  // A finished one-time import can be run again: it copies only mail that arrived since.
  if (a.status === "done") {
    await assertAllowed(mailboxId);
    [a] = await getDb().update(X).set({ status: "active", updatedAt: new Date() }).where(eq(X.id, a.id)).returning() as [typeof a];
  }
  if (a.status !== "active") throw new AppError("conflict", a.status === "paused" ? "Resume this account first" : a.authKind === "oauth" ? "Sign in again first" : "Update the password first");
  const pulled = await getDb().update(schema.jobs).set({ runAt: new Date() })
    .where(and(eq(schema.jobs.queue, SYNC_QUEUE), eq(schema.jobs.dedupeKey, dedupe(a.id)), eq(schema.jobs.status, "pending"))).returning({ id: schema.jobs.id });
  if (!pulled.length) await enqueue(SYNC_QUEUE, { accountId: a.id }, { dedupeKey: dedupe(a.id), maxAttempts: 3 });
}

/** Maintenance: every active account has a run waiting or in progress. */
export async function ensureSyncScheduled() {
  const rows = await getDb().select({ id: X.id }).from(X).where(and(eq(X.status, "active"),
    sql`not exists (select 1 from jobs j where j.queue = ${SYNC_QUEUE} and j.dedupe_key = 'ext:' || ${X.id}::text and j.status in ('pending','running'))`));
  for (const r of rows) await enqueue(SYNC_QUEUE, { accountId: r.id }, { dedupeKey: dedupe(r.id), maxAttempts: 3 });
}

// ================================================================ the sync job
type Target = { path: string; folderId: () => Promise<string>; direction: "inbound" | "outbound" };
/**
 * Per source folder. `initial`/`since`: the first pass hasn't finished, and its "last 30 days" cutoff (ms).
 * `failUid`/`failCount` (`failUidl` for POP3): the message that failed on our side and how many runs in a row;
 * `failTries`: how many more runs it failed while our side wasn't working either (see importFailureKind).
 */
type SyncEntry = (typeof X.$inferSelect)["syncState"][string];
/**
 * `missing`: messages the server listed but didn't send (often a passing problem on its side), by UID → runs tried:
 * fetched again on the next runs, up to MISSING_TRIES, instead of being passed over for good.
 */
type ImapFolderState = SyncEntry & { failUid?: number; failCount?: number; failTries?: number; missing?: Record<string, number> };
const MISSING_TRIES = 5;
/** At most this many remembered per folder (a server that returns nothing at all mustn't grow the state forever). */
const MAX_MISSING = 200;

/** Sign in to an account's IMAP server: its password, or a provider token (renewed and kept when it runs out). */
async function openExternalSource(a: typeof X.$inferSelect): Promise<MailSource> {
  if (a.authKind !== "oauth") return sourceFactory()({ host: a.host, port: a.port, secure: a.secure, username: a.username, password: decryptSecret(a.passwordEnc) });
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, a.mailboxId), columns: { orgId: true } });
  const app = mb && isOAuthProvider(a.oauthProvider) ? await orgApp(mb.orgId, a.oauthProvider) : undefined;
  if (!app || !isOAuthProvider(a.oauthProvider)) throw new OAuthGrantError("The sign-in app for this provider was removed");
  let enc = a.oauthEnc;
  return connectWithToken({ ...providerImap(a.oauthProvider), username: a.username },
    (force) => consentToken(app, enc, async (next) => { enc = next; await getDb().update(X).set({ oauthEnc: next }).where(eq(X.id, a.id)); }, force));
}

// ================================================================ provider sign-in (people importing their own mailbox)
/** Start "Import from Gmail / Outlook.com": the settings travel with the sign-in and are applied when it returns. */
export async function startProviderImport(ctx: MailboxContext, userId: string, raw: unknown) {
  await assertAllowed(ctx.mailboxId);
  const v = providerImportInput.parse(raw);
  if (!(await importProviders(ctx.mailboxId)).includes(v.provider)) throw new AppError("forbidden", "Your organization doesn't allow importing from this provider");
  if (v.deliverTo !== "folder" && v.deliverTo !== "inbox") await targetFolder(ctx.mailboxId, v.deliverTo, "");
  const n = (await getDb().select({ id: X.id }).from(X).where(eq(X.mailboxId, ctx.mailboxId))).length;
  if (n >= MAX_ACCOUNTS) throw new AppError("invalid_input", `You can connect up to ${MAX_ACCOUNTS} accounts`);
  if (v.mode === "once" && v.initialSync === "new") throw new AppError("invalid_input", "A one-time import needs mail to copy: choose all mail or the last 30 days");
  return beginSignIn({ userId, orgId: ctx.orgId, provider: v.provider, purpose: "user_import", target: { mailboxId: ctx.mailboxId, settings: v } });
}

/** "Sign in again" for a provider account whose sign-in expired or was revoked. */
export async function reauthorizeAccount(ctx: MailboxContext, userId: string, id: string) {
  const a = await orgAccount(ctx.mailboxId, id);
  if (a.authKind !== "oauth" || !isOAuthProvider(a.oauthProvider)) throw new AppError("invalid_input", "This account signs in with a password");
  await assertAllowed(ctx.mailboxId);
  return beginSignIn({ userId, orgId: ctx.orgId, provider: a.oauthProvider, purpose: "user_import", target: { mailboxId: ctx.mailboxId, accountId: a.id }, loginHint: a.username });
}

/** The provider sent the person back with a token: connect the account (or renew its sign-in). */
export async function completeProviderImport(ctx: MailboxContext, userId: string, provider: OAuthProvider, target: Record<string, unknown>, tokens: TokenSet, email: string | null) {
  await assertAllowed(ctx.mailboxId);
  if (!(await importProviders(ctx.mailboxId)).includes(provider)) throw new AppError("forbidden", "Your organization doesn't allow importing from this provider");
  if (!email) throw new AppError("invalid_input", "The provider didn't say which account signed in", { oauthError: "no_email" });
  const db = getDb();
  if (typeof target.accountId === "string") {
    const a = await orgAccount(ctx.mailboxId, target.accountId);
    if (email !== a.username.toLowerCase()) throw new AppError("invalid_input", "The account signed in isn't the one listed", { oauthError: "wrong_account" });
    await db.update(X).set({ oauthEnc: sealTokens(tokens), status: a.status === "done" ? "done" : "active", failCount: 0, lastError: null, updatedAt: new Date() }).where(eq(X.id, a.id));
    if (a.status !== "done") await syncNow(ctx.mailboxId, a.id);
    await audit({ orgId: ctx.orgId, actorUserId: userId, action: "user.external_account_update", targetType: "external_account", targetId: a.id, meta: { email: a.email, signIn: "renewed" } });
    return a.id;
  }
  const v = providerImportInput.parse(target.settings);
  const imap = providerImap(provider);
  await assertCanAdd(ctx, { email, host: imap.host, username: email, mode: v.mode, initialSync: v.initialSync });
  const t = await targetFolder(ctx.mailboxId, v.deliverTo, email);
  const [a] = await db.insert(X).values({
    mailboxId: ctx.mailboxId, protocol: "imap", email, ...imap, username: email, passwordEnc: "", authKind: "oauth", oauthProvider: provider, oauthEnc: sealTokens(tokens),
    targetFolderId: t.id, folderScope: v.folderScope, intervalMinutes: v.intervalMinutes, initialSync: v.initialSync, mode: v.mode,
  }).returning();
  await enqueue(SYNC_QUEUE, { accountId: a!.id }, { dedupeKey: dedupe(a!.id), maxAttempts: 3 });
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "user.external_account_add", targetType: "external_account", targetId: a!.id, meta: { email, host: imap.host, provider, mode: v.mode } });
  return a!.id;
}

export const syncJob: JobHandler = async (payload) => {
  const db = getDb();
  const a = await db.query.externalAccounts.findFirst({ where: eq(X.id, String(payload.accountId ?? "")) });
  if (!a || a.status !== "active") return; // removed, paused or needs attention: the schedule ends here
  const next = () => ({ requeueAt: new Date(Date.now() + a.intervalMinutes * 60_000) });
  const { rules } = await policyForMailbox(a.mailboxId);
  if (!rules.externalAccounts) {
    await db.update(X).set({ status: "paused", lastError: "Your organization turned off outside mail accounts", updatedAt: new Date() }).where(eq(X.id, a.id));
    return;
  }
  if (a.authKind === "oauth" && !(isOAuthProvider(a.oauthProvider) && (await importProviders(a.mailboxId)).includes(a.oauthProvider))) {
    await db.update(X).set({ status: "paused", lastError: "Your organization turned off importing from this provider", updatedAt: new Date() }).where(eq(X.id, a.id));
    return;
  }
  const started = Date.now();
  const state = { ...a.syncState };
  let imported = a.messagesImported, newMail = 0;
  // Messages passed over this run (too large, or the server listed them but returned no content): reported on the account.
  let passedOver = 0;
  let source: MailSource | null = null;
  const save = (extra: Partial<typeof X.$inferInsert> = {}) => db.update(X).set({ syncState: state, messagesImported: imported, lastSyncAt: new Date(), updatedAt: new Date(), ...extra }).where(eq(X.id, a.id));
  /** A complete run: failures in a row start over; a one-time import is finished (no next run). */
  const completed = async (extra: Partial<typeof X.$inferInsert>) => {
    await save({ ...extra, failCount: 0, lastSuccessAt: new Date(), ...(a.mode === "once" ? { status: "done" } : {}) });
    return a.mode === "once" ? undefined : next();
  };

  try {
    if (a.protocol === "pop3") {
      const r = await syncPop3(a, state, started, save, (fresh) => { imported++; if (!fresh) newMail++; });
      if (r === "over_quota") {
        await save({ lastError: "Your mailbox is full, so new mail from this account can't be copied. Free up space and it will continue." });
        return next();
      }
      if (r === "more") { await save(); return { requeueAt: new Date() }; }
      if (newMail) await publish({ type: "folders.changed", mailboxId: a.mailboxId });
      return await completed({ lastError: null });
    }
    source = await openExternalSource(a);
    // Gmail and Exchange name their special folders (and hold non-mail folders) in known ways, password or sign-in alike.
    const provider = a.authKind === "oauth" ? sourceProvider(a.oauthProvider ?? "") : a.host === "imap.gmail.com" ? "google" : a.host === "outlook.office365.com" ? "microsoft" : "imap";
    const plans = planFolders(await source.listFolders(), { skipSpamTrash: true, since: null, excludeFolders: [] }, provider);
    const root = async () => {
      if (a.targetFolderId && (await db.query.folders.findFirst({ where: and(eq(schema.folders.id, a.targetFolderId), eq(schema.folders.mailboxId, a.mailboxId)) }))) return a.targetFolderId;
      return (await folderByKind(db, a.mailboxId, "inbox")).id;
    };
    const targets: Target[] = [];
    for (const p of plans) {
      if ("skip" in p) continue;
      if (p.kind === "inbox") targets.unshift({ path: p.path, folderId: root, direction: "inbound" });
      else if (a.folderScope === "all") {
        const segs = p.kind === "custom" ? p.segments : [p.path.split(/[/.]/).pop()!.slice(0, 100) || p.kind];
        targets.push({ path: p.path, direction: p.direction, folderId: async () => ensureFolderPath(a.mailboxId, a.targetFolderId ? await root() : null, segs) });
      }
    }

    for (const t of targets) {
      const prev = state[t.path] as ImapFolderState | undefined;
      const all = await source.openFolder(t.path, 0, undefined).catch(() => null);
      if (!all) continue; // folder vanished between LIST and SELECT
      const fresh = !prev || prev.uidValidity !== all.uidValidity;
      let uids: number[];
      if (!fresh) {
        // A first pass cut short (time budget, a failure) continues with the same "last 30 days" cutoff.
        const since = prev.initial && prev.since ? new Date(prev.since) : undefined;
        uids = (since ? (await source.openFolder(t.path, 0, since)).uids : all.uids).filter((u) => u > prev.lastUid);
      } else if (!prev && a.initialSync === "new") {
        state[t.path] = { uidValidity: all.uidValidity, lastUid: all.uids[all.uids.length - 1] ?? 0 };
        continue;
      } else if (prev || a.initialSync === "recent") {
        uids = (await source.openFolder(t.path, 0, new Date(Date.now() - RECENT_DAYS * 86400_000))).uids;
      } else uids = all.uids;
      // Just below the first message picked, so a run cut short (time budget, a failure) continues from the
      // "last 30 days" selection instead of from UID 0, which would copy the whole folder. `initial` stays until
      // the first pass is done, so the rest of the backlog is copied silently (not announced as new mail) too.
      if (fresh) {
        const since = prev || a.initialSync === "recent" ? Date.now() - RECENT_DAYS * 86400_000 : null;
        state[t.path] = { uidValidity: all.uidValidity, lastUid: Math.max(0, (uids[0] ?? 1) - 1), initial: true, since };
      }
      const fs = state[t.path]! as ImapFolderState;
      const initial = fs.initial === true;
      const firstPassDone = () => { delete fs.initial; delete fs.since; };
      // Messages the server didn't send on an earlier run, still in the folder: tried again first.
      if (fs.missing) {
        const present = new Set(all.uids);
        for (const u of Object.keys(fs.missing)) if (!present.has(Number(u))) delete fs.missing[u];
        const again = Object.keys(fs.missing).map(Number).filter((u) => !uids.includes(u));
        if (again.length) uids = [...again.sort((x, y) => x - y), ...uids];
        if (!Object.keys(fs.missing).length) delete fs.missing;
      }
      if (!uids.length) { fs.lastUid = Math.max(fs.lastUid, all.uids[all.uids.length - 1] ?? 0); firstPassDone(); continue; }
      const folderId = await t.folderId();

      for (let i = 0; i < uids.length; i += CHUNK) {
        if (i > 0 && Date.now() - started > BUDGET_MS) { await save(); return { requeueAt: new Date() }; } // more to do: continue right away
        const chunk = uids.slice(i, i + CHUNK);
        const sizes = await source.sizes(chunk);
        // A message that failed on our side several runs in a row is given up on, so it can't hold up the rest.
        const giveUp = (u: number) => fs.failUid === u && importGivenUp({ count: fs.failCount, tries: fs.failTries });
        for (const u of chunk) if (giveUp(u)) console.error(`[external.sync] ${a.id}: skipped message UID ${u} in ${t.path} after ${fs.failCount ?? 0} failed attempts, and ${fs.failTries ?? 0} more while the scanner or database failed with it`);
        const wanted = chunk.filter((u) => (sizes.get(u) ?? 0) <= MAX_MESSAGE_BYTES && !giveUp(u));
        passedOver += chunk.filter((u) => (sizes.get(u) ?? 0) > MAX_MESSAGE_BYTES).length;
        const returned = new Set<number>();
        for await (const m of source.fetch(wanted)) {
          returned.add(m.uid);
          const r = await ingestRaw(m.source, { mailFrom: "", rcptTo: [] }, {
            importToFolderId: folderId, importMailboxId: a.mailboxId,
            // Received mail gets spam scoring, sender lists and filters like mail delivered here; sent mail doesn't.
            importRules: t.direction === "inbound",
            importMeta: { receivedAt: m.internalDate, isRead: m.flags.has("\\Seen"), flagged: m.flags.has("\\Flagged"), answered: m.flags.has("\\Answered"), direction: t.direction, silent: initial },
          }).catch(async (e: unknown) => {
            // Our side failed (scanner or database unreachable): stop before moving lastUid past this message, so
            // the next run starts with it again; the failures are counted per message (see giveUp), but only while
            // the rest of our side works, so an outage never gets good mail skipped. A message that can't be
            // stored at all is skipped, so it can't hold up the rest.
            if (isTransientIngestError(e)) {
              const kind = await importFailureKind(e);
              if (kind) {
                const f = nextImportFailure(fs.failUid === m.uid ? { count: fs.failCount, tries: fs.failTries } : null, kind);
                Object.assign(fs, { failUid: m.uid, failCount: f.count, failTries: f.tries });
              }
              throw e;
            }
            console.error(`[external.sync] ${a.id}: skipped a message that couldn't be imported`, e);
            return [];
          });
          const status = r[0]?.status;
          if (status === "over_quota") {
            await save({ lastError: "Your mailbox is full, so new mail from this account can't be copied. Free up space and it will continue." });
            return next();
          }
          if (status === "delivered" || status === "spam") { imported++; if (!initial) newMail++; }
          // Saved after every message: a retry resumes after the last one copied rather than fetching the chunk
          // again. Imports a filter moved elsewhere (or into Spam), and mail without a Message-ID, aren't
          // recognised as duplicates, so fetching them twice would copy them twice. (IMAP state is a few numbers per
          // folder, so this write stays small; POP3, whose state lists every UIDL, saves in batches instead.)
          fs.lastUid = Math.max(fs.lastUid, m.uid);
          if (fs.failUid !== undefined && fs.failUid <= m.uid) { delete fs.failUid; delete fs.failCount; delete fs.failTries; }
          await save();
        }
        // Not sent this time: tried again on later runs, a few times, before being reported as passed over.
        const missing = fs.missing ?? {};
        for (const u of wanted) {
          if (returned.has(u)) { delete missing[String(u)]; continue; }
          const tries = (missing[String(u)] ?? 0) + 1;
          if (tries >= MISSING_TRIES || Object.keys(missing).length >= MAX_MISSING) { delete missing[String(u)]; passedOver++; } else missing[String(u)] = tries;
        }
        if (Object.keys(missing).length) fs.missing = missing; else delete fs.missing;
        fs.lastUid = Math.max(fs.lastUid, chunk[chunk.length - 1]!);
        if (fs.failUid !== undefined && fs.failUid <= fs.lastUid) { delete fs.failUid; delete fs.failCount; delete fs.failTries; }
        await save();
      }
      firstPassDone();
    }
    if (newMail) await publish({ type: "folders.changed", mailboxId: a.mailboxId });
    return await completed({ lastError: passedOver ? `${passedOver} message(s) couldn't be copied: larger than 50 MB, or the server didn't send them.` : null });
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    if (e instanceof SourceAuthError) {
      await save({ status: "error", lastError: a.authKind === "oauth"
        ? "The sign-in for this account has expired or was revoked. Choose Sign in again to resume."
        : "The server rejected the password. Enter the current password (or a new app password) to resume." });
      return; // don't keep retrying a bad password
    }
    // Failed again: the next run waits longer each time (see backoffMinutes), and the reason is shown.
    const fails = a.failCount + 1, wait = backoffMinutes(a.intervalMinutes, fails - 1);
    // Retried a few times: for POP3 this save also carries the last unsaved batch of seen UIDLs (see syncPop3),
    // and a short database blip shouldn't make those messages be fetched again.
    for (let i = 0; ; i++) {
      const ok = await save({ failCount: fails, lastError: `Couldn't fetch mail: ${message}. Trying again in ${wait} minutes.` }).then(() => true, () => false);
      if (ok || i >= EXIT_SAVE_RETRIES) break;
      await new Promise((r) => setTimeout(r, EXIT_SAVE_DELAY_MS * (i + 1)));
    }
    return { requeueAt: new Date(Date.now() + wait * 60_000) };
  } finally {
    await source?.close().catch(() => undefined);
  }
};

/** The Date header of a message head, if it parses. */
function headerDate(head: Buffer): Date | null {
  const text = head.toString("latin1");
  const end = text.search(/\r?\n\r?\n/);
  const m = /^Date:[ \t]*(.+(?:\r?\n[ \t].+)*)/im.exec(end < 0 ? text : text.slice(0, end));
  const d = m ? new Date(m[1]!.replace(/\r?\n[ \t]+/g, " ").replace(/\s*\([^)]*\)\s*$/, "").trim()) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

/**
 * One POP3 run: fetch every message whose UIDL we haven't seen, oldest first. The state
 * keeps only UIDLs still on the server, so it doesn't grow forever.
 */
async function syncPop3(
  a: typeof X.$inferSelect, state: (typeof X.$inferSelect)["syncState"], started: number,
  save: () => Promise<unknown>, counted: (fresh: boolean) => void,
): Promise<"done" | "more" | "over_quota"> {
  const db = getDb();
  const pop = await Pop3Client.connect({ host: a.host, port: a.port, secure: a.secure, username: a.username, password: decryptSecret(a.passwordEnc) });
  try {
    // While the first pass is still running (it can take several runs) the state carries `initial` and the
    // "last 30 days" cutoff, so a continuation applies the same cutoff and stays silent; both go once it is done.
    type Pop3State = NonNullable<typeof state.pop3> & { initial?: boolean; since?: number | null; failUidl?: string; failCount?: number; failTries?: number };
    const prev = state.pop3 as Pop3State | undefined;
    const initial = !prev || prev.initial === true;
    const since = !prev ? (a.initialSync === "recent" ? Date.now() - RECENT_DAYS * 86400_000 : null) : initial ? prev.since ?? null : null;
    const list = await pop.uidl();
    const onServer = new Set(list.map((m) => m.uid));
    const seen = new Set((prev?.uidls ?? []).filter((u) => onServer.has(u)));
    // The message that failed on our side in earlier runs, and how many runs in a row (see giving up below).
    let fail = prev?.failUidl && onServer.has(prev.failUidl) ? { uidl: prev.failUidl, count: prev.failCount ?? 0, tries: prev.failTries ?? 0 } : null;
    const keep = (done = false) => {
      const next: Pop3State = { uidValidity: "pop3", lastUid: 0, uidls: [...seen], ...(initial && !done ? { initial: true, since } : {}),
        ...(fail && !seen.has(fail.uidl) ? { failUidl: fail.uidl, failCount: fail.count, ...(fail.tries ? { failTries: fail.tries } : {}) } : {}) };
      state.pop3 = next;
    };
    if (!prev && a.initialSync === "new") { list.forEach((m) => seen.add(m.uid)); keep(true); return "done"; }
    keep();
    const todo = list.filter((m) => !seen.has(m.uid));
    if (!todo.length) { keep(true); return "done"; }
    const sizes = await pop.list();
    const fresh = initial;
    const folderId = a.targetFolderId && (await db.query.folders.findFirst({ where: and(eq(schema.folders.id, a.targetFolderId), eq(schema.folders.mailboxId, a.mailboxId)) }))
      ? a.targetFolderId : (await folderByKind(db, a.mailboxId, "inbox")).id;
    // Progress is saved in batches (every CHUNK messages or SAVE_EVERY_MS), not after every message: the
    // state holds every UIDL still on the server, which for a large leave-on-server mailbox is megabytes of
    // JSON, and rewriting it per message bloats the table and WAL. The job saves on every exit (done, more,
    // over quota, error; the error save is retried a few times), so the last batch is lost only by a crash or a
    // database outage that outlasts those retries. Those few messages are then fetched again: mail without a
    // Message-ID, or that a filter moved out of the target folder, is copied a second time.
    let unsaved = 0, savedAt = Date.now();
    const progress = async () => {
      if (++unsaved < CHUNK && Date.now() - savedAt < SAVE_EVERY_MS) return;
      await save(); unsaved = 0; savedAt = Date.now();
    };
    for (const [i, m] of todo.entries()) {
      if (i > 0 && i % CHUNK === 0 && Date.now() - started > BUDGET_MS) return "more"; // the job saves
      if ((sizes.get(m.n) ?? 0) > MAX_MESSAGE_BYTES) { seen.add(m.uid); keep(); continue; }
      // Failed on our side several runs in a row: given up on, so it can't hold up the rest.
      if (fail?.uidl === m.uid && importGivenUp(fail)) {
        console.error(`[external.sync] ${a.id}: skipped POP3 message ${m.uid} after ${fail.count} failed attempts, and ${fail.tries} more while the scanner or database failed with it`);
        seen.add(m.uid); keep(); await progress(); continue;
      }
      if (since) {
        const head = await pop.headers(m.n);
        const date = head && headerDate(head);
        if (date && date.getTime() < since) { seen.add(m.uid); keep(); continue; }
      }
      const raw = await pop.retrieve(m.n, MAX_MESSAGE_BYTES).catch((e: unknown) => {
        if (!(e instanceof Pop3TooLargeError)) throw e;
        return null;
      });
      // Bigger than LIST said and over the limit: skipped like other oversized mail. The client closed the
      // connection (the rest of the reply can't be skipped), so this run stops and the next one carries on.
      if (!raw) { seen.add(m.uid); keep(); return "more"; }
      const r = await ingestRaw(raw, { mailFrom: "", rcptTo: [] }, {
        importToFolderId: folderId, importMailboxId: a.mailboxId, importRules: true,
        importMeta: { receivedAt: headerDate(raw) ?? undefined, isRead: false, direction: "inbound", silent: fresh },
      }).catch(async (e: unknown) => {
        // Our side failed: stop before marking this UIDL as seen, so the next run fetches it again (the job saves
        // the state, failure count included). Counted only while the rest of our side works (see the IMAP loop).
        if (isTransientIngestError(e)) {
          const kind = await importFailureKind(e);
          if (kind) fail = { uidl: m.uid, ...nextImportFailure(fail?.uidl === m.uid ? fail : null, kind) };
          keep();
          throw e;
        }
        console.error(`[external.sync] ${a.id}: skipped a message that couldn't be imported`, e);
        return [];
      });
      const status = r[0]?.status;
      if (status === "over_quota") return "over_quota";
      if (status === "delivered" || status === "spam") counted(fresh);
      // Not leaving a copy: deleted on the server once stored here (or found here already). The server removes it
      // when the session ends normally, so a run cut short leaves everything in place.
      if (!a.leaveOnServer && (status === "delivered" || status === "spam" || status === "duplicate")) await pop.dele(m.n);
      seen.add(m.uid); keep(); await progress();
    }
    keep(true);
    return "done";
  } finally {
    await pop.quit();
  }
}
