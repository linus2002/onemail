/**
 * Migration engine: copies one source account into one mailbox.
 *
 * - Resumable: per source folder we keep UIDVALIDITY and the last copied UID,
 *   so a retry, a restart or "Sync again" only fetches newer mail. If the
 *   server reports a new UIDVALIDITY the folder is re-read from the start and
 *   ingest's per-folder Message-ID dedupe prevents duplicates.
 * - Time-sliced: a job works for at most SLICE_MS, saves progress and queues
 *   a continuation, so stop requests take effect quickly and no job outlives
 *   the worker's stale-lock window.
 * - Single runner: a job must claim the account (queued → running) first;
 *   progress writes are conditional on status = 'running', so "Stop" wins.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { getDb, schema } from "../db";
import type { MigrationFolderState } from "../db/schema";
import { enqueue, type JobHandler } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { audit } from "../platform/audit";
import { decryptSecret } from "../security/crypto";
import { folderByKind } from "../org/provisioning";
import { importFailureKind, importGivenUp, importOutage, ingestRaw, isTransientIngestError, nextImportFailure } from "../mail/ingest";
import { SourceAuthError, sourceFactory, type MailSource, type SourceFolder } from "./source";
import { connectWithToken, consentToken, isOAuthProvider, orgApp, providerImap, PROVIDER_NAMES, serviceToken, OAuthGrantError } from "./oauth";

export const MIGRATION_QUEUE = "migration.account";
export const MAX_ATTEMPTS = 6;
/**
 * An outage on our side (database, disk or virus scanner) doesn't use up the job's attempts: the account is
 * queued again after OUTAGE_RETRY_MS, for up to OUTAGE_MAX_MS from the outage's first failure; after that the
 * usual retries (and finally "failed") apply.
 */
export const OUTAGE_RETRY_MS = 5 * 60_000;
export const OUTAGE_MAX_MS = 24 * 3600_000;
const CHUNK = 25;
const MAX_MESSAGE_BYTES = 50 * 1024 * 1024;
let SLICE_MS = 4 * 60_000;
/** Tests: shorten the time slice. */
export function setSliceMs(ms: number) { SLICE_MS = ms; }

/** includeDrafts: copy the Drafts folder into Drafts (off unless chosen). */
export type MigrationOptions = { skipSpamTrash: boolean; since: string | null; excludeFolders: string[]; includeDrafts?: boolean };
export const defaultOptions = (o: Record<string, unknown> = {}): MigrationOptions => ({
  skipSpamTrash: o.skipSpamTrash !== false,
  includeDrafts: o.includeDrafts === true,
  since: typeof o.since === "string" && o.since ? o.since : null,
  excludeFolders: Array.isArray(o.excludeFolders) ? o.excludeFolders.filter((x): x is string => typeof x === "string") : [],
});

type LocalKind = "inbox" | "sent" | "drafts" | "spam" | "trash" | "archive" | "custom";
/** Whose server it is: imap (any), or a provider whose folder names are known when the server doesn't mark them. */
export type SourceProvider = "imap" | "microsoft" | "google";
export type FolderPlan = { path: string; kind: LocalKind; segments: string[]; direction: "inbound" | "outbound" } | { path: string; skip: string };

const SPECIAL: Record<string, LocalKind | null> = {
  "\\Inbox": "inbox", "\\Sent": "sent", "\\Junk": "spam", "\\Trash": "trash", "\\Archive": "archive",
  // Views over other folders (Gmail "All Mail", "Starred", "Important") would only create duplicates.
  "\\All": null, "\\Flagged": null, "\\Important": null, "\\Drafts": null,
};
const SKIP_REASON: Record<string, string> = { "\\All": "Contains copies of mail in other folders", "\\Flagged": "Contains copies of mail in other folders", "\\Important": "Contains copies of mail in other folders", "\\Drafts": "Drafts are not migrated" };

/**
 * Gmail labels appear as folders under "[Gmail]" (or "[Google Mail]"); a server that doesn't mark special folders
 * (SPECIAL-USE) is recognised by these names.
 */
const GOOGLE_NAMES: Record<string, string> = {
  "all mail": "\\All", "sent mail": "\\Sent", "drafts": "\\Drafts", "spam": "\\Junk", "trash": "\\Trash", "bin": "\\Trash", "starred": "\\Flagged", "important": "\\Important",
};
/** Exchange Online / Microsoft 365 folder names (top level), and its folders that hold no mail. */
const MICROSOFT_NAMES: Record<string, string> = {
  "sent items": "\\Sent", "deleted items": "\\Trash", "junk email": "\\Junk", "junk e-mail": "\\Junk", "drafts": "\\Drafts", "archive": "\\Archive",
};
const MICROSOFT_NOT_MAIL = new Set(["calendar", "contacts", "tasks", "notes", "journal", "outbox", "sync issues", "conversation history", "rss feeds", "rss subscriptions", "social activity notifications", "yammer root", "files", "conversation action settings", "quick step settings"]);

function providerSpecial(f: SourceFolder, provider: SourceProvider): string | null | undefined {
  const parts = f.path.split(f.delimiter || "/");
  if (provider === "google" && parts.length === 2 && /^\[(gmail|google mail)\]$/i.test(parts[0]!)) return GOOGLE_NAMES[parts[1]!.toLowerCase()];
  if (provider === "microsoft" && parts.length === 1) {
    const name = parts[0]!.toLowerCase();
    if (MICROSOFT_NOT_MAIL.has(name)) return null;
    return MICROSOFT_NAMES[name];
  }
  return undefined;
}

/** Decide where each source folder goes (pure; unit-tested). Gmail labels become folders; Exchange folders map by name. */
export function planFolders(folders: SourceFolder[], opts: MigrationOptions, provider: SourceProvider = "imap"): FolderPlan[] {
  const excluded = new Set(opts.excludeFolders.map((f) => f.trim().toLowerCase()).filter(Boolean));
  return folders.map((f): FolderPlan => {
    const isInbox = f.path.toUpperCase() === "INBOX" || f.specialUse === "\\Inbox";
    const byName = f.specialUse ? undefined : providerSpecial(f, provider);
    if (byName === null) return { path: f.path, skip: "Not a mail folder" };
    const special = isInbox ? "\\Inbox" : f.specialUse ?? byName;
    if (!f.selectable) return { path: f.path, skip: "Container folder" };
    if (excluded.has(f.path.toLowerCase()) || excluded.has(f.name.toLowerCase())) return { path: f.path, skip: "Excluded" };
    if (special === "\\Drafts" && opts.includeDrafts) return { path: f.path, kind: "drafts", segments: [], direction: "outbound" };
    if (special && special in SPECIAL) {
      const kind = SPECIAL[special];
      if (!kind) return { path: f.path, skip: SKIP_REASON[special]! };
      if (opts.skipSpamTrash && (kind === "spam" || kind === "trash")) return { path: f.path, skip: "Spam and Trash are skipped" };
      return { path: f.path, kind, segments: [], direction: kind === "sent" ? "outbound" : "inbound" };
    }
    let segments = f.path.split(f.delimiter || "/").map((s) => s.replace(/[/\\]/g, "-").trim().slice(0, 100)).filter(Boolean);
    if (segments.length > 1 && segments[0]!.toUpperCase() === "INBOX") segments = segments.slice(1); // INBOX/Projects → Projects
    if (!segments.length) return { path: f.path, skip: "Unnamed folder" };
    return { path: f.path, kind: "custom", segments, direction: "inbound" };
  });
}

/** Find or create a chain of custom folders under `rootId` (null = top level). Shared with external account sync. */
export async function ensureFolderPath(mailboxId: string, rootId: string | null, segments: string[]): Promise<string> {
  const db = getDb();
  let parentId: string | null = rootId;
  let created = false;
  for (const name of segments) {
    const parentCond: SQL = parentId ? eq(schema.folders.parentId, parentId) : sql`${schema.folders.parentId} is null`;
    const existing: { id: string } | undefined = await db.query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), parentCond, sql`lower(${schema.folders.name}) = lower(${name})`) });
    if (existing) { parentId = existing.id; continue; }
    const inserted: { id: string }[] = await db.insert(schema.folders).values({ mailboxId, parentId, name, kind: "custom", position: 1000 }).onConflictDoNothing().returning({ id: schema.folders.id });
    const row = inserted[0] ?? await db.query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), parentCond, sql`lower(${schema.folders.name}) = lower(${name})`) });
    if (!row) throw new Error(`Could not create folder ${name}`);
    parentId = row.id;
    created = true;
  }
  if (created) await publish({ type: "folders.changed", mailboxId });
  if (!parentId) throw new Error("Empty folder path");
  return parentId;
}

async function localFolder(mailboxId: string, plan: Extract<FolderPlan, { kind: LocalKind }>): Promise<string> {
  if (plan.kind !== "custom") return (await folderByKind(getDb(), mailboxId, plan.kind)).id;
  return ensureFolderPath(mailboxId, null, plan.segments);
}

const A = schema.migrationAccounts;
/**
 * `failUid`/`failCount`: the message that failed on our side, and how many runs in a row (stored in folder_state);
 * `failTries`: how many more runs it failed while our side wasn't working either (see importFailureKind).
 */
type FolderState = MigrationFolderState & { failUid?: number; failCount?: number; failTries?: number };

async function claim(accountId: string) {
  // Also reclaim a run whose worker died (no heartbeat for 10 minutes).
  const rows = await getDb().update(A).set({ status: "running", updatedAt: new Date(), startedAt: sql`coalesce(${A.startedAt}, now())` })
    .where(and(eq(A.id, accountId), sql`(${A.status} = 'queued' or (${A.status} = 'running' and ${A.updatedAt} < now() - interval '10 minutes'))`)).returning();
  return rows[0];
}

/** Write progress only while still running; false means an admin stopped it. */
async function saveProgress(accountId: string, patch: Partial<typeof A.$inferInsert>): Promise<boolean> {
  const rows = await getDb().update(A).set({ ...patch, updatedAt: new Date() }).where(and(eq(A.id, accountId), eq(A.status, "running"))).returning({ id: A.id });
  return rows.length > 0;
}

async function finish(accountId: string, status: "done" | "failed" | "queued", lastError: string | null) {
  const db = getDb();
  const [row] = await db.update(A).set({ status, lastError, updatedAt: new Date(), finishedAt: status === "queued" ? null : new Date() })
    .where(and(eq(A.id, accountId), eq(A.status, "running"))).returning();
  if (row && status !== "queued") {
    const mig = await db.query.migrations.findFirst({ where: eq(schema.migrations.id, row.migrationId) });
    await audit({ orgId: mig?.orgId, action: status === "done" ? "migration.account_done" : "migration.account_failed", targetType: "migration_account", targetId: accountId,
      meta: { name: mig?.name, username: row.username, imported: row.messagesImported, skipped: row.messagesSkipped, error: lastError ?? undefined } });
  }
}

export const sourceProvider = (p: string): SourceProvider => (isOAuthProvider(p) ? p : "imap");

/**
 * Sign in to a migration's source for one account: the password (imap), or a provider token (consent: the
 * account's own, renewed before it runs out and kept encrypted; service: the organization's application access).
 * Called at the start of every slice of work, so long migrations always connect with a current token.
 */
export async function openMigrationSource(mig: typeof schema.migrations.$inferSelect, acct: Pick<typeof A.$inferSelect, "id" | "username" | "passwordEnc" | "oauthEnc">): Promise<MailSource> {
  if (!isOAuthProvider(mig.provider)) return sourceFactory()({ host: mig.host, port: mig.port, secure: mig.secure, username: acct.username, password: decryptSecret(acct.passwordEnc) });
  const provider = mig.provider;
  const app = await orgApp(mig.orgId, provider);
  if (!app) throw new OAuthGrantError(`The organization's ${PROVIDER_NAMES[provider]} sign-in app isn't set up. Set it up under Migration → Sign-in apps.`);
  let enc = acct.oauthEnc;
  const token = mig.authMode === "service"
    ? (force: boolean) => serviceToken(app, acct.username, force)
    : (force: boolean) => consentToken(app, enc, async (next) => { enc = next; await getDb().update(A).set({ oauthEnc: next }).where(eq(A.id, acct.id)); }, force)
      .catch((e: unknown) => { throw e instanceof OAuthGrantError && !enc ? new OAuthGrantError("This account hasn't signed in yet. Choose Sign in for it, then start it again.") : e; });
  return connectWithToken({ ...providerImap(provider), username: acct.username }, token);
}

export const migrationJob: JobHandler = async (payload, { attempt }) => {
  const accountId = String(payload.accountId ?? "");
  const acct = await claim(accountId);
  if (!acct) return; // stopped, finished, or another job holds it
  const db = getDb();
  const mig = await db.query.migrations.findFirst({ where: eq(schema.migrations.id, acct.migrationId) });
  if (!mig) return;
  const opts = defaultOptions(mig.options);
  const started = Date.now();
  let chunksThisSlice = 0; // a slice always copies at least one chunk, so slow servers still make progress
  let source: MailSource | null = null;
  const state: Record<string, FolderState> = { ...acct.folderState };
  let imported = acct.messagesImported, skipped = acct.messagesSkipped, bytes = acct.bytesImported;
  const totals = () => Object.values(state).reduce((s, f) => s + f.total, 0);

  try {
    source = await openMigrationSource(mig, acct);
    const plans = planFolders(await source.listFolders(), opts, sourceProvider(mig.provider));
    const since = opts.since ? new Date(`${opts.since}T00:00:00Z`) : undefined;

    for (const plan of plans) {
      if ("skip" in plan) continue;
      const prev = state[plan.path];
      const opened = await source.openFolder(plan.path, 0, since).then(async (all) => {
        const resume = prev && prev.uidValidity === all.uidValidity ? prev.lastUid : 0;
        return { uidValidity: all.uidValidity, uids: all.uids.filter((u) => u > resume), resume, count: all.uids.length };
      });
      const fs: FolderState = prev && prev.uidValidity === opened.uidValidity
        ? { ...prev, total: Math.max(prev.total, prev.imported + prev.skipped + opened.uids.length, opened.count) }
        : { uidValidity: opened.uidValidity, lastUid: 0, total: opened.count, imported: 0, skipped: 0 };
      fs.localFolderId = await localFolder(acct.mailboxId, plan);
      state[plan.path] = fs;
      if (!(await saveProgress(accountId, { folderState: state, messagesTotal: totals() }))) return;

      for (let i = 0; i < opened.uids.length; i += CHUNK) {
        if (chunksThisSlice > 0 && Date.now() - started > SLICE_MS) {
          await finish(accountId, "queued", null);
          await enqueue(MIGRATION_QUEUE, { accountId }, { maxAttempts: MAX_ATTEMPTS });
          return;
        }
        const chunk = opened.uids.slice(i, i + CHUNK);
        chunksThisSlice++;
        const sizes = await source.sizes(chunk);
        // Too big, or failed on our side several runs in a row: skipped, so it can't hold up the rest.
        const giveUp = (u: number) => fs.failUid === u && importGivenUp({ count: fs.failCount, tries: fs.failTries });
        for (const u of chunk) if (giveUp(u)) console.error(`[migration] ${accountId}: skipped message UID ${u} in ${plan.path} after ${fs.failCount ?? 0} failed attempts, and ${fs.failTries ?? 0} more while the scanner or database failed with it`);
        const left = new Set(chunk.filter((u) => (sizes.get(u) ?? 0) > MAX_MESSAGE_BYTES || giveUp(u)));
        const wanted = chunk.filter((u) => !left.has(u));
        // Moves lastUid up to `uid`, counting the skipped messages passed on the way. Progress is saved after
        // every message, so a retry resumes after the last one copied rather than copying the chunk again
        // (imports a filter moved, and mail without a Message-ID, aren't recognised as duplicates).
        const advance = (uid: number) => {
          for (const u of left) if (u <= uid) { fs.skipped++; skipped++; left.delete(u); }
          fs.lastUid = Math.max(fs.lastUid, uid);
          if (fs.failUid !== undefined && fs.failUid <= fs.lastUid) { delete fs.failUid; delete fs.failCount; delete fs.failTries; }
        };
        const progress = () => saveProgress(accountId, { folderState: state, messagesTotal: totals(), messagesImported: imported, messagesSkipped: skipped, bytesImported: bytes });
        for await (const msg of source.fetch(wanted)) {
          const r = await ingestRaw(msg.source, { mailFrom: "", rcptTo: [] }, {
            importToFolderId: fs.localFolderId, importMailboxId: acct.mailboxId,
            importMeta: { receivedAt: msg.internalDate, isRead: msg.flags.has("\\Seen"), flagged: msg.flags.has("\\Flagged"), answered: msg.flags.has("\\Answered"), direction: plan.direction, silent: true },
          }).catch(async (e: unknown) => {
            // Our side failed (scanner or database unreachable): stop before moving lastUid past this message, so
            // the retry starts with it again; failures are counted per message (see giveUp), but only while the
            // rest of our side works, so an outage never gets good mail skipped. Only a message that can't be
            // stored at all is skipped.
            if (isTransientIngestError(e)) {
              const kind = await importFailureKind(e);
              if (kind) {
                const f = nextImportFailure(fs.failUid === msg.uid ? { count: fs.failCount, tries: fs.failTries } : null, kind);
                Object.assign(fs, { failUid: msg.uid, failCount: f.count, failTries: f.tries });
              }
              throw e;
            }
            return [{ status: "rejected" as const, reason: (e as Error).message }];
          });
          const status = r[0]?.status;
          if (status === "over_quota") {
            await saveProgress(accountId, { folderState: state, messagesImported: imported, messagesSkipped: skipped, bytesImported: bytes });
            await finish(accountId, "failed", "The destination mailbox is full. Raise its storage quota, then choose Resume.");
            return;
          }
          if (status === "delivered") { fs.imported++; imported++; bytes += msg.source.length; } else { fs.skipped++; skipped++; }
          advance(msg.uid);
          if (!(await progress())) return;
        }
        advance(chunk[chunk.length - 1]!);
        if (!(await progress())) return;
      }
    }
    await saveProgress(accountId, { folderState: state, messagesTotal: totals(), messagesImported: imported, messagesSkipped: skipped, bytesImported: bytes });
    await finish(accountId, "done", null);
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    await saveProgress(accountId, { folderState: state, messagesImported: imported, messagesSkipped: skipped, bytesImported: bytes }).catch(() => undefined);
    // Our side is down: queued again later without spending one of the job's attempts (see OUTAGE_RETRY_MS).
    // If even that can't be recorded (database down), the usual retry below applies.
    const progressed = imported !== acct.messagesImported || skipped !== acct.messagesSkipped;
    const outageSince = typeof payload.outageSince === "number" && !progressed ? payload.outageSince : Date.now();
    if (!(e instanceof SourceAuthError) && Date.now() - outageSince < OUTAGE_MAX_MS && await importOutage(e)) {
      const requeued = await (async () => {
        await finish(accountId, "queued", `${message} (our side is unavailable; retrying in ${OUTAGE_RETRY_MS / 60_000} minutes)`);
        await enqueue(MIGRATION_QUEUE, { accountId, outageSince }, { runAt: new Date(Date.now() + OUTAGE_RETRY_MS), maxAttempts: MAX_ATTEMPTS });
        return true;
      })().catch(() => false);
      if (requeued) return;
    }
    if (e instanceof SourceAuthError || attempt >= MAX_ATTEMPTS) {
      await finish(accountId, "failed", message); // recorded on the account; the job itself is finished
      return;
    }
    await finish(accountId, "queued", `${message} (retrying)`); // the job engine retries with backoff
    throw e;
  } finally {
    await source?.close().catch(() => undefined);
  }
};
