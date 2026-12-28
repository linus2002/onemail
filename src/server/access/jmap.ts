/**
 * JMAP (RFC 8620 core, RFC 8621 mail): the JSON protocol modern mail apps use instead of IMAP + SMTP.
 *
 *   GET  /.well-known/jmap  →  /api/jmap/session       the session: accounts, capabilities, URLs
 *   POST /api/jmap                                     method calls (Mailbox, Thread, Email, SearchSnippet, Identity, EmailSubmission)
 *   GET  /api/jmap/download/{accountId}/{blobId}/{name}
 *   POST /api/jmap/upload/{accountId}
 *   GET  /api/jmap/eventsource                         push (StateChange events)
 *
 * Sign-in is HTTP Basic with the same rules as mail apps (an app password when two-factor is on; IMAP access
 * must be allowed), or a personal API token as a Bearer token. Each mailbox the person can open is an account.
 *
 * Mapping: a folder is a Mailbox (one per message: maxMailboxesPerEmail 1), a conversation is a Thread, tags
 * are keywords. Outbox and Snoozed aren't shown. Email/changes uses the IMAP mod-sequences and a log of
 * deleted messages (jmap_destroyed), kept 30 days. Email/set creates drafts; EmailSubmission/set sends one.
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, notInArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "../auth/authz";
import { authenticateClient, ClientAuthError, clientCredentialStamp, clientRequestAllowed } from "./auth";
import { tokenUser } from "../api/tokens";
import { appendMessage, keywordOf, storeFlags, tagNameOf, type Box } from "./imap-store";
import { applyAction, createFolder, deleteFolder, searchConditions, updateFolder } from "../mail/mailbox-service";
import { composeSchema, saveDraft, sendMessage } from "../mail/compose-service";
import { verifiedSendAs } from "../mail/send-as";
import { withDomainAliases } from "../mail/domain-alias";
import type { SearchTerm } from "../mail/search-query";

const M = schema.messages, F = schema.folders;
export const CORE = "urn:ietf:params:jmap:core", MAIL = "urn:ietf:params:jmap:mail", SUBMISSION = "urn:ietf:params:jmap:submission";
const HIDDEN = ["outbox", "snoozed"] as const;
const ROLE: Record<string, string> = { inbox: "inbox", sent: "sent", drafts: "drafts", trash: "trash", spam: "junk", archive: "archive" };
const NAME: Record<string, string> = { inbox: "Inbox", sent: "Sent", drafts: "Drafts", trash: "Trash", spam: "Spam", archive: "Archive", templates: "Templates" };
export const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_GET = 500, MAX_SET = 500, MAX_CALLS = 32;
const KEEP_DESTROYED_DAYS = 30;

// ================================================================ sign-in

export type JmapUser = { userId: string; email: string; readOnly: boolean };
const authCache = new Map<string, { user: JmapUser; until: number; stamp: string }>();

/**
 * Basic (email + app password or password) or Bearer (an API token). Throws AppError("unauthenticated").
 * Tokens are checked in full every time (one query; that also counts the token's rate limit). A Basic sign-in is
 * cached for a minute so the password isn't hashed on every request, but each request still compares the
 * account's credential stamp (access/auth.ts), so a revoked app password, a new password or a suspension takes
 * effect at once, and counts against the per-minute request budget.
 */
export async function jmapAuth(authorization: string | null, ip: string | null, method: string): Promise<JmapUser> {
  if (!authorization) throw new AppError("unauthenticated", "Sign in with your email address and an app password");
  if (/^Bearer\s+/i.test(authorization)) {
    const t = await tokenUser(authorization, ip, { pattern: "jmap", method });
    return { userId: t.userId, email: t.email, readOnly: t.apiToken.access === "read" };
  }
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(authorization);
  const decoded = m ? Buffer.from(m[1]!, "base64").toString("utf8") : "";
  const i = decoded.indexOf(":");
  if (i < 1) throw new AppError("unauthenticated", "Sign in with your email address and an app password");
  const password = decoded.slice(i + 1);
  const key = createHash("sha256").update(authorization).update("\0").update(ip ?? "").digest("hex");
  let user: JmapUser | undefined;
  const hit = authCache.get(key);
  if (hit && hit.until > Date.now() && (await clientCredentialStamp(hit.user.userId, password)) === hit.stamp) user = hit.user;
  else {
    authCache.delete(key);
    try {
      const u = await authenticateClient(decoded.slice(0, i), password, "jmap", ip);
      user = { userId: u.userId, email: u.email, readOnly: false };
    } catch (e) {
      if (e instanceof ClientAuthError) throw new AppError("unauthenticated", e.message);
      throw e;
    }
    const stamp = await clientCredentialStamp(user.userId, password);
    if (stamp) {
      authCache.set(key, { user, until: Date.now() + 60_000, stamp });
      if (authCache.size > 5000) authCache.delete(authCache.keys().next().value!);
    }
  }
  if (!clientRequestAllowed(`jmap:${user.userId}`)) throw new AppError("rate_limited", "Too many requests; slow down");
  return user;
}
export function clearJmapAuthCache() { authCache.clear(); }

// ================================================================ accounts and session

type Account = Awaited<ReturnType<typeof listAccessibleMailboxes>>[number];
const canWrite = (a: Account) => a.permission !== "read";
const canSend = (a: Account) => a.permission === "owner" || a.permission === "delegate";

const origin = () => (process.env.APP_ORIGIN || "http://localhost:3000").replace(/\/+$/, "");
const hash = (v: unknown) => createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 12);

export async function session(user: JmapUser) {
  const accounts = await listAccessibleMailboxes(user.userId);
  const own = accounts.find((a) => a.permission === "owner") ?? accounts[0];
  const base = origin();
  return {
    capabilities: {
      [CORE]: { maxSizeUpload: MAX_UPLOAD, maxConcurrentUpload: 4, maxSizeRequest: 1024 * 1024, maxConcurrentRequests: 4, maxCallsInRequest: MAX_CALLS, maxObjectsInGet: MAX_GET, maxObjectsInSet: MAX_SET, collationAlgorithms: ["i;ascii-casemap", "i;unicode-casemap"] },
      [MAIL]: {},
      [SUBMISSION]: {},
    },
    accounts: Object.fromEntries(accounts.map((a) => [a.id, {
      name: a.address, isPersonal: a.permission === "owner", isReadOnly: !canWrite(a) || user.readOnly,
      accountCapabilities: {
        [MAIL]: { maxMailboxesPerEmail: 1, maxMailboxDepth: 10, maxSizeMailboxName: 100, maxSizeAttachmentsPerEmail: MAX_UPLOAD, emailQuerySortOptions: ["receivedAt", "sentAt", "size", "subject", "from"], mayCreateTopLevelMailbox: canWrite(a) },
        ...(canSend(a) ? { [SUBMISSION]: { maxDelayedSend: 0, submissionExtensions: {} } } : {}),
      },
    }])),
    primaryAccounts: own ? { [MAIL]: own.id, [SUBMISSION]: own.id } : {},
    username: user.email,
    apiUrl: `${base}/api/jmap`,
    downloadUrl: `${base}/api/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
    uploadUrl: `${base}/api/jmap/upload/{accountId}`,
    eventSourceUrl: `${base}/api/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}`,
    state: hash(accounts.map((a) => [a.id, a.permission])),
  };
}

// ================================================================ errors

class MethodError extends Error {
  constructor(public type: string, public description?: string) { super(description ?? type); }
}
export class RequestError extends Error {
  constructor(public type: string, public status: number, detail: string) { super(detail); }
  get problem() { return { type: `urn:ietf:params:jmap:error:${this.type}`, status: this.status, detail: this.message }; }
}
const setError = (e: unknown) => {
  if (e instanceof MethodError) return { type: e.type, description: e.description };
  if (e instanceof AppError) {
    const type = e.code === "forbidden" ? "forbidden" : e.code === "not_found" ? "notFound" : e.code === "quota_exceeded" ? "overQuota" : e.code === "invalid_input" ? "invalidProperties" : "serverFail";
    return { type, description: e.message };
  }
  return { type: "serverFail", description: "Something went wrong" };
};

// ================================================================ state

/**
 * Highest change of the account's mail (messages and deletions) and the time of its newest message or deletion,
 * as one string "<day>-<modseq>.<ms>[.<xid>]". Both parts only move when the account's mail changes, so the state
 * stays the same while nothing does (ifInState, and push sending nothing then). The time tells changes after this
 * state that are new messages (made after it) from ones that changed (Email/changes); no message or deletion of
 * the account was made after it while it was current. The day the state was taken tells how old it is (the
 * deletion log is kept 30 days); it isn't part of the comparison of states (emailUnchangedSince).
 *
 * Mod-sequences come from one global sequence and are taken when a transaction writes, not when it commits:
 * a slow transaction can hold modseq 100 and commit after this state already says 105, so "changes after 105"
 * would never show it. The rows such a transaction writes are exactly the ones not yet visible to this
 * statement's snapshot, and its transaction id is at least the snapshot's xmin. So when other transactions are
 * in flight, the state also records that xmin, and Email/changes from it also reports every row (and deletion)
 * last written by a transaction at or after it (age(xmin) tells), whatever its modseq. That can report a few
 * ids again as updated, which JMAP allows; it never misses one.
 */
async function emailState(accountId: string) {
  // t: when the newest message came into view (see enteredView: future times, e.g. an imported message's date, don't count yet).
  const { rows } = await getDb().execute(sql`with msg as (select max(imap_modseq) as m, max(${enteredView(accountId)}) as t from messages where mailbox_id = ${accountId}),
      gone as (select max(modseq) as m, max(created_at) as t from jmap_destroyed where mailbox_id = ${accountId})
    select greatest(coalesce((select m from msg), 0), coalesce((select m from gone), 0))::bigint as m,
    coalesce((extract(epoch from greatest((select t from msg), (select t from gone))) * 1000)::bigint, 0) as t,
    case when exists (select 1 from pg_snapshot_xip(pg_current_snapshot())) then pg_snapshot_xmin(pg_current_snapshot())::text end as x`);
  const r = rows[0] as { m: string | number; t: string | number; x: string | null };
  // "<day>-": the day the state was taken (days since 1970, UTC), for the deletion log's age check only (see
  // changedSince); a day rather than the time, so the string of unchanged mail stays the same all day.
  const day = Math.floor(Date.now() / DAY_MS);
  return { modseq: Number(r.m), at: Number(r.t), state: `${day}-${r.x ? `${r.m}.${r.t}.${r.x}` : `${r.m}.${r.t}`}` };
}
const DAY_MS = 86_400_000;
/** A state given back by a client; older states have no "<day>-" part (their taken time is then the newest change's). */
const parseEmailState = (s: unknown) => {
  const m = typeof s === "string" ? /^(?:(\d+)-)?(\d+)\.(\d+)(?:\.(\d+))?$/.exec(s) : null;
  return m ? { modseq: Number(m[2]), at: Number(m[3]), xid: m[4] ?? null, taken: m[1] ? Number(m[1]) * DAY_MS : Number(m[3]) } : null;
};
/** Rows (of `table`) last written by a transaction with id >= xid (an xid8 as text): see emailState. */
const writtenSince = (table: typeof M | typeof schema.jmapDestroyed, xid: string) =>
  sql`age(${table}.xmin) <= (pg_snapshot_xmax(pg_current_snapshot())::text::bigint - ${xid}::bigint + 16)`;
/**
 * When a message came into view: made, delivered (also a snoozed message waking up), unsnoozed by hand, or sent
 * (out of the Outbox).
 * A draft's received time moves on every save, which isn't coming into view.
 */
const enteredView = (accountId: string) => sql`greatest(${M.createdAt}, case when ${M.returnedAt} <= now() then ${M.returnedAt} end,
  case when ${M.folderId} not in (select id from folders where mailbox_id = ${accountId} and kind = 'drafts') and ${M.receivedAt} <= now() then ${M.receivedAt} end,
  case when ${M.direction} = 'outbound' and ${M.sentAt} <= now() then ${M.sentAt} end)`;
/** How long before a state a late-committing transaction's new message may have been made (to call it created). */
const LATE_CREATE_MS = 15 * 60_000;

/**
 * Whether nothing in the account's mail changed since `since` (a state given back by a client): the same changes
 * and, when transactions were in flight then (its xid), none of them wrote the account's mail since. Only the xid
 * part may differ between two states of unchanged mail (it records other transactions, of any account).
 */
export async function emailUnchangedSince(accountId: string, since: unknown, now?: { modseq: number; at: number }): Promise<boolean> {
  const s = parseEmailState(since);
  if (!s) return false;
  const cur = now ?? await emailState(accountId);
  if (s.modseq !== cur.modseq || s.at !== cur.at) return false;
  if (!s.xid) return true;
  const D = schema.jmapDestroyed;
  const late = await getDb().select({ one: sql`1` }).from(M).where(and(eq(M.mailboxId, accountId), writtenSince(M, s.xid))).limit(1);
  if (late.length) return false;
  return !(await getDb().select({ one: sql`1` }).from(D).where(and(eq(D.mailboxId, accountId), writtenSince(D, s.xid))).limit(1)).length;
}

async function folderRows(accountId: string) {
  return getDb().select().from(F).where(and(eq(F.mailboxId, accountId), notInArray(F.kind, [...HIDDEN]))).orderBy(asc(F.position), asc(F.name));
}
const folderHash = (rows: Awaited<ReturnType<typeof folderRows>>) => hash(rows.map((f) => [f.id, f.name, f.parentId, f.position, f.subscribed]));
async function mailboxState(accountId: string) {
  return `${folderHash(await folderRows(accountId))}.${(await emailState(accountId)).modseq}`;
}

/** The current state of each type, for push. */
export async function states(accountId: string) {
  const e = await emailState(accountId);
  return { Email: e.state, Thread: e.state, Mailbox: `${folderHash(await folderRows(accountId))}.${e.modseq}` };
}

/** Whether push has anything to say: states `next` differ from `prev` beyond the xid part of unchanged mail (emailUnchangedSince). */
export async function statesChanged(accountId: string, prev: Record<string, string> | undefined, next: Record<string, string>): Promise<boolean> {
  if (!prev) return true;
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    if (prev[k] === next[k]) continue;
    if ((k === "Email" || k === "Thread") && prev[k] && next[k]) {
      const n = parseEmailState(next[k]);
      if (n && await emailUnchangedSince(accountId, prev[k], n)) continue;
    }
    return true;
  }
  return false;
}

// ================================================================ request

type Call = [string, Record<string, unknown>, string];
type Ctx = { user: JmapUser; using: Set<string>; createdIds: Map<string, string>; responses: Call[]; accounts: Account[] };

const requestSchema = z.object({
  using: z.array(z.string()),
  methodCalls: z.array(z.tuple([z.string(), z.record(z.string(), z.unknown()), z.string()])).max(MAX_CALLS),
  createdIds: z.record(z.string(), z.string()).optional(),
});

export async function handleRequest(user: JmapUser, raw: unknown) {
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) throw new RequestError("notRequest", 400, "The request isn't a valid JMAP request object");
  const req = parsed.data;
  const known = new Set([CORE, MAIL, SUBMISSION]);
  const unknownCap = req.using.find((u) => !known.has(u));
  if (unknownCap) throw new RequestError("unknownCapability", 400, `Unsupported capability: ${unknownCap}`);
  const ctx: Ctx = { user, using: new Set(req.using), createdIds: new Map(Object.entries(req.createdIds ?? {})), responses: [], accounts: await listAccessibleMailboxes(user.userId) };
  for (const [name, args, callId] of req.methodCalls) {
    try {
      const resolved = resolveReferences(ctx, args);
      for (const r of await call(ctx, name, resolved)) ctx.responses.push([r[0], r[1], callId]);
    } catch (e) {
      const err = e instanceof MethodError ? { type: e.type, ...(e.description ? { description: e.description } : {}) } : { type: "serverFail", description: e instanceof AppError ? e.message : "Something went wrong" };
      if (!(e instanceof MethodError) && !(e instanceof AppError)) console.error("jmap", name, e);
      ctx.responses.push(["error", err, callId]);
    }
  }
  return { methodResponses: ctx.responses, sessionState: hash(ctx.accounts.map((a) => [a.id, a.permission])), ...(req.createdIds ? { createdIds: Object.fromEntries(ctx.createdIds) } : {}) };
}

/** "#name" arguments: the value comes from an earlier response (RFC 8620 §3.7). */
function resolveReferences(ctx: Ctx, args: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (!k.startsWith("#")) { out[k] = v; continue; }
    if (k.slice(1) in args) throw new MethodError("invalidArguments", `Both ${k.slice(1)} and ${k} given`);
    const ref = z.object({ resultOf: z.string(), name: z.string(), path: z.string() }).safeParse(v);
    if (!ref.success) throw new MethodError("invalidResultReference");
    const prev = ctx.responses.find((r) => r[2] === ref.data.resultOf && r[0] === ref.data.name);
    if (!prev) throw new MethodError("invalidResultReference", `No ${ref.data.name} response for ${ref.data.resultOf}`);
    out[k.slice(1)] = pointer(prev[1], ref.data.path);
  }
  return out;
}

function pointer(value: unknown, path: string): unknown {
  const tokens = path === "" || path === "/" ? [] : path.replace(/^\//, "").split("/").map((t) => t.replace(/~1/g, "/").replace(/~0/g, "~"));
  const walk = (v: unknown, rest: string[]): unknown => {
    if (!rest.length) return v;
    const [t, ...more] = rest as [string, ...string[]];
    if (Array.isArray(v)) {
      if (t === "*") return v.flatMap((item) => { const r = walk(item, more); return Array.isArray(r) ? r : [r]; });
      const i = Number(t);
      if (!Number.isInteger(i) || i < 0 || i >= v.length) throw new MethodError("invalidResultReference", `Bad path ${path}`);
      return walk(v[i], more);
    }
    if (v && typeof v === "object" && t in v) return walk((v as Record<string, unknown>)[t], more);
    throw new MethodError("invalidResultReference", `Bad path ${path}`);
  };
  return walk(value, tokens);
}

const NEEDS: Record<string, string> = { Mailbox: MAIL, Thread: MAIL, Email: MAIL, SearchSnippet: MAIL, Identity: SUBMISSION, EmailSubmission: SUBMISSION, Core: CORE };

async function call(ctx: Ctx, name: string, args: Record<string, unknown>): Promise<[string, Record<string, unknown>][]> {
  const type = name.split("/")[0]!;
  if (!NEEDS[type] || (NEEDS[type] !== CORE && !ctx.using.has(NEEDS[type]))) throw new MethodError("unknownMethod");
  if (name === "Core/echo") return [[name, args]];
  const acc = account(ctx, args.accountId);
  // Anything but a read (set, import, copy, a submission…) changes data: refused for read-only tokens and accounts.
  const write = !/\/(get|changes|query|queryChanges)$/.test(name);
  if (write && (ctx.user.readOnly || !canWrite(acc))) throw new MethodError("forbidden", "This account is read-only");
  if (type === "EmailSubmission" && name.endsWith("/set") && !canSend(acc)) throw new MethodError("forbidden", "You can't send from this account");
  switch (name) {
    case "Mailbox/get": return [[name, await mailboxGet(acc, args)]];
    case "Mailbox/changes": return [[name, await mailboxChanges(acc, args)]];
    case "Mailbox/query": return [[name, await mailboxQuery(acc, args)]];
    case "Mailbox/queryChanges": throw new MethodError("cannotCalculateChanges");
    case "Mailbox/set": return [[name, await mailboxSet(ctx, acc, args)]];
    case "Thread/get": return [[name, await threadGet(acc, args)]];
    case "Thread/changes": return [[name, await threadChanges(acc, args)]];
    case "Email/get": return [[name, await emailGet(acc, args)]];
    case "Email/changes": return [[name, await emailChanges(acc, args)]];
    case "Email/query": return [[name, await emailQuery(acc, args)]];
    case "Email/queryChanges": throw new MethodError("cannotCalculateChanges");
    case "Email/set": return [[name, await emailSet(ctx, acc, args)]];
    case "Email/import": return [[name, await emailImport(ctx, acc, args)]];
    case "SearchSnippet/get": return [[name, { accountId: acc.id, list: ids(args.emailIds).map((emailId) => ({ emailId, subject: null, preview: null })), notFound: [] }]];
    case "Identity/get": return [[name, await identityGet(acc, args)]];
    case "Identity/changes": return [[name, await identityChanges(acc, args)]];
    case "Identity/set": return [[name, { accountId: acc.id, oldState: await identityState(acc), newState: await identityState(acc), notCreated: forbidAll(args.create), notUpdated: forbidAll(args.update), notDestroyed: forbidAll(args.destroy) }]];
    case "EmailSubmission/get": return [[name, { accountId: acc.id, state: "0", list: [], notFound: ids(args.ids ?? []) }]];
    case "EmailSubmission/changes": return [[name, { accountId: acc.id, oldSinceState: args.sinceState, newState: "0", hasMoreChanges: false, created: [], updated: [], destroyed: [] }]];
    case "EmailSubmission/query": return [[name, { accountId: acc.id, queryState: "0", canCalculateChanges: false, position: 0, ids: [], total: 0 }]];
    case "EmailSubmission/set": return submissionSet(ctx, acc, args);
    default: throw new MethodError("unknownMethod");
  }
}

function account(ctx: Ctx, id: unknown): Account {
  const a = ctx.accounts.find((x) => x.id === id);
  if (!a) throw new MethodError("accountNotFound");
  return a;
}
const ids = (v: unknown): string[] => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new MethodError("invalidArguments", "ids must be a list of ids");
  if (v.length > MAX_GET) throw new MethodError("requestTooLarge");
  return v as string[];
};
const forbidAll = (v: unknown) => {
  const keys = Array.isArray(v) ? v as string[] : v && typeof v === "object" ? Object.keys(v) : [];
  return keys.length ? Object.fromEntries(keys.map((k) => [k, { type: "forbidden", description: "Identities are managed in Bishnoi's settings" }])) : null;
};
function resolveId(ctx: Ctx, id: string) {
  if (!id.startsWith("#")) return id;
  const real = ctx.createdIds.get(id.slice(1));
  if (!real) throw new MethodError("invalidArguments", `Unknown creation id ${id}`);
  return real;
}
const utc = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
const pick = <T extends Record<string, unknown>>(obj: T, props: unknown, always = ["id"]) =>
  Array.isArray(props) ? Object.fromEntries(Object.entries(obj).filter(([k]) => always.includes(k) || (props as string[]).includes(k))) : obj;

// ================================================================ Mailbox

async function mailboxObjects(acc: Account) {
  const rows = await folderRows(acc.id);
  const { rows: counts } = await getDb().execute(sql`select folder_id, count(*)::int as total, count(*) filter (where not is_read)::int as unread,
      count(distinct coalesce(conversation_id, id))::int as threads, count(distinct coalesce(conversation_id, id)) filter (where not is_read)::int as unread_threads
    from messages where mailbox_id = ${acc.id} group by folder_id`);
  const byFolder = new Map((counts as { folder_id: string; total: number; unread: number; threads: number; unread_threads: number }[]).map((c) => [c.folder_id, c]));
  const visible = new Set(rows.map((r) => r.id));
  const w = canWrite(acc);
  return rows.map((f) => {
    const c = byFolder.get(f.id);
    const custom = f.kind === "custom";
    return {
      id: f.id, name: custom ? f.name : NAME[f.kind] ?? f.name, parentId: f.parentId && visible.has(f.parentId) ? f.parentId : null,
      role: ROLE[f.kind] ?? null, sortOrder: f.kind === "inbox" ? 0 : f.position + 1,
      totalEmails: c?.total ?? 0, unreadEmails: c?.unread ?? 0, totalThreads: c?.threads ?? 0, unreadThreads: c?.unread_threads ?? 0,
      myRights: { mayReadItems: true, mayAddItems: w, mayRemoveItems: w, maySetSeen: w, maySetKeywords: w, mayCreateChild: w, mayRename: w && custom, mayDelete: w && custom, maySubmit: canSend(acc) },
      isSubscribed: f.subscribed,
    };
  });
}

async function mailboxGet(acc: Account, args: Record<string, unknown>) {
  const all = await mailboxObjects(acc);
  const want = args.ids == null ? null : ids(args.ids);
  const list = want ? all.filter((m) => want.includes(m.id)) : all;
  return { accountId: acc.id, state: await mailboxState(acc.id), list: list.map((m) => pick(m, args.properties)), notFound: want ? want.filter((id) => !all.some((m) => m.id === id)) : [] };
}

async function mailboxChanges(acc: Account, args: Record<string, unknown>) {
  const now = await mailboxState(acc.id);
  const since = String(args.sinceState ?? "");
  if (since === now) return { accountId: acc.id, oldState: since, newState: now, hasMoreChanges: false, created: [], updated: [], destroyed: [], updatedProperties: null };
  const [h] = since.split(".");
  // Only the counts changed: every mailbox's counts may have; the folders themselves didn't.
  if (h && h === now.split(".")[0]) {
    return { accountId: acc.id, oldState: since, newState: now, hasMoreChanges: false, created: [], updated: (await folderRows(acc.id)).map((f) => f.id), destroyed: [], updatedProperties: ["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"] };
  }
  throw new MethodError("cannotCalculateChanges");
}

async function mailboxQuery(acc: Account, args: Record<string, unknown>) {
  let list = await mailboxObjects(acc);
  const f = (args.filter ?? {}) as { parentId?: string | null; role?: string | null; name?: string; hasAnyRole?: boolean; isSubscribed?: boolean };
  if ("parentId" in f) list = list.filter((m) => m.parentId === f.parentId);
  if ("role" in f) list = list.filter((m) => m.role === f.role);
  if (typeof f.hasAnyRole === "boolean") list = list.filter((m) => Boolean(m.role) === f.hasAnyRole);
  if (typeof f.isSubscribed === "boolean") list = list.filter((m) => m.isSubscribed === f.isSubscribed);
  if (typeof f.name === "string") list = list.filter((m) => m.name.toLowerCase().includes(f.name!.toLowerCase()));
  const sort = Array.isArray(args.sort) ? args.sort as { property: string; isAscending?: boolean }[] : [{ property: "sortOrder" }];
  for (const s of [...sort].reverse()) {
    const dir = s.isAscending === false ? -1 : 1;
    if (s.property === "name") list.sort((a, b) => dir * a.name.localeCompare(b.name));
    else if (s.property === "sortOrder") list.sort((a, b) => dir * (a.sortOrder - b.sortOrder));
    else throw new MethodError("unsupportedSort");
  }
  const position = Math.max(0, Number(args.position ?? 0) || 0);
  const limit = args.limit == null ? list.length : Math.max(0, Number(args.limit) || 0);
  return { accountId: acc.id, queryState: await mailboxState(acc.id), canCalculateChanges: false, position, ids: list.slice(position, position + limit).map((m) => m.id), ...(args.calculateTotal ? { total: list.length } : {}) };
}

async function mailboxSet(ctx: Ctx, acc: Account, args: Record<string, unknown>) {
  const oldState = await mailboxState(acc.id);
  if (args.ifInState != null && args.ifInState !== oldState) throw new MethodError("stateMismatch");
  const created: Record<string, unknown> = {}, notCreated: Record<string, unknown> = {}, updated: Record<string, unknown> = {}, notUpdated: Record<string, unknown> = {};
  const destroyed: string[] = [], notDestroyed: Record<string, unknown> = {};
  const folders = () => folderRows(acc.id);
  for (const [cid, raw] of Object.entries((args.create ?? {}) as Record<string, { name?: string; parentId?: string | null; isSubscribed?: boolean }>)) {
    try {
      if (!raw?.name?.trim()) throw new MethodError("invalidProperties", "A mailbox needs a name");
      const parentId = raw.parentId ? resolveId(ctx, raw.parentId) : null;
      const r = await createFolder(acc.id, raw.name.trim().slice(0, 100), parentId);
      const id = r.id;
      ctx.createdIds.set(cid, id);
      created[cid] = { id, totalEmails: 0, unreadEmails: 0, totalThreads: 0, unreadThreads: 0, sortOrder: 0, role: null, isSubscribed: true };
    } catch (e) { notCreated[cid] = setError(e); }
  }
  for (const [rawId, patch] of Object.entries((args.update ?? {}) as Record<string, Record<string, unknown>>)) {
    const id = resolveId(ctx, rawId);
    try {
      const f = (await folders()).find((x) => x.id === id);
      if (!f) throw new MethodError("notFound");
      const p: { name?: string; parentId?: string | null } = {};
      if (typeof patch.name === "string" && patch.name !== (f.kind === "custom" ? f.name : NAME[f.kind])) {
        if (f.kind !== "custom") throw new MethodError("forbidden", "Built-in mailboxes can't be renamed");
        p.name = patch.name.trim().slice(0, 100);
      }
      if ("parentId" in patch && (patch.parentId ?? null) !== f.parentId) p.parentId = patch.parentId ? resolveId(ctx, String(patch.parentId)) : null;
      if (Object.keys(p).length) await updateFolder(acc.id, id, p);
      if (typeof patch.isSubscribed === "boolean") await getDb().update(F).set({ subscribed: patch.isSubscribed }).where(eq(F.id, id));
      if ("role" in patch || "sortOrder" in patch) { /* fixed by the folder's kind / position: accepted, unchanged */ }
      updated[id] = null;
    } catch (e) { notUpdated[id] = setError(e); }
  }
  for (const rawId of (Array.isArray(args.destroy) ? args.destroy : []) as string[]) {
    const id = resolveId(ctx, rawId);
    try {
      const f = (await folders()).find((x) => x.id === id);
      if (!f) throw new MethodError("notFound");
      if (f.kind !== "custom") throw new MethodError("forbidden", "Built-in mailboxes can't be deleted");
      if ((await folders()).some((x) => x.parentId === id)) throw new MethodError("mailboxHasChild");
      // Its messages go to Trash (as when a folder is deleted on the web).
      await deleteFolder(acc.id, id);
      destroyed.push(id);
    } catch (e) { notDestroyed[id] = setError(e); }
  }
  return { accountId: acc.id, oldState, newState: await mailboxState(acc.id), created, updated, destroyed, notCreated, notUpdated, notDestroyed };
}

// ================================================================ Email

const visibleFolders = (accountId: string) => sql`${M.folderId} in (select id from folders where mailbox_id = ${accountId} and kind not in ('outbox', 'snoozed'))`;

type EmailRow = typeof M.$inferSelect & { folderKind: string };
async function emailRows(accountId: string, list: string[]): Promise<EmailRow[]> {
  if (!list.length) return [];
  const valid = list.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (!valid.length) return [];
  const rows = await getDb().select({ m: M, folderKind: F.kind }).from(M).innerJoin(F, eq(F.id, M.folderId))
    .where(and(eq(M.mailboxId, accountId), inArray(M.id, valid), notInArray(F.kind, [...HIDDEN])));
  return rows.map((r) => ({ ...r.m, folderKind: r.folderKind }));
}

async function tagsOf(messageIds: string[]) {
  if (!messageIds.length) return new Map<string, string[]>();
  const rows = await getDb().select({ messageId: schema.messageTags.messageId, name: schema.tags.name }).from(schema.messageTags)
    .innerJoin(schema.tags, eq(schema.tags.id, schema.messageTags.tagId)).where(inArray(schema.messageTags.messageId, messageIds));
  const out = new Map<string, string[]>();
  for (const r of rows) out.set(r.messageId, [...(out.get(r.messageId) ?? []), r.name]);
  return out;
}

function keywordsOf(m: EmailRow, tags: string[]) {
  const k: Record<string, true> = {};
  if (m.isRead) k.$seen = true;
  if (m.flag !== "none") k.$flagged = true;
  if (m.isAnswered) k.$answered = true;
  if (m.isForwarded) k.$forwarded = true;
  if (m.folderKind === "drafts") k.$draft = true;
  for (const t of tags) k[keywordOf(t).toLowerCase()] = true;
  return k;
}

const addr = (list: { address: string; name?: string | null }[] | null | undefined) => (list?.length ? list.map((a) => ({ name: a.name || null, email: a.address })) : null);
const msgIds = (v: string | null | undefined) => (v ? [...v.matchAll(/<([^<>\s]+)>/g)].map((x) => x[1]!).concat(/[<>]/.test(v) ? [] : [v.trim()]).filter(Boolean) : null);

const DEFAULT_EMAIL_PROPS = ["id", "blobId", "threadId", "mailboxIds", "keywords", "size", "receivedAt", "messageId", "inReplyTo", "references", "sender", "from", "to", "cc", "bcc", "replyTo", "subject", "sentAt", "hasAttachment", "preview", "bodyValues", "textBody", "htmlBody", "attachments"];

async function emailGet(acc: Account, args: Record<string, unknown>) {
  const want = ids(args.ids ?? []);
  if (args.ids == null) throw new MethodError("requestTooLarge", "Ask for specific ids (use Email/query to find them)");
  const rows = await emailRows(acc.id, want);
  const tags = await tagsOf(rows.map((r) => r.id));
  const atts = rows.length ? await getDb().select().from(schema.attachments).where(inArray(schema.attachments.messageId, rows.map((r) => r.id))) : [];
  const props = Array.isArray(args.properties) ? args.properties as string[] : DEFAULT_EMAIL_PROPS;
  const maxBytes = Number(args.maxBodyValueBytes ?? 0) || 0;
  const fetchAll = Boolean(args.fetchAllBodyValues), fetchText = fetchAll || Boolean(args.fetchTextBodyValues), fetchHtml = fetchAll || Boolean(args.fetchHTMLBodyValues);
  const list = rows.map((m) => {
    const textPart = m.textBody != null ? { partId: "t", blobId: `t${m.id}${blobVersion(m)}`, size: Buffer.byteLength(m.textBody), name: null, type: "text/plain", charset: "utf-8", disposition: null, cid: null, language: null, location: null } : null;
    const htmlPart = m.htmlBody != null ? { partId: "h", blobId: `h${m.id}${blobVersion(m)}`, size: Buffer.byteLength(m.htmlBody), name: null, type: "text/html", charset: "utf-8", disposition: null, cid: null, language: null, location: null } : null;
    const attachments = atts.filter((a) => a.messageId === m.id).map((a) => ({ partId: `a${a.id}`, blobId: `a${a.id}`, size: a.sizeBytes, name: a.filename, type: a.contentType, charset: null, disposition: a.isInline ? "inline" : "attachment", cid: a.contentId, language: null, location: null }));
    const textBody = textPart ? [textPart] : htmlPart ? [htmlPart] : [];
    const htmlBody = htmlPart ? [htmlPart] : textPart ? [textPart] : [];
    const value = (s: string) => {
      const cut = maxBytes > 0 && Buffer.byteLength(s) > maxBytes;
      return { value: cut ? Buffer.from(s).subarray(0, maxBytes).toString("utf8").replace(/�$/, "") : s, isEncodingProblem: false, isTruncated: cut };
    };
    const bodyValues: Record<string, unknown> = {};
    if (fetchText) for (const p of textBody) bodyValues[p.partId] = value(p.partId === "t" ? m.textBody! : m.htmlBody!);
    if (fetchHtml) for (const p of htmlBody) bodyValues[p.partId] = value(p.partId === "h" ? m.htmlBody! : m.textBody!);
    const alt = [textPart, htmlPart].filter(Boolean);
    const bodyStructure = {
      partId: null, blobId: null, size: m.sizeBytes, name: null, type: attachments.length ? "multipart/mixed" : "multipart/alternative", charset: null, disposition: null, cid: null, language: null, location: null,
      subParts: attachments.length ? [{ partId: null, blobId: null, size: 0, name: null, type: "multipart/alternative", charset: null, disposition: null, cid: null, language: null, location: null, subParts: alt }, ...attachments] : alt,
    };
    const full: Record<string, unknown> = {
      id: m.id, blobId: `m${m.id}${blobVersion(m)}`, threadId: m.conversationId ?? m.id, mailboxIds: { [m.folderId]: true }, keywords: keywordsOf(m, tags.get(m.id) ?? []),
      size: m.sizeBytes, receivedAt: utc(m.receivedAt), messageId: msgIds(m.messageIdHeader), inReplyTo: msgIds(m.inReplyTo), references: m.references.length ? m.references.map((r) => r.replace(/[<>]/g, "")) : null,
      sender: null, from: m.fromAddress ? [{ name: m.fromName || null, email: m.fromAddress }] : null, to: addr(m.toList), cc: addr(m.ccList), bcc: addr(m.bccList), replyTo: addr(m.replyTo),
      subject: m.subject, sentAt: m.sentAt ? m.sentAt.toISOString().replace(/\.\d{3}Z$/, "Z") : null, hasAttachment: m.hasAttachments, preview: m.snippet.slice(0, 256),
      bodyValues, textBody, htmlBody, attachments, bodyStructure,
    };
    const out: Record<string, unknown> = { id: m.id };
    for (const p of props) out[p] = p in full ? full[p] : p.startsWith("header:") ? null : undefined;
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
  });
  return { accountId: acc.id, state: (await emailState(acc.id)).state, list, notFound: want.filter((id) => !rows.some((r) => r.id === id)) };
}

/** A JMAP filter as SQL over messages (FilterOperator AND / OR / NOT, and the conditions below). */
async function filterSql(acc: Account, f: unknown, depth = 0): Promise<SQL | undefined> {
  if (!f || typeof f !== "object") return undefined;
  if (depth > 10) throw new MethodError("unsupportedFilter", "The filter is nested too deeply");
  const o = f as Record<string, unknown>;
  if ("operator" in o) {
    const parts = (await Promise.all(((o.conditions ?? []) as unknown[]).map((c) => filterSql(acc, c, depth + 1)))).map((p) => p ?? sql`true`);
    if (o.operator === "AND") return parts.length ? and(...parts) : sql`true`;
    if (o.operator === "OR") return parts.length ? or(...parts) : sql`false`;
    if (o.operator === "NOT") return parts.length ? sql`not (${or(...parts)})` : sql`true`;
    throw new MethodError("unsupportedFilter", `Unknown operator ${String(o.operator)}`);
  }
  const c: SQL[] = [];
  const terms: SearchTerm[] = [];
  for (const [k, v] of Object.entries(o)) {
    switch (k) {
      // Ids are UUIDs: anything else matches nothing (it would otherwise fail in the database).
      case "inMailbox": c.push(typeof v === "string" && UUID_RE.test(v) ? eq(M.folderId, v) : sql`false`); break;
      case "inMailboxOtherThan": {
        if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new MethodError("invalidArguments", "inMailboxOtherThan must be a list of ids");
        const ids = (v as string[]).filter((x) => UUID_RE.test(x));
        if (ids.length) c.push(notInArray(M.folderId, ids));
        break;
      }
      case "before": c.push(sql`${M.receivedAt} < ${filterDate(k, v)}`); break;
      case "after": c.push(sql`${M.receivedAt} >= ${filterDate(k, v)}`); break;
      case "minSize": c.push(sql`${M.sizeBytes} >= ${filterSize(k, v)}`); break;
      case "maxSize": c.push(sql`${M.sizeBytes} < ${filterSize(k, v)}`); break;
      case "hasAttachment": c.push(eq(M.hasAttachments, Boolean(v))); break;
      case "hasKeyword": c.push(keywordSql(acc, String(v))); break;
      case "notKeyword": c.push(sql`not (${keywordSql(acc, String(v))})`); break;
      case "text": case "body": terms.push({ kind: "text", value: String(v), negate: false }); break;
      case "from": case "to": case "cc": case "bcc": case "subject": terms.push({ kind: "field", field: k, value: String(v), negate: false }); break;
      case "header": break; // not indexed; ignored
      default: throw new MethodError("unsupportedFilter", `Unsupported filter: ${k}`);
    }
  }
  if (terms.length) c.push(...await searchConditions(acc.id, terms));
  return c.length ? and(...c) : undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A filter's UTCDate, or invalidArguments (an invalid date would otherwise reach the database and fail there). */
function filterDate(name: string, v: unknown): Date {
  const d = typeof v === "string" ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) throw new MethodError("invalidArguments", `${name} must be a date`);
  return d;
}
function filterSize(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new MethodError("invalidArguments", `${name} must be a non-negative integer`);
  return v;
}

function keywordSql(acc: Account, keyword: string): SQL {
  switch (keyword.toLowerCase()) {
    case "$seen": return eq(M.isRead, true);
    case "$flagged": return sql`${M.flag} <> 'none'`;
    case "$answered": return eq(M.isAnswered, true);
    case "$forwarded": return eq(M.isForwarded, true);
    case "$draft": return sql`${M.folderId} in (select id from folders where mailbox_id = ${acc.id} and kind = 'drafts')`;
    default: return sql`exists (select 1 from message_tags mt join tags t on t.id = mt.tag_id where mt.message_id = ${M.id} and lower(t.name) = lower(${tagNameOf(keyword)}))`;
  }
}

async function emailQuery(acc: Account, args: Record<string, unknown>) {
  const where = and(eq(M.mailboxId, acc.id), visibleFolders(acc.id), await filterSql(acc, args.filter));
  const sort = Array.isArray(args.sort) && args.sort.length ? args.sort as { property: string; isAscending?: boolean }[] : [{ property: "receivedAt", isAscending: false }];
  const order = sort.map((s) => {
    const col = { receivedAt: M.receivedAt, sentAt: M.sentAt, size: M.sizeBytes, subject: sql`lower(${M.subject})`, from: sql`lower(coalesce(${M.fromName}, ${M.fromAddress}))` }[s.property];
    if (!col) throw new MethodError("unsupportedSort", `Can't sort by ${s.property}`);
    return s.isAscending ? asc(col) : desc(col);
  });
  // The results, numbered in order (pos from 1), all in the database: with collapseThreads, each thread's first message only.
  const by = sql.join([...order, desc(M.id)], sql`, `);
  const ranked = args.collapseThreads
    ? sql`select id, row_number() over (order by p) as pos from (
        select ${M.id} as id, row_number() over (order by ${by}) as p, row_number() over (partition by coalesce(${M.conversationId}, ${M.id}) order by ${by}) as tp
        from ${M} where ${where}) r where tp = 1`
    : sql`select ${M.id} as id, row_number() over (order by ${by}) as pos from ${M} where ${where}`;
  const count = async () => Number(((await getDb().execute(sql`select count(*)::int as n from (${ranked}) q`)).rows[0] as { n: number }).n);
  let position = Number(args.position ?? 0) || 0;
  let total: number | null = null;
  if (typeof args.anchor === "string") {
    const hit = /^[0-9a-f-]{36}$/i.test(args.anchor) ? (await getDb().execute(sql`select pos from (${ranked}) q where id = ${args.anchor}`)).rows[0] as { pos: string | number } | undefined : undefined;
    if (!hit) throw new MethodError("anchorNotFound");
    position = Math.max(0, Number(hit.pos) - 1 + (Number(args.anchorOffset ?? 0) || 0));
  } else if (position < 0) position = Math.max(0, (total = await count()) + position);
  const limit = Math.min(args.limit == null ? 256 : Math.max(0, Number(args.limit) || 0), 1000);
  const page = limit ? (await getDb().execute(sql`select id from (${ranked}) q where pos > ${position} order by pos limit ${limit}`)).rows as { id: string }[] : [];
  if (args.calculateTotal && total === null) total = await count();
  return {
    accountId: acc.id, queryState: (await emailState(acc.id)).state, canCalculateChanges: false, position, ids: page.map((r) => r.id),
    ...(args.calculateTotal ? { total } : {}), ...(args.limit != null && Number(args.limit) > 1000 ? { limit: 1000 } : {}),
  };
}

async function changedSince(acc: Account, sinceState: unknown) {
  const since = parseEmailState(sinceState);
  if (!since) throw new MethodError("invalidArguments", "Not a state from this server");
  const now = await emailState(acc.id);
  if (await emailUnchangedSince(acc.id, sinceState, now)) return { since, now, created: [], updated: [], destroyed: [] };
  const D = schema.jmapDestroyed;
  // The deletion log is kept 30 days (and each mailbox's newest entry for good). Entries after a state can only
  // have been pruned when it was taken longer ago than that (less a margin for transactions in flight then) and
  // the mailbox has had deletions since.
  if (Date.now() - (since.taken - LATE_CREATE_MS) > KEEP_DESTROYED_DAYS * DAY_MS
    && (await getDb().select({ one: sql`1` }).from(D).where(and(eq(D.mailboxId, acc.id), gt(D.modseq, since.modseq))).limit(1)).length) throw new MethodError("cannotCalculateChanges");
  const entered = sql<Date>`${enteredView(acc.id)}`;
  const changed = await getDb().select({ id: M.id, createdAt: entered, modseq: M.imapModseq, hidden: sql<boolean>`not (${visibleFolders(acc.id)})`, thread: sql<string>`coalesce(${M.conversationId}, ${M.id})` })
    .from(M).where(and(eq(M.mailboxId, acc.id), since.xid ? or(gt(M.imapModseq, since.modseq), writtenSince(M, since.xid)) : gt(M.imapModseq, since.modseq))).limit(10_001);
  const gone = await getDb().select({ id: D.messageId, modseq: D.modseq, thread: sql<string>`coalesce(${D.conversationId}, ${D.messageId})` })
    .from(D).where(and(eq(D.mailboxId, acc.id), since.xid ? or(gt(D.modseq, since.modseq), writtenSince(D, since.xid)) : gt(D.modseq, since.modseq))).limit(10_001);
  if (changed.length > 10_000 || gone.length > 10_000) throw new MethodError("cannotCalculateChanges");
  // New to the client: made or back in view (out of Snoozed or the Outbox, reported destroyed when it left) after
  // the state. A late commit (modseq at or below the state's, or any change while transactions were in flight then)
  // was invisible then: if the message was made shortly before, it may be new too. Reported as created (a client
  // that has it already just updates it; one that ignored an unknown id in "updated" would miss it).
  const isNew = (r: { createdAt: Date; modseq: number }) => new Date(r.createdAt).getTime() > (r.modseq > since.modseq ? since.at : since.at - LATE_CREATE_MS);
  return {
    since, now,
    created: changed.filter((r) => !r.hidden && isNew(r)),
    updated: changed.filter((r) => !r.hidden && !isNew(r)),
    // Moved to Outbox (being sent) or snoozed: out of view, as if deleted.
    destroyed: [...changed.filter((r) => r.hidden && !isNew(r)), ...gone.filter((g) => !changed.some((c) => c.id === g.id))],
  };
}

/** maxChanges (RFC 8620 §5.2): a positive integer, or absent (null). */
function maxChangesOf(args: Record<string, unknown>): number | null {
  const m = args.maxChanges;
  if (m === undefined || m === null) return null;
  if (typeof m !== "number" || !Number.isInteger(m) || m < 1) throw new MethodError("invalidArguments", "maxChanges must be a positive integer");
  return m;
}
/** Thread/changes isn't split into intermediate states: more changes than maxChanges is "cannotCalculateChanges". */
function checkMaxChanges(args: Record<string, unknown>, total: number) {
  const m = maxChangesOf(args);
  if (m !== null && total > m) throw new MethodError("cannotCalculateChanges", `More than ${m} changes`);
}

/**
 * Email/changes. More changes than maxChanges are given in steps (RFC 8620 §5.2): the oldest changes, in mod-sequence
 * order, up to a mod-sequence K, with an intermediate state "<day>-K.<at>[.<xid>]" (the client's own day, time and
 * in-flight marker kept, so the next step reports exactly what this one didn't, plus at most a few ids again) and
 * hasMoreChanges. Only when one mod-sequence alone holds more than maxChanges is it "cannotCalculateChanges".
 */
async function emailChanges(acc: Account, args: Record<string, unknown>) {
  const r = await changedSince(acc, args.sinceState);
  const m = maxChangesOf(args);
  const destroyedIds = [...new Set(r.destroyed.map((x) => x.id))];
  const total = r.created.length + r.updated.length + destroyedIds.length;
  if (m === null || total <= m) {
    return { accountId: acc.id, oldState: args.sinceState, newState: r.now.state, hasMoreChanges: false, created: r.created.map((x) => x.id), updated: r.updated.map((x) => x.id), destroyed: destroyedIds };
  }
  type Entry = { id: string; modseq: number; kind: "created" | "updated" | "destroyed" };
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const [kind, list] of [["created", r.created], ["updated", r.updated], ["destroyed", r.destroyed]] as const) {
    for (const x of list) if (!seen.has(x.id)) { seen.add(x.id); entries.push({ id: x.id, modseq: Number(x.modseq), kind }); }
  }
  entries.sort((a, b) => a.modseq - b.modseq);
  // Whole mod-sequences only (a state can't split one); late commits (at or below the state's) come first.
  let take = 0;
  while (take < entries.length) {
    let end = take;
    while (end < entries.length && entries[end]!.modseq === entries[take]!.modseq) end++;
    if (end > m && take > 0) break;
    take = end;
    if (take >= m) break;
  }
  const page = entries.slice(0, take);
  const upTo = page.length ? page[page.length - 1]!.modseq : r.since.modseq;
  if (page.length > m || upTo <= r.since.modseq) throw new MethodError("cannotCalculateChanges", `More than ${m} changes`);
  const since = r.since;
  const newState = `${Math.floor(since.taken / DAY_MS)}-${upTo}.${since.at}${since.xid ? `.${since.xid}` : ""}`;
  const pick = (k: Entry["kind"]) => page.filter((e) => e.kind === k).map((e) => e.id);
  return { accountId: acc.id, oldState: args.sinceState, newState, hasMoreChanges: true, created: pick("created"), updated: pick("updated"), destroyed: pick("destroyed") };
}

// ---------------------------------------------------------------- Email/set

type EmailPatch = Record<string, unknown>;
const IMAP_FLAG: Record<string, string> = { $seen: "\\Seen", $answered: "\\Answered", $flagged: "\\Flagged", $forwarded: "$Forwarded" };

async function boxFor(acc: Account, folderId: string): Promise<Box> {
  const f = await getDb().query.folders.findFirst({ where: and(eq(F.id, folderId), eq(F.mailboxId, acc.id)) });
  if (!f || (HIDDEN as readonly string[]).includes(f.kind)) throw new MethodError("invalidProperties", "Unknown mailbox");
  return { path: f.name, mailboxId: acc.id, folderId: f.id, kind: f.kind, specialUse: null, readOnly: !canWrite(acc), canSend: canSend(acc), subscribed: f.subscribed, hasChildren: false, uidValidity: f.uidValidity, uidNext: f.uidNext };
}

/** Applies a full value or "keywords/x" / "mailboxIds/x" patches to the current value. */
function patched(current: Record<string, true>, patch: EmailPatch, prop: "keywords" | "mailboxIds") {
  if (prop in patch) {
    const v = patch[prop];
    if (!v || typeof v !== "object") throw new MethodError("invalidProperties", `${prop} must be an object`);
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x === true).map(([k]) => [k, true as const]));
  }
  const next = { ...current };
  let touched = false;
  for (const [k, v] of Object.entries(patch)) {
    if (!k.startsWith(`${prop}/`)) continue;
    touched = true;
    const key = k.slice(prop.length + 1).replace(/~1/g, "/").replace(/~0/g, "~");
    if (v === true) next[key] = true; else if (v === null || v === false) delete next[key];
    else throw new MethodError("invalidPatch");
  }
  return touched ? next : null;
}

async function emailSet(ctx: Ctx, acc: Account, args: Record<string, unknown>) {
  const cur = await emailState(acc.id);
  const oldState = cur.state;
  if (args.ifInState != null && args.ifInState !== oldState && !(await emailUnchangedSince(acc.id, args.ifInState, cur))) throw new MethodError("stateMismatch");
  const created: Record<string, unknown> = {}, notCreated: Record<string, unknown> = {}, updated: Record<string, unknown> = {}, notUpdated: Record<string, unknown> = {};
  const destroyed: string[] = [], notDestroyed: Record<string, unknown> = {};
  const create = (args.create ?? {}) as Record<string, Record<string, unknown>>, update = (args.update ?? {}) as Record<string, EmailPatch>;
  const destroy = (Array.isArray(args.destroy) ? args.destroy : []) as string[];
  if (Object.keys(create).length + Object.keys(update).length + destroy.length > MAX_SET) throw new MethodError("requestTooLarge");

  for (const [cid, e] of Object.entries(create)) {
    try {
      const r = await createDraft(ctx, acc, e);
      ctx.createdIds.set(cid, r.id);
      created[cid] = r;
    } catch (err) { notCreated[cid] = setError(err); }
  }

  for (const [rawId, patch] of Object.entries(update)) {
    const id = resolveId(ctx, rawId);
    try {
      const [m] = await emailRows(acc.id, [id]);
      if (!m) throw new MethodError("notFound");
      const known = Object.keys(patch).filter((k) => !/^(keywords|mailboxIds)(\/|$)/.test(k));
      if (known.length) throw new MethodError("invalidProperties", `Only keywords and mailboxIds can change (not ${known.join(", ")})`);
      const boxes = patched({ [m.folderId]: true }, patch, "mailboxIds");
      if (boxes) {
        const targets = Object.keys(boxes).map((b) => resolveId(ctx, b));
        if (targets.length !== 1) throw new MethodError("invalidProperties", "On this server a message is in exactly one mailbox");
        if (targets[0] !== m.folderId) {
          await boxFor(acc, targets[0]!);
          await applyAction(acc.id, [m.id], { op: "move", folderId: targets[0]! }, { userId: ctx.user.userId });
        }
      }
      const tags = await tagsOf([m.id]);
      const kws = patched(keywordsOf(m, tags.get(m.id) ?? []), patch, "keywords");
      if (kws) {
        const row = await getDb().query.messages.findFirst({ where: eq(M.id, m.id), columns: { folderId: true, imapUid: true } });
        if (row?.imapUid != null) {
          const flags = Object.keys(kws).filter((k) => k !== "$draft").map((k) => IMAP_FLAG[k.toLowerCase()] ?? k);
          await storeFlags(await boxFor(acc, row.folderId), [row.imapUid], "set", flags);
        }
      }
      updated[id] = null;
    } catch (err) { notUpdated[id] = setError(err); }
  }

  for (const rawId of destroy) {
    const id = resolveId(ctx, rawId);
    try {
      const [m] = await emailRows(acc.id, [id]);
      if (!m) throw new MethodError("notFound");
      // Deleting for good happens from Trash here (so retention and legal holds apply the same way).
      if (m.folderKind !== "trash" && m.folderKind !== "spam") {
        const trash = await getDb().query.folders.findFirst({ where: and(eq(F.mailboxId, acc.id), eq(F.kind, "trash")), columns: { id: true } });
        await applyAction(acc.id, [m.id], { op: "move", folderId: trash!.id }, { userId: ctx.user.userId });
      }
      await applyAction(acc.id, [m.id], { op: "delete_forever" }, { userId: ctx.user.userId });
      destroyed.push(id);
    } catch (err) { notDestroyed[id] = setError(err); }
  }
  return { accountId: acc.id, oldState, newState: (await emailState(acc.id)).state, created, updated, destroyed, notCreated, notUpdated, notDestroyed };
}

const fmtList = (v: unknown) => (Array.isArray(v) ? (v as { name?: string | null; email?: string }[]).filter((a) => a?.email).map((a) => (a.name ? `"${a.name.replace(/["\\\r\n]/g, "")}" <${a.email}>` : a.email!)).join(", ") : "");

/** Email/set create: a draft (in the Drafts mailbox), from body values and uploaded attachments. */
async function createDraft(ctx: Ctx, acc: Account, e: Record<string, unknown>) {
  const mctx = await requireMailbox(ctx.user.userId, acc.id, "write");
  const boxes = Object.keys((e.mailboxIds ?? {}) as Record<string, unknown>).map((b) => resolveId(ctx, b));
  const drafts = await getDb().query.folders.findFirst({ where: and(eq(F.mailboxId, acc.id), eq(F.kind, "drafts")) });
  if (boxes.length !== 1 || boxes[0] !== drafts?.id) throw new MethodError("invalidProperties", "New messages are created as drafts, in the Drafts mailbox (use Email/import for other mail)");
  const values = (e.bodyValues ?? {}) as Record<string, { value?: string }>;
  const partValue = (parts: unknown) => {
    const p = Array.isArray(parts) ? parts[0] as { partId?: string } | undefined : undefined;
    return p?.partId ? values[p.partId]?.value : undefined;
  };
  const html = partValue(e.htmlBody), text = partValue(e.textBody);
  const files = (Array.isArray(e.attachments) ? e.attachments as { blobId?: string; name?: string | null; type?: string | null }[] : []).filter((a) => /^a[0-9a-f-]{36}$/i.test(a.blobId ?? ""));
  const attachmentIds = files.map((a) => a.blobId!.slice(1));
  // An upload has no name yet: it takes the one the app gives it here.
  for (const a of files) {
    if (!a.name && !a.type) continue;
    await getDb().update(schema.attachments).set({ ...(a.name ? { filename: a.name.replace(/[\r\n"\\/]/g, "_").slice(0, 255) } : {}), ...(a.type ? { contentType: a.type.slice(0, 200) } : {}) })
      .where(and(eq(schema.attachments.id, a.blobId!.slice(1)), eq(schema.attachments.mailboxId, acc.id), sql`${schema.attachments.messageId} is null`));
  }
  const from = (Array.isArray(e.from) ? (e.from as { email?: string }[])[0]?.email : undefined) ?? mctx.address;
  const input = composeSchema.parse({
    from, to: fmtList(e.to), cc: fmtList(e.cc), bcc: fmtList(e.bcc), subject: typeof e.subject === "string" ? e.subject : "",
    html: html ?? text ?? "", plainText: html == null, attachmentIds,
  });
  const { id } = await saveDraft(mctx, input);
  const row = await getDb().query.messages.findFirst({ where: eq(M.id, id), columns: { sizeBytes: true, conversationId: true, imapModseq: true } });
  return { id, blobId: `m${id}${row ? blobVersion({ folderKind: "drafts", imapModseq: row.imapModseq }) : ""}`, threadId: row?.conversationId ?? id, size: row?.sizeBytes ?? 0 };
}

async function emailImport(ctx: Ctx, acc: Account, args: Record<string, unknown>) {
  const cur = await emailState(acc.id);
  const oldState = cur.state;
  if (args.ifInState != null && args.ifInState !== oldState && !(await emailUnchangedSince(acc.id, args.ifInState, cur))) throw new MethodError("stateMismatch");
  const created: Record<string, unknown> = {}, notCreated: Record<string, unknown> = {};
  for (const [cid, e] of Object.entries((args.emails ?? {}) as Record<string, { blobId?: string; mailboxIds?: Record<string, boolean>; keywords?: Record<string, boolean>; receivedAt?: string }>)) {
    try {
      const boxes = Object.keys(e.mailboxIds ?? {}).map((b) => resolveId(ctx, b));
      if (boxes.length !== 1) throw new MethodError("invalidProperties", "On this server a message is in exactly one mailbox");
      const box = await boxFor(acc, boxes[0]!);
      const raw = await blobBytes(acc, String(e.blobId ?? ""));
      if (!raw) throw new MethodError("blobNotFound");
      const flags = Object.keys(e.keywords ?? {}).filter((k) => e.keywords![k]).map((k) => IMAP_FLAG[k.toLowerCase()] ?? k);
      const uid = await appendMessage(box, raw.body, flags, e.receivedAt ? new Date(e.receivedAt) : null);
      const row = uid != null ? await getDb().query.messages.findFirst({ where: and(eq(M.folderId, box.folderId!), eq(M.imapUid, uid)), columns: { id: true, conversationId: true, sizeBytes: true, imapModseq: true } }) : undefined;
      if (!row) throw new MethodError("invalidEmail", "The message couldn't be read");
      ctx.createdIds.set(cid, row.id);
      created[cid] = { id: row.id, blobId: `m${row.id}${blobVersion({ folderKind: box.kind ?? "", imapModseq: row.imapModseq })}`, threadId: row.conversationId ?? row.id, size: row.sizeBytes };
    } catch (err) { notCreated[cid] = setError(err); }
  }
  return { accountId: acc.id, oldState, newState: (await emailState(acc.id)).state, created, notCreated };
}

// ================================================================ Thread

async function threadGet(acc: Account, args: Record<string, unknown>) {
  const want = ids(args.ids ?? []);
  const valid = want.filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const rows = valid.length ? await getDb().select({ id: M.id, thread: sql<string>`coalesce(${M.conversationId}, ${M.id})` }).from(M)
    .where(and(eq(M.mailboxId, acc.id), visibleFolders(acc.id), or(inArray(M.conversationId, valid), and(sql`${M.conversationId} is null`, inArray(M.id, valid))))).orderBy(asc(M.receivedAt)) : [];
  const list = valid.map((id) => ({ id, emailIds: rows.filter((r) => r.thread === id).map((r) => r.id) })).filter((t) => t.emailIds.length);
  return { accountId: acc.id, state: (await emailState(acc.id)).state, list, notFound: want.filter((id) => !list.some((t) => t.id === id)) };
}

async function threadChanges(acc: Account, args: Record<string, unknown>) {
  const r = await changedSince(acc, args.sinceState);
  const touched = [...new Set([...r.created, ...r.updated, ...r.destroyed].map((x) => x.thread))];
  const alive = touched.length ? new Set((await getDb().select({ t: sql<string>`coalesce(${M.conversationId}, ${M.id})` }).from(M)
    .where(and(eq(M.mailboxId, acc.id), visibleFolders(acc.id), or(inArray(M.conversationId, touched), inArray(M.id, touched))))).map((x) => x.t)) : new Set<string>();
  const oldThreads = new Set([...r.updated, ...r.destroyed].map((x) => x.thread));
  const created = touched.filter((t) => alive.has(t) && !oldThreads.has(t) && r.created.some((c) => c.thread === t));
  checkMaxChanges(args, touched.length);
  return {
    accountId: acc.id, oldState: args.sinceState, newState: r.now.state, hasMoreChanges: false,
    created, updated: touched.filter((t) => alive.has(t) && !created.includes(t)), destroyed: touched.filter((t) => !alive.has(t)),
  };
}

// ================================================================ Identity and EmailSubmission

async function identities(acc: Account) {
  if (!canSend(acc)) return [];
  const own = [acc.address, ...acc.aliases].map((a) => a.toLowerCase());
  const all = [...new Set([...own, ...(await withDomainAliases(acc.orgId, own)), ...(await verifiedSendAs(acc.id)).map((s) => s.address.toLowerCase())])];
  return all.map((email) => ({
    id: Buffer.from(email).toString("base64url"), name: acc.displayName, email, replyTo: null, bcc: null, textSignature: "", htmlSignature: "", mayDelete: false,
  }));
}
const identityState = async (acc: Account) => hash((await identities(acc)).map((i) => i.email));

async function identityGet(acc: Account, args: Record<string, unknown>) {
  const all = await identities(acc);
  const want = args.ids == null ? null : ids(args.ids);
  return { accountId: acc.id, state: await identityState(acc), list: (want ? all.filter((i) => want.includes(i.id)) : all).map((i) => pick(i, args.properties)), notFound: want ? want.filter((id) => !all.some((i) => i.id === id)) : [] };
}
async function identityChanges(acc: Account, args: Record<string, unknown>) {
  const now = await identityState(acc);
  if (args.sinceState !== now) throw new MethodError("cannotCalculateChanges");
  return { accountId: acc.id, oldState: now, newState: now, hasMoreChanges: false, created: [], updated: [], destroyed: [] };
}

/** EmailSubmission/set create: sends a draft (it moves to Outbox, then Sent, as when sent on the web). */
async function submissionSet(ctx: Ctx, acc: Account, args: Record<string, unknown>): Promise<[string, Record<string, unknown>][]> {
  const created: Record<string, unknown> = {}, notCreated: Record<string, unknown> = {};
  const sentEmails: string[] = [];
  const byCreation = new Map<string, string>();
  for (const [cid, s] of Object.entries((args.create ?? {}) as Record<string, { emailId?: string; identityId?: string }>)) {
    try {
      const emailId = resolveId(ctx, String(s.emailId ?? ""));
      const identity = (await identities(acc)).find((i) => i.id === s.identityId);
      if (!identity) throw new MethodError("invalidProperties", "Unknown identity");
      const [m] = await emailRows(acc.id, [emailId]);
      if (!m) throw new MethodError("invalidProperties", "Unknown email");
      if (m.folderKind !== "drafts") throw new MethodError("invalidProperties", "Only drafts can be sent");
      const attachmentIds = (await getDb().select({ id: schema.attachments.id }).from(schema.attachments).where(eq(schema.attachments.messageId, m.id))).map((a) => a.id);
      const fmt = (l: { address: string; name?: string | null }[]) => fmtList(l.map((a) => ({ name: a.name, email: a.address })));
      const mctx: MailboxContext = await requireMailbox(ctx.user.userId, acc.id, "send");
      await sendMessage(mctx, {
        draftId: m.id, from: identity.email, to: fmt(m.toList), cc: fmt(m.ccList), bcc: fmt(m.bccList), subject: m.subject,
        html: m.htmlBody ?? m.textBody ?? "", plainText: m.htmlBody == null, priority: m.priority, requestReadReceipt: false, attachmentIds, saveAsTemplate: false,
      }, { undoSeconds: 0, actorUserId: ctx.user.userId });
      const id = `s${m.id}`;
      ctx.createdIds.set(cid, id);
      byCreation.set(`#${cid}`, m.id);
      sentEmails.push(m.id);
      created[cid] = { id, undoStatus: "final", sendAt: utc(new Date()) };
    } catch (err) { notCreated[cid] = setError(err); }
  }
  const out: [string, Record<string, unknown>][] = [["EmailSubmission/set", { accountId: acc.id, oldState: "0", newState: "0", created, notCreated, updated: null, destroyed: null, notUpdated: null, notDestroyed: null }]];
  // onSuccessUpdateEmail / onSuccessDestroyEmail: the sent draft has already left Drafts (Outbox, then Sent), so
  // it's reported as gone from view here; it shows up in Sent once delivered.
  const refs = [...Object.keys((args.onSuccessUpdateEmail ?? {}) as object), ...((Array.isArray(args.onSuccessDestroyEmail) ? args.onSuccessDestroyEmail : []) as string[])];
  if (refs.length) {
    const done = refs.map((r) => byCreation.get(r) ?? (r.startsWith("#") ? null : r)).filter((x): x is string => Boolean(x) && sentEmails.includes(x!));
    const st = (await emailState(acc.id)).state;
    out.push(["Email/set", { accountId: acc.id, oldState: null, newState: st, created: null, updated: null, destroyed: [...new Set(done)], notCreated: null, notUpdated: null, notDestroyed: null }]);
  }
  return out;
}

// ================================================================ blobs

/** Drafts and templates are saved again in place: their blob ids carry the mod-sequence, so a blob id never changes content. */
const MUTABLE_KINDS = new Set(["drafts", "templates"]);
function blobVersion(m: { folderKind: string; imapModseq: number }) {
  return MUTABLE_KINDS.has(m.folderKind) ? `~${m.imapModseq}` : "";
}

/**
 * Blob ids: m<message> (the message as sent/received), t<message> / h<message> (its text / HTML body),
 * a<attachment> (an attachment, or a file uploaded here). A draft's m/t/h ids end in ~<modseq>; an older
 * version's id is not found (blobs are immutable, so they can be cached for good).
 */
export async function blobBytes(acc: { id: string }, blobId: string): Promise<{ body: Buffer; type: string; name: string } | null> {
  const kind = blobId[0];
  const [id = "", version] = blobId.slice(1).split("~");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  if (kind === "a" && version !== undefined) return null;
  if (kind === "a") {
    const a = await getDb().query.attachments.findFirst({ where: and(eq(schema.attachments.id, id), eq(schema.attachments.mailboxId, acc.id)) });
    if (!a) return null;
    if (a.scanStatus === "infected") throw new AppError("forbidden", "This file contains a virus and can't be downloaded");
    return { body: await blobStore().get(a.blobKey), type: a.contentType, name: a.filename };
  }
  const [m] = await emailRows(acc.id, [id]);
  if (!m) return null;
  if (blobVersion(m) !== (version === undefined ? "" : `~${version}`)) return null;
  if (kind === "t") return m.textBody != null ? { body: Buffer.from(m.textBody), type: "text/plain; charset=utf-8", name: "body.txt" } : null;
  if (kind === "h") return m.htmlBody != null ? { body: Buffer.from(m.htmlBody), type: "text/html; charset=utf-8", name: "body.html" } : null;
  if (kind === "m") {
    const { rawOf } = await import("./imap-store");
    return { body: await rawOf(m), type: "message/rfc822", name: "message.eml" };
  }
  return null;
}

export async function accountFor(user: JmapUser, accountId: string, write = false) {
  const acc = (await listAccessibleMailboxes(user.userId)).find((a) => a.id === accountId);
  if (!acc) throw new AppError("not_found", "Account not found");
  if (write && (user.readOnly || !canWrite(acc))) throw new AppError("forbidden", "This account is read-only");
  return acc;
}

/** Upload: stored like a composer attachment (not yet on a message); the blob id is a<attachment id>. */
export async function upload(user: JmapUser, accountId: string, body: Buffer, contentType: string) {
  const acc = await accountFor(user, accountId, true);
  if (body.length > MAX_UPLOAD) throw new AppError("quota_exceeded", "Uploads are limited to 25 MB");
  await (await import("../mail/pending-uploads")).assertUploadRoom(acc.id, body.length);
  const { scanUpload } = await import("../security/virus-scan");
  const scanStatus = await scanUpload(body, "upload", { orgId: acc.orgId, mailboxId: acc.id, source: "upload" });
  const { key } = await blobStore().put(body);
  const type = contentType.split(";")[0]!.trim() || "application/octet-stream";
  const [row] = await getDb().insert(schema.attachments).values({ mailboxId: acc.id, filename: "upload", contentType: type, sizeBytes: body.length, blobKey: key, scanStatus })
    .returning({ id: schema.attachments.id });
  return { accountId: acc.id, blobId: `a${row!.id}`, type, size: body.length };
}

/**
 * Daily: the deletion log older than 30 days (states that old start over with a full sync). Each mailbox's newest
 * entry stays: with it, Email/changes can tell an old state of a quiet mailbox (nothing deleted since: still valid)
 * from one whose deletions were pruned.
 */
export async function pruneJmapDestroyed() {
  const D = schema.jmapDestroyed;
  await getDb().delete(D).where(sql`${D.createdAt} < now() - make_interval(days => ${KEEP_DESTROYED_DAYS})
    and ${D.modseq} < (select max(x.modseq) from jmap_destroyed x where x.mailbox_id = jmap_destroyed.mailbox_id)`);
}
