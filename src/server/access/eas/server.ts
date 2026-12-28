/**
 * Exchange ActiveSync (MS-ASCMD, protocol 14.0 / 14.1) at /Microsoft-Server-ActiveSync: the "Exchange" account
 * type of iPhone, Android and Outlook mobile. Mail, contacts and the person's own calendars sync both ways;
 * Ping pushes changes; mail is sent through the same checks as mail apps (access/submission.ts).
 *
 * Sign-in is HTTP Basic with the mail-app rules (an app password when two-factor is on; allowed with IMAP).
 * Each device keeps its own sync state: the folder list's as a small snapshot (eas_sync_states), each collection's
 * as one row per item version tagged with the sync keys it is valid for (eas_items), so a Sync round writes only
 * what changed and the state at the key before can still be read when the device repeats a request it never got
 * the answer to (its Adds are then answered again from eas_client_ids, not added twice).
 */
import { managedFor } from "../../mail/managed-settings";
import { createHash, randomInt } from "node:crypto";
import { and, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import { getDb, schema } from "../../db";
import { AppError } from "../../platform/errors";
import { blobStore } from "../../platform/storage";
import { publish, subscribe, type StampedEvent } from "../../platform/realtime";
import { authenticateClient, ClientAuthError, clientCredentialStamp, clientRequestAllowed, revokeAppPassword } from "../auth";
import { submitRaw } from "../submission";
import { composeMime } from "../../mail/system-send";
import { applyAction, createFolder, deleteFolder, emptyFolder, searchConditions, updateFolder } from "../../mail/mailbox-service";
import { createEvent, deleteEvent, detachOccurrence, respondFromEvent, rsvp, updateEvent } from "../../apps/calendar-service";
import { occurrenceZone, sameRecurrence } from "../../apps/recurrence";
import { decode, encode, el, opt, child, kids, textOf, bytesOf, type WNode } from "./wbxml";
import {
  CONTACTS_ID, contactChangeFromData, contactFromData, currentItemsSql, easCanRepeat, eventFromData, folderList, folderVersion, itemData, loadItems, mailChange, parseEasDate,
  type BodyPref, type EasFolder, type EasUser, type EventException, type ItemOptions,
} from "./items";

/**
 * body: the bytes, or a reader called only once the request is signed in (the route reads the body then, with a
 * size limit; a reader that throws AppError "quota_exceeded" gives 413). signal: aborts when the device hangs up,
 * which ends a waiting Ping or Sync.
 */
export type EasRequest = { method: string; query: string; headers: { get(name: string): string | null }; body: Buffer | (() => Promise<Buffer>); ip: string | null; signal?: AbortSignal };
export type EasResponse = { status: number; headers: Record<string, string>; body?: Buffer };

const VERSIONS = "14.0,14.1";
const COMMANDS = "Sync,SendMail,SmartForward,SmartReply,GetAttachment,FolderSync,FolderCreate,FolderDelete,FolderUpdate,MoveItems,GetItemEstimate,MeetingResponse,Search,Settings,Ping,ItemOperations,Provision";
const WBXML = "application/vnd.ms-sync.wbxml";
const BASE_HEADERS = { "MS-Server-ActiveSync": "14.1", "Cache-Control": "private" };

// Tests shorten Ping's waits. pollMs: how often a waiting Ping / Sync looks again by itself (contacts and calendars
// don't announce changes); debounceMs: a burst of mail events gives one look; revalidateMs: how often a long wait
// checks that the sign-in still holds.
let pingTiming = { min: 60, max: 3540, pollMs: 30_000, debounceMs: 2_000, revalidateMs: 5 * 60_000 };
export function setPingTiming(t: Partial<typeof pingTiming>) { pingTiming = { ...pingTiming, ...t }; }

// ================================================================ request basics

const CMD_CODES = ["Sync", "SendMail", "SmartForward", "SmartReply", "GetAttachment", "", "", "", "", "FolderSync", "FolderCreate", "FolderDelete", "FolderUpdate", "MoveItems", "GetItemEstimate", "MeetingResponse", "Search", "Settings", "Ping", "ItemOperations", "Provision", "ResolveRecipients", "ValidateCert"];
const PARAM_CODES: Record<number, string> = { 0: "AttachmentName", 1: "CollectionId", 3: "ItemId", 4: "LongId", 6: "Occurrence", 7: "Options", 8: "User" };

/** Plain (Cmd=Sync&DeviceId=…) or the base64 form some Android clients use (MS-ASHTTP 2.2.1.1.1.1). */
export function parseQuery(q: string): { cmd: string; deviceId: string; deviceType: string; params: Record<string, string>; policyKey?: string; version?: string } {
  const s = q.replace(/^\?/, "");
  if (/(^|&)Cmd=/i.test(s)) {
    const p = new URLSearchParams(s);
    const get = (k: string) => [...p.entries()].find(([x]) => x.toLowerCase() === k.toLowerCase())?.[1] ?? "";
    return { cmd: get("Cmd"), deviceId: get("DeviceId"), deviceType: get("DeviceType"), params: Object.fromEntries(p.entries()) };
  }
  let decoded: string;
  try { decoded = decodeURIComponent(s); } catch { return { cmd: "", deviceId: "", deviceType: "", params: {} }; } // bad %-escapes: answered 400
  const b = Buffer.from(decoded, "base64");
  if (b.length < 6) return { cmd: "", deviceId: "", deviceType: "", params: {} };
  let i = 0;
  const version = (b[i++]! / 10).toFixed(1);
  const cmd = CMD_CODES[b[i++]!] ?? "";
  i += 2; // locale
  const devLen = b[i++]!; const deviceId = b.subarray(i, i + devLen).toString("hex").toUpperCase(); i += devLen;
  const pkLen = b[i++] ?? 0; const policyKey = pkLen === 4 ? String(b.readUInt32LE(i)) : undefined; i += pkLen;
  const typeLen = b[i++] ?? 0; const deviceType = b.subarray(i, i + typeLen).toString("utf8"); i += typeLen;
  const params: Record<string, string> = {};
  while (i < b.length) {
    const tag = b[i++]!, len = b[i++] ?? 0;
    const v = b.subarray(i, i + len); i += len;
    if (PARAM_CODES[tag]) params[PARAM_CODES[tag]] = tag === 7 ? String(v[0] ?? 0) : v.toString("utf8");
  }
  return { cmd, deviceId, deviceType, params, policyKey, version };
}

const authCache = new Map<string, { user: EasUser; until: number; stamp: string }>();
export function clearEasAuthCache() { authCache.clear(); }
/**
 * HTTP Basic sign-in. Cached for a minute so the password isn't hashed on every request, but every request still
 * compares the account's credential stamp (access/auth.ts): a revoked app password, a new password or a
 * suspension takes effect at once.
 */
async function signIn(authorization: string | null, ip: string | null): Promise<EasUser> {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(authorization ?? "");
  if (!m) throw new AppError("unauthenticated", "Sign in");
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  const i = decoded.indexOf(":");
  if (i < 1) throw new AppError("unauthenticated", "Sign in");
  const password = decoded.slice(i + 1);
  const key = createHash("sha256").update(m[1]!).update("\0").update(ip ?? "").digest("hex");
  const hit = authCache.get(key);
  if (hit && hit.until > Date.now() && (await clientCredentialStamp(hit.user.userId, password)) === hit.stamp) return hit.user;
  authCache.delete(key);
  // Some devices send DOMAIN\user.
  const login = decoded.slice(0, i).replace(/^[^\\]*\\/, "");
  try {
    const user = await authenticateClient(login, password, "eas", ip);
    const stamp = await clientCredentialStamp(user.userId, password);
    if (stamp) {
      authCache.set(key, { user, until: Date.now() + 60_000, stamp });
      if (authCache.size > 5000) authCache.delete(authCache.keys().next().value!);
    }
    return user;
  } catch (e) {
    if (e instanceof ClientAuthError) throw new AppError("unauthenticated", e.message);
    throw e;
  }
}

const wbxml = (root: WNode): EasResponse => ({ status: 200, headers: { ...BASE_HEADERS, "Content-Type": WBXML }, body: encode(root) });
// The realm stays "Relaymail" after the rename: a protocol identifier, and clients keep saved passwords per realm.
const UNAUTHORIZED: EasResponse = { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Relaymail"' } };
/** A long wait found the sign-in no longer valid. */
class SignInRevoked extends Error {}

/** EAS_REQUIRE_PROVISIONING (default true): false lets devices that can't provision sync without a policy key. */
export function requireProvisioning(): boolean {
  return !/^(false|0|no|off)$/i.test(process.env.EAS_REQUIRE_PROVISIONING?.trim() ?? "");
}

/** Each command's top-level element and its Status element, for the "provision first" answer of protocol 14. */
const STATUS_OF: Record<string, [string, string]> = {
  FolderSync: ["FolderHierarchy:FolderSync", "FolderHierarchy:Status"], FolderCreate: ["FolderHierarchy:FolderCreate", "FolderHierarchy:Status"],
  FolderUpdate: ["FolderHierarchy:FolderUpdate", "FolderHierarchy:Status"], FolderDelete: ["FolderHierarchy:FolderDelete", "FolderHierarchy:Status"],
  Sync: ["AirSync:Sync", "AirSync:Status"], Ping: ["Ping:Ping", "Ping:Status"], GetItemEstimate: ["GetItemEstimate:GetItemEstimate", "GetItemEstimate:Status"],
  Search: ["Search:Search", "Search:Status"], ItemOperations: ["ItemOperations:ItemOperations", "ItemOperations:Status"], MoveItems: ["Move:MoveItems", "Move:Status"],
  MeetingResponse: ["MeetingResponse:MeetingResponse", "MeetingResponse:Status"], Settings: ["Settings:Settings", "Settings:Status"],
  SendMail: ["ComposeMail:SendMail", "ComposeMail:Status"], SmartReply: ["ComposeMail:SmartReply", "ComposeMail:Status"], SmartForward: ["ComposeMail:SmartForward", "ComposeMail:Status"],
};

/**
 * The device must Provision first. Protocol 12.1 and older: HTTP 449. Protocol 14.0 and newer (MS-ASCMD 2.2.4,
 * MS-ASPROV 3.2.5.1.2): HTTP 200 with the command's own element and a Status of 140 (remote wipe requested),
 * 142 (not provisioned: no policy key), 143 (the policy changed: provision again) or 144 (wrong policy key).
 * GetAttachment has no WBXML answer and keeps 449.
 */
export function provisionFirst(cmd: string, version: string, status: 140 | 142 | 143 | 144): EasResponse {
  const root = STATUS_OF[cmd];
  if (root && Number.parseFloat(version) >= 14) return wbxml(el(root[0], [el(root[1], status)]));
  return { status: 449, headers: BASE_HEADERS };
}

export async function handleEas(req: EasRequest): Promise<EasResponse> {
  if (req.method === "OPTIONS") {
    return { status: 200, headers: { ...BASE_HEADERS, "MS-ASProtocolVersions": VERSIONS, "MS-ASProtocolCommands": COMMANDS, Allow: "OPTIONS,POST", Public: "OPTIONS,POST" } };
  }
  if (req.method !== "POST") return { status: 405, headers: { Allow: "OPTIONS,POST" } };
  const authorization = req.headers.get("authorization");
  let user: EasUser;
  try { user = await signIn(authorization, req.ip); }
  catch (e) {
    if (e instanceof AppError && e.code === "unauthenticated") return UNAUTHORIZED;
    throw e;
  }
  // Exchange's own answer to a device sending too much: 503 with Retry-After.
  if (!clientRequestAllowed(`eas:${user.userId}`)) return { status: 503, headers: { ...BASE_HEADERS, "Retry-After": "60" } };
  const q = parseQuery(req.query);
  if (!q.cmd || !q.deviceId) return { status: 400, headers: {} };
  // The body is read only now, once the request is signed in.
  let body: Buffer;
  try { body = typeof req.body === "function" ? await req.body() : req.body; }
  catch (e) {
    if (e instanceof AppError && e.code === "quota_exceeded") return { status: 413, headers: BASE_HEADERS };
    throw e;
  }
  const deviceId = q.deviceId.slice(0, 64);
  watchDeviceActions();
  // Device ids are the device's own choice: a new one is refused once the person has many in use, so one account
  // can't open endless device "slots" (each with its own waiting Ping and sync state).
  if (!(await knownDevice(user.userId, deviceId)) && (await devicesInUse(user.userId)) >= MAX_DEVICES_PER_USER) {
    return { status: 403, headers: BASE_HEADERS };
  }
  // How it signed in, so Block (and a finished wipe) can revoke the app password it uses, and the person is told
  // when it used the account password instead.
  const signedIn = { appPasswordId: user.appPasswordId ?? null, signedInWith: user.appPasswordId ? "app_password" as const : "password" as const };
  const [device] = await getDb().insert(schema.easDevices).values({ userId: user.userId, deviceId, deviceType: q.deviceType.slice(0, 64), userAgent: req.headers.get("user-agent")?.slice(0, 300) ?? null, ...signedIn })
    .onConflictDoUpdate({ target: [schema.easDevices.userId, schema.easDevices.deviceId], set: { lastSeenAt: new Date(), deviceType: q.deviceType.slice(0, 64), ...signedIn } })
    .returning({ status: schema.easDevices.status, policyKey: schema.easDevices.policyKey });
  // Blocked, or wiped already: refused outright (MS-ASHTTP 403) until the person or an administrator removes it.
  if (device!.status === "blocked" || device!.status === "wiped") return { status: 403, headers: BASE_HEADERS };
  const version = req.headers.get("ms-asprotocolversion") ?? q.version ?? "14.1";
  // A device must hold the current policy (Provision) before anything else; one to be wiped is sent to Provision,
  // which tells it to wipe. With EAS_REQUIRE_PROVISIONING=false only the wipe is enforced (for devices that can't
  // provision). Settings may come first (devices send their details before provisioning).
  if (q.cmd !== "Provision" && !(q.cmd === "Settings" && device!.status === "allowed")) {
    const sentKey = (req.headers.get("x-ms-policykey") ?? q.policyKey ?? "").trim();
    const hasKey = sentKey !== "" && sentKey !== "0";
    const provisioned = device!.status === "allowed" && (!requireProvisioning() || (Boolean(device!.policyKey) && sentKey === device!.policyKey));
    if (!provisioned) {
      return provisionFirst(q.cmd, version, device!.status === "wipe_pending" ? 140 : !hasKey ? 142 : device!.policyKey ? 144 : 143);
    }
  }
  const ctx: Ctx = {
    user, deviceId, version, params: q.params, signal: req.signal,
    revalidate: async () => {
      try { return (await signIn(authorization, req.ip)).userId === user.userId; }
      catch (e) { if (e instanceof AppError && e.code === "unauthenticated") return false; throw e; }
    },
  };
  let doc: WNode | null = null;
  const rawMessage = /rfc822/i.test(req.headers.get("content-type") ?? "");
  try { doc = body.length && !rawMessage ? decode(body) : null; } catch { return { status: 400, headers: BASE_HEADERS }; }
  try {
    switch (q.cmd) {
      case "Provision": return wbxml(await provision(ctx, doc));
      case "FolderSync": return wbxml(await folderSync(ctx, doc));
      case "FolderCreate": case "FolderUpdate": case "FolderDelete": return wbxml(await folderChange(ctx, q.cmd, doc));
      case "Sync": {
        const r = await sync(ctx, doc);
        // Nothing changed while the device waited: an empty answer (its keys stay as they are).
        return r ? wbxml(r) : { status: 200, headers: BASE_HEADERS };
      }
      case "GetItemEstimate": return wbxml(await estimate(ctx, doc));
      case "Ping": return wbxml(await ping(ctx, doc));
      case "MoveItems": return wbxml(await moveItems(ctx, doc));
      case "ItemOperations": return wbxml(await itemOperations(ctx, doc));
      case "GetAttachment": return getAttachment(ctx, q.params.AttachmentName ?? "");
      case "SendMail": case "SmartReply": case "SmartForward": return compose(ctx, q.cmd, doc, req, body);
      case "Search": return wbxml(await search(ctx, doc));
      case "Settings": return wbxml(await settings(ctx, doc));
      case "MeetingResponse": return wbxml(await meetingResponse(ctx, doc));
      default: return { status: 501, headers: BASE_HEADERS };
    }
  } catch (e) {
    if (e instanceof SignInRevoked) return UNAUTHORIZED;
    throw e;
  }
}

type Ctx = {
  user: EasUser; deviceId: string; version: string; params: Record<string, string>;
  /** Aborts when the device hangs up. */
  signal?: AbortSignal;
  /** Whether the request's sign-in still holds (checked during long waits). */
  revalidate: () => Promise<boolean>;
};

// ================================================================ sync state

async function stateRow(ctx: Ctx, collectionId: string) {
  return getDb().query.easSyncStates.findFirst({ where: and(eq(schema.easSyncStates.userId, ctx.user.userId), eq(schema.easSyncStates.deviceId, ctx.deviceId), eq(schema.easSyncStates.collectionId, collectionId)) });
}
const keyOf = (s: string | undefined) => (s && /^\d+$/.test(s) ? Number(s) : -1);

// ---------------------------------------------------------------- the folder list: a small snapshot

/** The folder list's snapshot at the key the device sent (its current one, or the one before when it repeats a request). */
async function folderStateAt(ctx: Ctx, key: number) {
  if (key === 0) return { snapshot: {} as Record<string, string> };
  const row = await stateRow(ctx, "folders");
  if (!row) return null;
  if (row.syncKey === key) return { snapshot: row.snapshot };
  if (row.prevSyncKey === key && row.prevSnapshot) return { snapshot: row.prevSnapshot };
  return null;
}
async function saveFolderState(ctx: Ctx, baseKey: number, base: Record<string, string>, snapshot: Record<string, string>) {
  const syncKey = baseKey + 1;
  const values = { syncKey, snapshot, prevSyncKey: baseKey || null, prevSnapshot: baseKey ? base : null, filterType: 0, updatedAt: new Date() };
  await getDb().insert(schema.easSyncStates).values({ userId: ctx.user.userId, deviceId: ctx.deviceId, collectionId: "folders", ...values })
    .onConflictDoUpdate({ target: [schema.easSyncStates.userId, schema.easSyncStates.deviceId, schema.easSyncStates.collectionId], set: values });
  return syncKey;
}

// ---------------------------------------------------------------- collections: item rows by sync key (eas_items)

const owner = (ctx: Ctx, collectionId: string) => sql`user_id = ${ctx.user.userId} and device_id = ${ctx.deviceId} and collection_id = ${collectionId}`;
/** The device's items at a sync key: rows added at or before it and not yet replaced at it. */
const itemsAt = (ctx: Ctx, collectionId: string, key: number) =>
  sql`select item_id, version from eas_items where ${owner(ctx, collectionId)} and key_added <= ${key} and (key_removed is null or key_removed > ${key})`;
/** Items whose version differs between the collection and the device's state: kind 0 delete, 1 change, 2 add. */
const diffSql = (ctx: Ctx, f: EasFolder, filterType: number, key: number) => sql`with cur as (${currentItemsSql(ctx.user, f, filterType)}), st as (${itemsAt(ctx, f.serverId, key)})
  select coalesce(cur.item_id, st.item_id) as id, cur.version as v, case when cur.item_id is null then 0 when st.item_id is null then 2 else 1 end as kind, cur.ord
  from cur full join st on st.item_id = cur.item_id where cur.version is distinct from st.version`;

/** Starts a collection over (sync key 0 → 1, nothing on the device). */
async function resetCollection(ctx: Ctx, collectionId: string, filterType: number) {
  const values = { syncKey: 1, snapshot: {}, prevSyncKey: null, prevSnapshot: null, filterType, updatedAt: new Date() };
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`delete from eas_items where ${owner(ctx, collectionId)}`);
    await tx.execute(sql`delete from eas_client_ids where ${owner(ctx, collectionId)}`);
    await tx.insert(schema.easSyncStates).values({ userId: ctx.user.userId, deviceId: ctx.deviceId, collectionId, ...values })
      .onConflictDoUpdate({ target: [schema.easSyncStates.userId, schema.easSyncStates.deviceId, schema.easSyncStates.collectionId], set: values });
  });
  return 1;
}

/**
 * Puts the item rows back to the state at `key`: drops what a later round wrote (the round the device is
 * repeating, or one cut short). When the device repeats a request, its previous key becomes the current one.
 */
async function restoreCollection(ctx: Ctx, collectionId: string, key: number, repeating: boolean) {
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`delete from eas_items where ${owner(ctx, collectionId)} and key_added > ${key}`);
    await tx.execute(sql`update eas_items set key_removed = null where ${owner(ctx, collectionId)} and key_removed > ${key}`);
    if (repeating) {
      await tx.update(schema.easSyncStates).set({ syncKey: key, prevSyncKey: null, updatedAt: new Date() })
        .where(and(eq(schema.easSyncStates.userId, ctx.user.userId), eq(schema.easSyncStates.deviceId, ctx.deviceId), eq(schema.easSyncStates.collectionId, collectionId)));
    }
  });
}

/** Records item versions (null: gone from the device) as of sync key `key`. Writes only these rows. */
async function writeItems(ctx: Ctx, collectionId: string, key: number, items: { id: string; v: string | null }[]) {
  if (!items.length) return;
  const json = JSON.stringify(items);
  const ids = sql`(select x.id from jsonb_to_recordset(${json}::jsonb) as x(id text, v text))`;
  await getDb().transaction(async (tx) => {
    await tx.execute(sql`delete from eas_items where ${owner(ctx, collectionId)} and key_added = ${key} and item_id in ${ids}`);
    await tx.execute(sql`update eas_items set key_removed = ${key} where ${owner(ctx, collectionId)} and key_removed is null and item_id in ${ids}`);
    await tx.execute(sql`insert into eas_items (user_id, device_id, collection_id, item_id, version, key_added)
      select ${ctx.user.userId}, ${ctx.deviceId}, ${collectionId}, x.id, x.v, ${key} from jsonb_to_recordset(${json}::jsonb) as x(id text, v text) where x.v is not null`);
  });
}

/** The round is done: `newKey` is current, `baseKey` the one before; older rows and answers are dropped. */
async function commitCollection(ctx: Ctx, collectionId: string, baseKey: number, newKey: number, filterType: number) {
  await getDb().transaction(async (tx) => {
    await tx.update(schema.easSyncStates).set({ syncKey: newKey, prevSyncKey: baseKey, filterType, updatedAt: new Date() })
      .where(and(eq(schema.easSyncStates.userId, ctx.user.userId), eq(schema.easSyncStates.deviceId, ctx.deviceId), eq(schema.easSyncStates.collectionId, collectionId)));
    await tx.execute(sql`delete from eas_items where ${owner(ctx, collectionId)} and key_removed <= ${baseKey}`);
    await tx.execute(sql`delete from eas_client_ids where ${owner(ctx, collectionId)} and sync_key < ${newKey}`);
  });
}

/** Whether the collection has changes the device hasn't got (null: no state for it). Counted in the database. */
async function hasPending(ctx: Ctx, f: EasFolder): Promise<boolean | null> {
  const row = await stateRow(ctx, f.serverId);
  if (!row) return null;
  const { rows } = await getDb().execute(sql`select exists (${diffSql(ctx, f, row.filterType, row.syncKey)}) as p`);
  return Boolean((rows[0] as { p: boolean }).p);
}
async function pendingCount(ctx: Ctx, f: EasFolder): Promise<number | null> {
  const row = await stateRow(ctx, f.serverId);
  if (!row) return null;
  const { rows } = await getDb().execute(sql`select count(*)::int as n from (${diffSql(ctx, f, row.filterType, row.syncKey)}) d`);
  return Number((rows[0] as { n: number }).n);
}

// ================================================================ Provision

/** A repeated phase 1 within this long gets the same temporary key (two at once mustn't overwrite each other's). */
const PENDING_KEY_REUSE_MS = 10 * 60_000;
/** Provisions per device and hour before its keys stop being rewritten (a device stuck re-provisioning). */
export const MAX_PROVISIONS_PER_HOUR = 20;
const provisionRounds = new Map<string, { start: number; n: number; warned: boolean }>();
/** Counts this Provision; true once the device has provisioned more than MAX_PROVISIONS_PER_HOUR times this hour. */
function provisioningLoop(ctx: Ctx): boolean {
  const slot = `${ctx.user.userId}:${ctx.deviceId}`, now = Date.now();
  let r = provisionRounds.get(slot);
  if (!r || now - r.start >= 3600_000) {
    provisionRounds.set(slot, (r = { start: now, n: 0, warned: false }));
    if (provisionRounds.size > 20_000) for (const [k, v] of provisionRounds) if (now - v.start >= 3600_000) provisionRounds.delete(k);
  }
  r.n++;
  if (r.n <= MAX_PROVISIONS_PER_HOUR) return false;
  if (!r.warned) {
    r.warned = true;
    console.warn(`[eas] device ${ctx.deviceId} of user ${ctx.user.userId} provisioned more than ${MAX_PROVISIONS_PER_HOUR} times this hour: its policy keys are reused instead of rewritten (if it never sends the key, EAS_REQUIRE_PROVISIONING=false lets such devices sync)`);
  }
  return true;
}
const newPolicyKey = () => String(randomInt(1, 2 ** 31 - 1));

/**
 * MS-ASPROV. Phase 1: the device asks for the policy and gets it with a temporary key; phase 2: it acknowledges with
 * that key and gets the final one, which every later request carries (X-MS-PolicyKey). A device marked to be wiped
 * is answered with RemoteWipe instead; when it confirms (RemoteWipe Status 1) it is marked wiped and refused from then on.
 */

async function provision(ctx: Ctx, doc: WNode | null) {
  const db = getDb();
  const where = and(eq(schema.easDevices.userId, ctx.user.userId), eq(schema.easDevices.deviceId, ctx.deviceId));
  const device = await db.query.easDevices.findFirst({ where, columns: { status: true, pendingPolicyKey: true, policyKey: true, appPasswordId: true } });
  if (device?.status === "wipe_pending") {
    const wipe = child(doc, "Provision:RemoteWipe");
    if (wipe && textOf(wipe, "Provision:Status") === "1") {
      await db.update(schema.easDevices).set({ status: "wiped", wipedAt: new Date(), policyKey: null, pendingPolicyKey: null, pendingPolicyKeyAt: null }).where(where);
      // Wiped: the app password it used goes too (kept until now, or the device couldn't have heard the wipe).
      if (device.appPasswordId) await revokeAppPassword(ctx.user.userId, device.appPasswordId).catch(() => undefined);
      const { audit } = await import("../../platform/audit");
      const { membershipOf } = await import("../../auth/security-policy");
      await audit({ orgId: (await membershipOf(ctx.user.userId))?.orgId, actorUserId: null, action: "user.device_wiped", targetType: "user", targetId: ctx.user.userId, meta: { deviceId: ctx.deviceId } });
    }
    return el("Provision:Provision", [el("Provision:Status", 1), el("Provision:RemoteWipe", [])]);
  }
  const policy = child(child(doc, "Provision:Policies"), "Provision:Policy");
  const type = textOf(policy, "Provision:PolicyType") ?? "MS-EAS-Provisioning-WBXML";
  if (child(doc, "Settings:DeviceInformation")) await saveDeviceInfo(ctx, child(doc, "Settings:DeviceInformation"));
  const acknowledging = textOf(policy, "Provision:PolicyKey");
  const looping = provisioningLoop(ctx);
  let key: string;
  if (acknowledging) {
    // Phase 2: only the temporary key from phase 1 earns the final one (a device can't skip receiving the policy).
    if (!device?.pendingPolicyKey || acknowledging !== device.pendingPolicyKey) {
      return el("Provision:Provision", [el("Provision:Status", 1), el("Provision:Policies", [el("Provision:Policy", [el("Provision:PolicyType", type), el("Provision:Status", 5)])])]);
    }
    if (looping && device.policyKey) key = device.policyKey; // nothing rewritten; the temporary key stays valid too
    else {
      key = newPolicyKey();
      await db.update(schema.easDevices).set({ policyKey: key, pendingPolicyKey: null, pendingPolicyKeyAt: null }).where(where);
    }
  } else if (looping && device?.pendingPolicyKey) {
    key = device.pendingPolicyKey;
  } else {
    // A temporary key handed out in the last minutes is handed out again: decided in the row update itself, so two
    // phase-1 requests at once both get the key that is stored.
    const fresh = newPolicyKey();
    const { rows } = await db.execute<{ k: string }>(sql`update eas_devices set
        pending_policy_key = case when pending_policy_key is not null and pending_policy_key_at > now() - make_interval(secs => ${PENDING_KEY_REUSE_MS / 1000}) then pending_policy_key else ${fresh} end,
        pending_policy_key_at = case when pending_policy_key is not null and pending_policy_key_at > now() - make_interval(secs => ${PENDING_KEY_REUSE_MS / 1000}) then pending_policy_key_at else now() end
      where user_id = ${ctx.user.userId} and device_id = ${ctx.deviceId} returning pending_policy_key as k`);
    key = rows[0]?.k ?? fresh;
  }
  return el("Provision:Provision", [
    el("Provision:Status", 1),
    child(doc, "Settings:DeviceInformation") ? el("Settings:DeviceInformation", [el("Settings:Status", 1)]) : null,
    el("Provision:Policies", [el("Provision:Policy", [
      el("Provision:PolicyType", type), el("Provision:Status", 1), el("Provision:PolicyKey", key),
      acknowledging ? null : el("Provision:Data", [el("Provision:EASProvisionDoc", [
        el("Provision:DevicePasswordEnabled", 0), el("Provision:AlphanumericDevicePasswordRequired", 0), el("Provision:PasswordRecoveryEnabled", 0),
        el("Provision:RequireStorageCardEncryption", 0), el("Provision:AttachmentsEnabled", 1), el("Provision:AllowSimpleDevicePassword", 1),
      ])]),
    ])]),
  ]);
}

// ================================================================ the person's devices (Settings → Mail apps, admin console)

export type EasDeviceInfo = {
  deviceId: string; deviceType: string; model: string | null; userAgent: string | null; status: string; lastSeenAt: Date; createdAt: Date; wipeRequestedAt: Date | null; wipedAt: Date | null;
  /** How it last signed in (null: not known, before this was recorded), and the app password's name while it exists. */
  signedInWith: "app_password" | "password" | null; appPasswordName: string | null;
};

export async function listDevices(userId: string): Promise<EasDeviceInfo[]> {
  const D = schema.easDevices, A = schema.appPasswords;
  const rows = await getDb().select({ d: D, appPasswordName: A.name }).from(D).leftJoin(A, and(eq(A.id, D.appPasswordId), eq(A.userId, D.userId)))
    .where(eq(D.userId, userId)).orderBy(sql`${D.lastSeenAt} desc`);
  return rows.map(({ d: r, appPasswordName }) => ({
    deviceId: r.deviceId, deviceType: r.deviceType, userAgent: r.userAgent, status: r.status, lastSeenAt: r.lastSeenAt, createdAt: r.createdAt,
    model: r.info.FriendlyName || r.info.Model || null, wipeRequestedAt: r.wipeRequestedAt, wipedAt: r.wipedAt,
    signedInWith: r.signedInWith ?? null, appPasswordName: appPasswordName ?? null,
  }));
}

/**
 * Other web processes hear of a device being removed, blocked or wiped (deviceAction publishes it): a Ping or Sync
 * of the device waiting there ends at once, and a removed device is forgotten from the known-devices memo.
 */
let watchingDevices = false;
function watchDeviceActions() {
  if (watchingDevices) return;
  watchingDevices = true;
  subscribe((ev: StampedEvent) => {
    if (ev.type !== "eas.device") return;
    const slot = `${ev.userId}:${ev.deviceId}`;
    if (ev.action === "remove") knownDevices.delete(slot);
    liveWaits.get(slot)?.();
  }).catch((e: unknown) => { watchingDevices = false; console.warn("[eas] listening for device actions failed", e); });
}

/**
 * remove: forget the device and its sync state (it starts over if it connects again, unless blocked first);
 * block: refuse it; wipe: on its next connection it is told to erase itself, then refused.
 */
export async function deviceAction(userId: string, deviceId: string, action: "remove" | "block" | "wipe", actorUserId: string): Promise<{ revokedAppPassword: boolean; accountPassword: boolean }> {
  const db = getDb();
  const where = and(eq(schema.easDevices.userId, userId), eq(schema.easDevices.deviceId, deviceId));
  const device = await db.query.easDevices.findFirst({ where, columns: { deviceId: true, appPasswordId: true, signedInWith: true } });
  if (!device) throw new AppError("not_found", "Device not found");
  if (action === "remove") {
    await db.transaction(async (tx) => {
      const by = (t: typeof schema.easSyncStates | typeof schema.easItems | typeof schema.easClientIds) => and(eq(t.userId, userId), eq(t.deviceId, deviceId));
      await tx.delete(schema.easItems).where(by(schema.easItems));
      await tx.delete(schema.easClientIds).where(by(schema.easClientIds));
      await tx.delete(schema.easSyncStates).where(by(schema.easSyncStates));
      await tx.delete(schema.easDevices).where(where);
    });
  } else if (action === "block") {
    await db.update(schema.easDevices).set({ status: "blocked", policyKey: null, pendingPolicyKey: null, pendingPolicyKeyAt: null }).where(where);
  } else {
    await db.update(schema.easDevices).set({ status: "wipe_pending", wipeRequestedAt: new Date() }).where(where);
  }
  // The device id is the device's own choice: blocking only that id leaves its password working under another one.
  // Its app password is revoked with Block (with a wipe, once the device has confirmed it: until then it must still
  // sign in to hear of the wipe). Signed in with the account password: the person is told to change it (Devices.tsx).
  let revokedAppPassword = false;
  if (action === "block" && device.appPasswordId) revokedAppPassword = await revokeAppPassword(userId, device.appPasswordId).then(() => true, () => false);
  // A waiting Ping or Sync of the device ends now, in this process and (through the event) every other one.
  const slot = `${userId}:${deviceId}`;
  liveWaits.get(slot)?.();
  if (action === "remove") knownDevices.delete(slot);
  await publish({ type: "eas.device", userId, deviceId, action }).catch((e: unknown) => console.warn("[eas] announcing the device action failed", e));
  const { audit } = await import("../../platform/audit");
  const { membershipOf } = await import("../../auth/security-policy");
  await audit({ orgId: (await membershipOf(userId))?.orgId, actorUserId, action: `user.device_${action}`, targetType: "user", targetId: userId, meta: { deviceId, ...(revokedAppPassword ? { appPasswordRevoked: true } : {}) } });
  return { revokedAppPassword, accountPassword: device.signedInWith === "password" };
}

// ================================================================ folders

async function folderSync(ctx: Ctx, doc: WNode | null) {
  const key = keyOf(textOf(doc, "FolderHierarchy:SyncKey"));
  const base = key < 0 ? null : await folderStateAt(ctx, key);
  if (!base) return el("FolderHierarchy:FolderSync", [el("FolderHierarchy:Status", 9)]);
  const folders = await folderList(ctx.user);
  const now = Object.fromEntries(folders.map((f) => [f.serverId, folderVersion(f)]));
  const adds = folders.filter((f) => !(f.serverId in base.snapshot));
  const updates = folders.filter((f) => f.serverId in base.snapshot && base.snapshot[f.serverId] !== now[f.serverId]);
  const deletes = Object.keys(base.snapshot).filter((id) => !(id in now));
  const changed = adds.length + updates.length + deletes.length;
  const newKey = changed || key === 0 ? await saveFolderState(ctx, key, base.snapshot, now) : key;
  const node = (tag: string, f: EasFolder) => el(tag, [el("FolderHierarchy:ServerId", f.serverId), el("FolderHierarchy:ParentId", f.parentId), el("FolderHierarchy:DisplayName", f.displayName), el("FolderHierarchy:Type", f.type)]);
  return el("FolderHierarchy:FolderSync", [
    el("FolderHierarchy:Status", 1), el("FolderHierarchy:SyncKey", newKey),
    el("FolderHierarchy:Changes", [
      el("FolderHierarchy:Count", changed),
      ...updates.map((f) => node("FolderHierarchy:Update", f)),
      ...deletes.map((id) => el("FolderHierarchy:Delete", [el("FolderHierarchy:ServerId", id)])),
      ...adds.map((f) => node("FolderHierarchy:Add", f)),
    ]),
  ]);
}

async function folderChange(ctx: Ctx, cmd: "FolderCreate" | "FolderUpdate" | "FolderDelete", doc: WNode | null) {
  const tag = `FolderHierarchy:${cmd}`;
  const key = keyOf(textOf(doc, "FolderHierarchy:SyncKey"));
  const base = key < 0 ? null : await folderStateAt(ctx, key);
  if (!base) return el(tag, [el("FolderHierarchy:Status", 9)]);
  const folders = await folderList(ctx.user);
  const parentOf = (p: string | undefined) => { const f = folders.find((x) => x.serverId === p && x.kind === "mail"); return f && f.type === 12 ? f.id : null; };
  let serverId: string | undefined;
  try {
    if (cmd === "FolderCreate") {
      const type = Number(textOf(doc, "FolderHierarchy:Type") ?? 12);
      if (type !== 12 && type !== 1) return el(tag, [el("FolderHierarchy:Status", 10)]);
      const f = await createFolder(ctx.user.mailboxId, textOf(doc, "FolderHierarchy:DisplayName") ?? "", parentOf(textOf(doc, "FolderHierarchy:ParentId")));
      serverId = f.id;
    } else {
      const target = folders.find((f) => f.serverId === textOf(doc, "FolderHierarchy:ServerId"));
      if (!target) return el(tag, [el("FolderHierarchy:Status", 4)]);
      if (target.kind !== "mail" || target.type !== 12) return el(tag, [el("FolderHierarchy:Status", 2)]);
      if (cmd === "FolderUpdate") await updateFolder(ctx.user.mailboxId, target.id!, { name: textOf(doc, "FolderHierarchy:DisplayName") ?? target.displayName, parentId: parentOf(textOf(doc, "FolderHierarchy:ParentId")) });
      else await deleteFolder(ctx.user.mailboxId, target.id!);
    }
  } catch (e) {
    return el(tag, [el("FolderHierarchy:Status", e instanceof AppError && e.code === "conflict" ? 2 : 6)]);
  }
  // The device made this change itself: its next FolderSync shouldn't send it back.
  const now = Object.fromEntries((await folderList(ctx.user)).map((f) => [f.serverId, folderVersion(f)]));
  const snap = { ...base.snapshot };
  for (const [id, v] of Object.entries(now)) if (id === serverId || id === textOf(doc, "FolderHierarchy:ServerId")) snap[id] = v;
  if (cmd === "FolderDelete") delete snap[textOf(doc, "FolderHierarchy:ServerId")!];
  const newKey = await saveFolderState(ctx, key, base.snapshot, snap);
  return el(tag, [el("FolderHierarchy:Status", 1), el("FolderHierarchy:SyncKey", newKey), serverId ? el("FolderHierarchy:ServerId", serverId) : null]);
}

// ================================================================ Sync

/**
 * Each device's last Sync, for an empty Sync (which repeats it, MS-ASCMD 2.2.2.20): only the collections' ids,
 * keys and options and the request's window and wait, never the items the device sent; kept for an hour.
 */
const SYNC_COLLECTION_TAGS = new Set(["AirSync:SyncKey", "AirSync:CollectionId", "AirSync:GetChanges", "AirSync:WindowSize", "AirSync:DeletesAsMoves", "AirSync:Options"]);
const SYNC_TOP_TAGS = new Set(["AirSync:WindowSize", "AirSync:Wait", "AirSync:HeartbeatInterval"]);
const LAST_SYNC_TTL_MS = 60 * 60_000;
const lastSync = new Map<string, { at: number; doc: WNode }>();
function rememberSync(cacheKey: string, doc: WNode) {
  const cols = kids(child(doc, "AirSync:Collections"), "AirSync:Collection").map((c) => ({ tag: c.tag, children: (c.children ?? []).filter((x) => SYNC_COLLECTION_TAGS.has(x.tag)) }));
  const slim: WNode = { tag: doc.tag, children: [...(doc.children ?? []).filter((x) => SYNC_TOP_TAGS.has(x.tag)), { tag: "AirSync:Collections", children: cols }] };
  lastSync.delete(cacheKey);
  lastSync.set(cacheKey, { at: Date.now(), doc: slim });
  if (lastSync.size > 5000) lastSync.delete(lastSync.keys().next().value!);
}

function optionsOf(n: WNode | undefined): ItemOptions & { filterType: number } {
  const o = child(n, "AirSync:Options");
  const prefs: BodyPref[] = kids(o, "AirSyncBase:BodyPreference").map((p) => ({ type: Number(textOf(p, "AirSyncBase:Type") ?? 1), truncation: textOf(p, "AirSyncBase:TruncationSize") ? Number(textOf(p, "AirSyncBase:TruncationSize")) : null }));
  return { bodyPrefs: prefs, mimeSupport: Number(textOf(o, "AirSync:MIMESupport") ?? 0), filterType: Number(textOf(o, "AirSync:FilterType") ?? 0) };
}

/** A description a device sends back that is only the start of the saved one (the truncated copy it got) keeps the saved one. */
function untruncated(saved: string, sent: string | undefined): string {
  if (sent === undefined) return saved;
  const a = saved.replace(/\r\n?/g, "\n"), b = sent.replace(/\r\n?/g, "\n");
  return a.length > b.length && a.startsWith(b) ? saved : sent;
}

type Round = { collectionId: string; newKey: number };

/**
 * A device's Calendar:Exceptions for a repeating event: a deleted date leaves the series; a changed one becomes its
 * own event (detachOccurrence, as on the web). Dates already out of the series (deleted or detached before; the
 * device sends them again with every change) are skipped. True when a date was detached (or refused): the device
 * still holds it as a changed date of the series, so the series must go back to it (with that date deleted)
 * beside the new event.
 */
async function applyExceptions(userId: string, f: EasFolder, id: string, exceptions: EventException[]): Promise<boolean> {
  let resend = false;
  for (const x of exceptions) {
    const ev = await getDb().query.events.findFirst({ where: and(eq(schema.events.id, id), eq(schema.events.calendarId, f.id!)) });
    if (!ev?.rrule) break;
    if (ev.exdates.some((d) => new Date(d).getTime() === x.occurrence.getTime())) continue;
    const c = x.changes;
    if (!x.deleted && !Object.keys(c).length) continue;
    try {
      if (x.deleted) await deleteEvent(userId, id, x.occurrence.toISOString());
      else {
        const start = c.startsAt ?? x.occurrence;
        await detachOccurrence(userId, id, x.occurrence.toISOString(), {
          calendarId: ev.calendarId, title: c.title ?? ev.title, description: untruncated(ev.description, c.description), location: c.location ?? ev.location,
          startsAt: start, endsAt: c.endsAt ?? new Date(start.getTime() + (ev.endsAt.getTime() - ev.startsAt.getTime())), allDay: c.allDay ?? ev.allDay,
          timezone: ev.timezone, rrule: null, reminderMinutes: c.reminderMinutes !== undefined ? c.reminderMinutes : ev.reminderMinutes,
          attendees: ev.attendees, showAs: (c.showAs ?? ev.showAs) as "free" | "busy" | "out_of_office",
        });
        resend = true;
      }
    } catch (e) {
      // Refused (e.g. an invitation's dates are the organizer's): the device gets the series back as it is.
      if (!(e instanceof AppError)) console.error("[eas] calendar exception failed", e);
      resend = true;
    }
  }
  return resend;
}

async function applyClientCommand(ctx: Ctx, f: EasFolder, cmd: WNode, deletesAsMoves: boolean, round: Round): Promise<{ id?: string; response?: WNode; removed?: boolean; resend?: boolean }> {
  const u = ctx.user;
  const serverId = textOf(cmd, "AirSync:ServerId");
  const data = child(cmd, "AirSync:ApplicationData");
  const status = (tag: string, s: number, extra: (WNode | null)[] = []) => el(tag, [...extra, el("AirSync:Status", s)]);
  try {
    if (cmd.tag === "AirSync:Fetch") return {};
    if (cmd.tag === "AirSync:Change") {
      if (!serverId) return {};
      if (f.kind === "mail") {
        const c = mailChange(data);
        if (c.read !== undefined) await applyAction(u.mailboxId, [serverId], { op: c.read ? "mark_read" : "mark_unread" }, u);
        if (c.flagged !== undefined) await applyAction(u.mailboxId, [serverId], { op: "flag", flag: c.flagged ? "important" : "none" }, u);
      } else if (f.kind === "contacts") {
        const C = schema.contacts;
        const existing = /^[0-9a-f-]{36}$/i.test(serverId) ? await getDb().query.contacts.findFirst({ where: and(eq(C.id, serverId), eq(C.ownerUserId, u.userId)) }) : undefined;
        if (!existing) return { response: status("AirSync:Change", 8, [el("AirSync:ServerId", serverId)]) };
        // Merged: what the phone can't hold (more addresses and numbers, the full notes) is kept.
        await getDb().update(C).set({ ...contactChangeFromData(data, existing), updatedAt: new Date() }).where(eq(C.id, existing.id));
      } else {
        const existing = /^[0-9a-f-]{36}$/i.test(serverId) ? await getDb().query.events.findFirst({ where: and(eq(schema.events.id, serverId), eq(schema.events.calendarId, f.id!)) }) : undefined;
        if (!existing) return { response: status("AirSync:Change", 8, [el("AirSync:ServerId", serverId)]) };
        const v = eventFromData(data, existing.timezone);
        const startsAt = v.startsAt ?? existing.startsAt;
        // A rule the device was never given (easCanRepeat) can't come back from it: kept, whatever it sends (a phone
        // may still hold an approximation sent before). One it sends back giving the same dates (written its own
        // way, e.g. "FREQ=WEEKLY;BYDAY=TU" for "FREQ=WEEKLY") keeps the stored text too.
        const kept = Boolean(existing.rrule && !easCanRepeat(existing.rrule, existing));
        const rrule = kept ? existing.rrule
          : v.rrule && existing.rrule && sameRecurrence(existing.rrule, v.rrule, startsAt, occurrenceZone({ allDay: v.allDay, timezone: v.timezone })) ? existing.rrule
          : v.rrule;
        await updateEvent(u.userId, serverId, {
          calendarId: f.id!, title: v.title, description: untruncated(existing.description, v.description), location: child(data, "Calendar:Location") ? v.location : existing.location,
          startsAt, endsAt: v.endsAt ?? existing.endsAt,
          allDay: v.allDay, timezone: v.timezone, reminderMinutes: v.reminderMinutes, attendees: existing.attendees, showAs: v.showAs, rrule,
        });
        if (await applyExceptions(u.userId, f, serverId, v.exceptions)) return { id: serverId, resend: true };
        // The device sent a rule of its own that wasn't kept: it gets the event back as the server has it.
        if (kept && v.rrule) return { id: serverId, resend: true };
      }
      return { id: serverId };
    }
    if (cmd.tag === "AirSync:Delete") {
      if (!serverId) return {};
      if (f.kind === "mail") {
        const inTrash = f.type === 4;
        await applyAction(u.mailboxId, [serverId], deletesAsMoves && !inTrash ? { op: "trash" } : inTrash ? { op: "delete_forever" } : { op: "trash" }, u);
      } else if (f.kind === "contacts") {
        await getDb().update(schema.contacts).set({ deletedAt: new Date() }).where(and(eq(schema.contacts.id, serverId), eq(schema.contacts.ownerUserId, u.userId)));
      } else await deleteEvent(u.userId, serverId, null);
      return { id: serverId, removed: true };
    }
    if (cmd.tag === "AirSync:Add") {
      const clientId = (textOf(cmd, "AirSync:ClientId") ?? "").slice(0, 200);
      if (f.kind === "mail") return { response: status("AirSync:Add", 6, [el("AirSync:ClientId", clientId)]) };
      const added = (id: string) => ({ id, response: status("AirSync:Add", 1, [el("AirSync:ClientId", clientId), el("AirSync:ServerId", id)]) });
      const K = schema.easClientIds;
      // The device repeats a round whose answer it never got: the same answer again, not a second copy.
      if (clientId) {
        const done = await getDb().query.easClientIds.findFirst({ where: and(eq(K.userId, u.userId), eq(K.deviceId, ctx.deviceId), eq(K.collectionId, round.collectionId), eq(K.clientId, clientId), eq(K.syncKey, round.newKey)) });
        if (done && (await loadItems(u, f, [done.serverId])).has(done.serverId)) return added(done.serverId);
      }
      let id: string, resend = false;
      if (f.kind === "contacts") {
        const [row] = await getDb().insert(schema.contacts).values({ ...contactFromData(data), orgId: u.orgId, ownerUserId: u.userId }).returning({ id: schema.contacts.id });
        id = row!.id;
      } else {
        const v = eventFromData(data);
        if (!v.startsAt || !v.endsAt) return { response: status("AirSync:Add", 6, [el("AirSync:ClientId", clientId)]) };
        const e = await createEvent(u.userId, {
          calendarId: f.id!, title: v.title, description: v.description ?? "", location: v.location, startsAt: v.startsAt, endsAt: v.endsAt,
          allDay: v.allDay, timezone: v.timezone, rrule: v.rrule, reminderMinutes: v.reminderMinutes, attendees: v.attendees, showAs: v.showAs,
        });
        id = e.id;
        resend = await applyExceptions(u.userId, f, id, v.exceptions);
      }
      if (clientId) {
        await getDb().insert(K).values({ userId: u.userId, deviceId: ctx.deviceId, collectionId: round.collectionId, clientId, serverId: id, syncKey: round.newKey })
          .onConflictDoUpdate({ target: [K.userId, K.deviceId, K.collectionId, K.clientId], set: { serverId: id, syncKey: round.newKey, createdAt: new Date() } });
      }
      return { ...added(id), resend };
    }
  } catch (e) {
    if (!(e instanceof AppError)) console.error("[eas] client change failed", e);
    const tag = cmd.tag;
    return { response: status(tag, e instanceof AppError && e.code === "not_found" ? 8 : 6, [tag === "AirSync:Add" ? el("AirSync:ClientId", textOf(cmd, "AirSync:ClientId") ?? "") : opt("AirSync:ServerId", serverId)]) };
  }
  return {};
}

async function syncCollection(ctx: Ctx, col: WNode, folders: EasFolder[], defaultWindow: number): Promise<WNode> {
  const collectionId = textOf(col, "AirSync:CollectionId") ?? "";
  const key = keyOf(textOf(col, "AirSync:SyncKey"));
  const head = (k: number | string, s: number) => [el("AirSync:SyncKey", k), el("AirSync:CollectionId", collectionId), el("AirSync:Status", s)];
  const f = folders.find((x) => x.serverId === collectionId);
  if (!f) return el("AirSync:Collection", head(key < 0 ? 0 : key, 8));
  const o = optionsOf(col);
  // First sync: a new key, nothing else (the device asks again for the items).
  if (key === 0) return el("AirSync:Collection", head(await resetCollection(ctx, collectionId, child(col, "AirSync:Options") ? o.filterType : 0), 1));
  const meta = key < 0 ? undefined : await stateRow(ctx, collectionId);
  // The key before the current one: the device never got the last answer and asks again.
  const repeating = Boolean(meta && meta.syncKey !== key && meta.prevSyncKey === key);
  if (!meta || (meta.syncKey !== key && !repeating)) return el("AirSync:Collection", head(0, 3));
  await restoreCollection(ctx, collectionId, key, repeating);
  const filterType = child(col, "AirSync:Options") ? o.filterType : meta.filterType;
  const newKey = key + 1;
  const deletesAsMoves = textOf(col, "AirSync:DeletesAsMoves") !== "0";
  const responses: WNode[] = [];
  const touched = new Set<string>(), removed = new Set<string>(), resend = new Set<string>();
  const commands = child(col, "AirSync:Commands")?.children ?? [];
  for (const c of commands) {
    const r = await applyClientCommand(ctx, f, c, deletesAsMoves, { collectionId, newKey });
    if (r.response) responses.push(r.response);
    if (r.id) (r.removed ? removed : touched).add(r.id);
    if (r.id && r.resend) resend.add(r.id);
  }
  // Fetch: full items the device asks for.
  const fetchIds = commands.filter((c) => c.tag === "AirSync:Fetch").map((c) => textOf(c, "AirSync:ServerId")!).filter(Boolean);
  if (fetchIds.length) {
    const rows = await loadItems(ctx.user, f, fetchIds);
    for (const id of fetchIds) {
      const row = rows.get(id);
      responses.push(el("AirSync:Fetch", row ? [el("AirSync:ServerId", id), el("AirSync:Status", 1), el("AirSync:ApplicationData", await itemData(ctx.user, f, row, { ...o, bodyPrefs: o.bodyPrefs }))] : [el("AirSync:ServerId", id), el("AirSync:Status", 8)]));
    }
  }

  // What the device changed itself is recorded as it now is, so it isn't sent back.
  const own = [...touched].filter((id) => !removed.has(id));
  const ownRows = own.length ? (await getDb().execute(sql`select item_id, version from (${currentItemsSql(ctx.user, f, filterType)}) c
    where item_id in (select jsonb_array_elements_text(${JSON.stringify(own)}::jsonb))`)).rows as { item_id: string; version: string }[] : [];
  await writeItems(ctx, collectionId, newKey, [...ownRows.map((r) => ({ id: r.item_id, v: r.version })), ...[...removed].map((id) => ({ id, v: null }))]);

  const getChanges = textOf(col, "AirSync:GetChanges") !== "0";
  const window = Math.min(512, Math.max(1, Number(textOf(col, "AirSync:WindowSize") ?? defaultWindow) || defaultWindow));
  const out: WNode[] = [];
  let more = false;
  if (getChanges) {
    // Only this window's changes leave the database: deletes, then changes, then adds (newest mail first).
    const { rows } = await getDb().execute(sql`select id, v, kind from (${diffSql(ctx, f, filterType, newKey)}) d order by kind, ord nulls first, id limit ${window + 1}`);
    const queue = rows as { id: string; v: string | null; kind: number }[];
    more = queue.length > window;
    const batch = queue.slice(0, window);
    const loaded = await loadItems(ctx.user, f, batch.filter((r) => r.kind !== 0).map((r) => r.id));
    const sent: { id: string; v: string | null }[] = [];
    for (const r of batch) {
      if (r.kind === 0) { out.push(el(deletesAsMoves || f.kind !== "mail" ? "AirSync:Delete" : "AirSync:SoftDelete", [el("AirSync:ServerId", r.id)])); sent.push({ id: r.id, v: null }); continue; }
      const row = loaded.get(r.id);
      if (!row) continue;
      if (r.kind === 1 && f.kind === "mail") {
        // A message's read and flag state is all that changes.
        const m = row as typeof schema.messages.$inferSelect;
        out.push(el("AirSync:Change", [el("AirSync:ServerId", r.id), el("AirSync:ApplicationData", [el("Email:Read", m.isRead ? 1 : 0), el("Email:Flag", m.flag !== "none" ? [el("Email:FlagStatus", 2), el("Email:FlagType", "Flag for follow up")] : [])])]));
      } else out.push(el(r.kind === 1 ? "AirSync:Change" : "AirSync:Add", [el("AirSync:ServerId", r.id), el("AirSync:ApplicationData", await itemData(ctx.user, f, row, o))]));
      sent.push({ id: r.id, v: r.v });
    }
    await writeItems(ctx, collectionId, newKey, sent);
  }
  // Items the device changed that it must get back (a date it changed became its own event): marked out of date
  // once this round's changes were picked (the device learns a new ServerId only from this answer), so the next
  // round sends them.
  await writeItems(ctx, collectionId, newKey, [...resend].filter((id) => !removed.has(id)).map((id) => ({ id, v: "0" })));
  const changed = out.length > 0 || touched.size > 0 || removed.size > 0 || filterType !== meta.filterType;
  if (changed) await commitCollection(ctx, collectionId, key, newKey, filterType);
  return el("AirSync:Collection", [
    ...head(changed ? newKey : key, 1), more ? el("AirSync:MoreAvailable") : null,
    out.length ? el("AirSync:Commands", out) : null, responses.length ? el("AirSync:Responses", responses) : null,
  ]);
}

/**
 * Sync. With Wait (minutes) or HeartbeatInterval (seconds) and nothing to send, it waits like a Ping for a change
 * in its collections, then answers with it, or with an empty answer when the time is up.
 */
async function sync(ctx: Ctx, doc: WNode | null): Promise<WNode | null> {
  const cacheKey = `${ctx.user.userId}:${ctx.deviceId}`;
  // An empty Sync repeats the last one (MS-ASCMD 2.2.2.20).
  if (!doc) {
    const prev = lastSync.get(cacheKey);
    if (!prev || Date.now() - prev.at > LAST_SYNC_TTL_MS) return el("AirSync:Sync", [el("AirSync:Status", 13)]);
    doc = prev.doc;
  }
  let waitSeconds = 0;
  const waitMin = textOf(doc, "AirSync:Wait"), heartbeat = textOf(doc, "AirSync:HeartbeatInterval");
  if (waitMin !== undefined) {
    const n = Number(waitMin);
    if (!(n >= 1 && n <= 59)) return el("AirSync:Sync", [el("AirSync:Status", 14), el("AirSync:Limit", n < 1 ? 1 : 59)]);
    waitSeconds = n * 60;
  } else if (heartbeat !== undefined) {
    const n = Number(heartbeat);
    if (!(n >= pingTiming.min && n <= pingTiming.max)) return el("AirSync:Sync", [el("AirSync:Status", 14), el("AirSync:Limit", n < pingTiming.min ? pingTiming.min : pingTiming.max)]);
    waitSeconds = n;
  }
  if (waitSeconds) endOlderWait(ctx);
  const cols = kids(child(doc, "AirSync:Collections"), "AirSync:Collection");
  const folders = await folderList(ctx.user);
  const defaultWindow = Number(textOf(doc, "AirSync:WindowSize") ?? 100) || 100;
  const round = async () => {
    const results: WNode[] = [];
    let quiet = true;
    for (const col of cols) {
      const asked = textOf(col, "AirSync:SyncKey");
      const res = await syncCollection(ctx, col, folders, defaultWindow);
      results.push(res);
      // Later empty Syncs continue from the key just handed out.
      const sent = textOf(res, "AirSync:SyncKey");
      if (sent) col.children = col.children?.map((c) => (c.tag === "AirSync:SyncKey" ? { ...c, text: sent } : c));
      if (sent !== asked || textOf(res, "AirSync:Status") !== "1" || child(res, "AirSync:Commands") || child(res, "AirSync:Responses") || child(res, "AirSync:MoreAvailable")) quiet = false;
    }
    return { results, quiet };
  };
  let r = await round();
  if (waitSeconds && r.quiet) {
    const watched = cols.map((c) => folders.find((f) => f.serverId === textOf(c, "AirSync:CollectionId"))).filter((f): f is EasFolder => Boolean(f));
    const how = await waitForChange(ctx, waitSeconds, async () => {
      for (const f of watched) if ((await hasPending(ctx, f)) !== false) return true;
      return false;
    });
    if (how === "revoked") throw new SignInRevoked();
    if (how !== "changed") { rememberSync(cacheKey, doc); return null; }
    // The device's own commands were applied in the first round.
    for (const col of cols) col.children = col.children?.filter((x) => x.tag !== "AirSync:Commands");
    r = await round();
  }
  rememberSync(cacheKey, doc);
  return el("AirSync:Sync", [el("AirSync:Collections", r.results)]);
}

// ================================================================ GetItemEstimate and Ping

async function estimate(ctx: Ctx, doc: WNode | null) {
  const folders = await folderList(ctx.user);
  const out: WNode[] = [];
  for (const c of kids(child(doc, "GetItemEstimate:Collections"), "GetItemEstimate:Collection")) {
    const id = textOf(c, "GetItemEstimate:CollectionId") ?? textOf(c, "AirSync:CollectionId") ?? "";
    const f = folders.find((x) => x.serverId === id);
    const n = f ? await pendingCount(ctx, f) : null;
    out.push(el("GetItemEstimate:Response", n === null
      ? [el("GetItemEstimate:Status", f ? 4 : 2)]
      : [el("GetItemEstimate:Status", 1), el("GetItemEstimate:Collection", [el("GetItemEstimate:CollectionId", id), el("GetItemEstimate:Estimate", n)])]));
  }
  return el("GetItemEstimate:GetItemEstimate", out);
}

/**
 * Waiting Pings and Syncs, one per device: a newer one from the same device ends the older (it answers "nothing
 * changed"), as does the device hanging up (the request's abort signal).
 */
const liveWaits = new Map<string, () => void>();
/** The same waits by person (slots in the order they started), so a new wait doesn't scan everyone's. */
const waitsByUser = new Map<string, Set<string>>();
function addWait(userId: string, slot: string, end: () => void) {
  liveWaits.set(slot, end);
  let set = waitsByUser.get(userId);
  if (!set) waitsByUser.set(userId, (set = new Set()));
  set.delete(slot); set.add(slot);
}
function dropWait(userId: string, slot: string, end: () => void) {
  if (liveWaits.get(slot) !== end) return;
  liveWaits.delete(slot);
  const set = waitsByUser.get(userId);
  set?.delete(slot);
  if (set && !set.size) waitsByUser.delete(userId);
}
const waitSlot = (ctx: Ctx) => `${ctx.user.userId}:${ctx.deviceId}`;
function endOlderWait(ctx: Ctx) { liveWaits.get(waitSlot(ctx))?.(); }
/** Most devices one person may use at once (seen in the last 30 days); older ones don't count. */
export const MAX_DEVICES_PER_USER = 30;
/**
 * Most waits one person may have open at once (all devices together); a new one ends their oldest. The same as the
 * device limit: each device holds at most one wait, so no device's wait is ever ended by another's (a lower cap
 * made the devices end each other's Pings in turn, each re-Pinging at once: an endless storm).
 */
export const MAX_WAITS_PER_USER = MAX_DEVICES_PER_USER;
function endOldestWaitsOver(userId: string, max: number) {
  const mine = [...(waitsByUser.get(userId) ?? [])]; // in the order they started
  for (const k of mine.slice(0, Math.max(0, mine.length - max + 1))) liveWaits.get(k)?.();
}

/** Devices already seen (a bounded memo): the common case skips both device lookups on every request. */
const knownDevices = new Set<string>();
async function knownDevice(userId: string, deviceId: string) {
  const key = `${userId}:${deviceId}`;
  if (knownDevices.has(key)) return true;
  const known = Boolean(await getDb().query.easDevices.findFirst({ where: and(eq(schema.easDevices.userId, userId), eq(schema.easDevices.deviceId, deviceId)), columns: { deviceId: true } }));
  if (known) { if (knownDevices.size >= 50_000) knownDevices.clear(); knownDevices.add(key); }
  return known;
}
async function devicesInUse(userId: string): Promise<number> {
  const { rows } = await getDb().execute(sql`select count(*)::int as n from eas_devices where user_id = ${userId} and last_seen_at > now() - interval '30 days'`);
  return Number((rows[0] as { n: number } | undefined)?.n ?? 0);
}

/**
 * Waits up to `seconds` for `check` to find a change. It looks when the person's mailbox announces a change
 * (several announcements within debounceMs give one look) and every pollMs (contacts and calendars don't
 * announce), checks the sign-in every revalidateMs, and stops when the device hangs up or waits again.
 */
async function waitForChange(ctx: Ctx, seconds: number, check: () => Promise<boolean>): Promise<"changed" | "timeout" | "ended" | "revoked"> {
  const slot = waitSlot(ctx);
  liveWaits.get(slot)?.();
  endOldestWaitsOver(ctx.user.userId, MAX_WAITS_PER_USER);
  let ended = false, woken = false;
  let wake: (() => void) | null = null;
  const poke = () => { woken = true; const w = wake; wake = null; w?.(); };
  // Leaves the list of waits at once, so the per-person count is right before this wait's own cleanup has run.
  const end = () => { ended = true; dropWait(ctx.user.userId, slot, end); poke(); };
  addWait(ctx.user.userId, slot, end);
  ctx.signal?.addEventListener("abort", end);
  let debounce: ReturnType<typeof setTimeout> | null = null;
  const unsub = await subscribe((ev) => {
    if (!("mailboxId" in ev) || ev.mailboxId !== ctx.user.mailboxId || debounce) return;
    debounce = setTimeout(() => { debounce = null; poke(); }, pingTiming.debounceMs);
  });
  const deadline = Date.now() + seconds * 1000;
  let recheckAt = Date.now() + pingTiming.revalidateMs;
  try {
    if (ctx.signal?.aborted) return "ended";
    for (;;) {
      if (ended) return "ended";
      const now = Date.now();
      if (now >= deadline) return "timeout";
      if (!woken) {
        const ms = Math.max(0, Math.min(pingTiming.pollMs, deadline - now, recheckAt - now));
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => { wake = null; resolve(); }, ms);
          wake = () => { clearTimeout(t); resolve(); };
        });
      }
      woken = false;
      if (ended) return "ended";
      if (Date.now() >= recheckAt) {
        recheckAt = Date.now() + pingTiming.revalidateMs;
        if (!(await ctx.revalidate())) return "revoked";
      }
      if (Date.now() >= deadline) return "timeout";
      if (await check()) return "changed";
    }
  } finally {
    unsub();
    if (debounce) clearTimeout(debounce);
    ctx.signal?.removeEventListener("abort", end);
    dropWait(ctx.user.userId, slot, end);
  }
}

async function ping(ctx: Ctx, doc: WNode | null) {
  const device = await getDb().query.easDevices.findFirst({ where: and(eq(schema.easDevices.userId, ctx.user.userId), eq(schema.easDevices.deviceId, ctx.deviceId)) });
  const heartbeat = Number(textOf(doc, "Ping:HeartbeatInterval") ?? device?.lastPing?.heartbeat ?? 0);
  const ids = doc && child(doc, "Ping:Folders") ? kids(child(doc, "Ping:Folders"), "Ping:Folder").map((f) => textOf(f, "Ping:Id") ?? "") : device?.lastPing?.folders ?? [];
  if (!ids.length || !heartbeat) return el("Ping:Ping", [el("Ping:Status", 3)]);
  if (heartbeat < pingTiming.min || heartbeat > pingTiming.max) return el("Ping:Ping", [el("Ping:Status", 5), el("Ping:HeartbeatInterval", heartbeat < pingTiming.min ? pingTiming.min : pingTiming.max)]);
  if (ids.length > 300) return el("Ping:Ping", [el("Ping:Status", 6), el("Ping:MaxFolders", 300)]);
  // This Ping replaces any the device left waiting.
  endOlderWait(ctx);
  await getDb().update(schema.easDevices).set({ lastPing: { heartbeat, folders: ids } }).where(and(eq(schema.easDevices.userId, ctx.user.userId), eq(schema.easDevices.deviceId, ctx.deviceId)));

  const check = async (): Promise<WNode | null> => {
    const folders = await folderList(ctx.user);
    const fstate = await stateRow(ctx, "folders");
    if (!fstate || folders.some((f) => fstate.snapshot[f.serverId] !== folderVersion(f)) || Object.keys(fstate.snapshot).length !== folders.length) return el("Ping:Ping", [el("Ping:Status", 7)]);
    const changed: string[] = [];
    for (const id of ids) {
      const f = folders.find((x) => x.serverId === id);
      if (!f) return el("Ping:Ping", [el("Ping:Status", 7)]);
      if ((await hasPending(ctx, f)) !== false) changed.push(id);
    }
    return changed.length ? el("Ping:Ping", [el("Ping:Status", 2), el("Ping:Folders", changed.map((id) => el("Ping:Folder", id)))]) : null;
  };
  const first = await check();
  if (first) return first;
  const found: { answer: WNode | null } = { answer: null };
  const how = await waitForChange(ctx, heartbeat, async () => (found.answer = await check()) !== null);
  if (how === "revoked") throw new SignInRevoked();
  return how === "changed" && found.answer ? found.answer : el("Ping:Ping", [el("Ping:Status", 1)]);
}

// ================================================================ MoveItems, ItemOperations, attachments

async function moveItems(ctx: Ctx, doc: WNode | null) {
  const folders = await folderList(ctx.user);
  const out: WNode[] = [];
  for (const m of kids(doc, "Move:Move")) {
    const src = textOf(m, "Move:SrcMsgId") ?? "", dst = folders.find((f) => f.serverId === textOf(m, "Move:DstFldId") && f.kind === "mail");
    const res = (s: number) => el("Move:Response", [el("Move:SrcMsgId", src), el("Move:Status", s), s === 3 ? el("Move:DstMsgId", src) : null]);
    if (!dst) { out.push(res(2)); continue; }
    if (textOf(m, "Move:SrcFldId") === dst.serverId) { out.push(res(4)); continue; }
    try { await applyAction(ctx.user.mailboxId, [src], { op: "move", folderId: dst.id! }, ctx.user); }
    catch { out.push(res(1)); continue; }
    await recordMove(ctx, textOf(m, "Move:SrcFldId"), dst, src).catch((e) => console.error("[eas] move state", e));
    out.push(res(3));
  }
  return el("Move:MoveItems", out);
}

/**
 * The device moved the message itself (same ServerId, now in the destination): the device's sync states say so at
 * their current keys, so its next Sync neither adds it to the destination again nor deletes it from the source.
 */
async function recordMove(ctx: Ctx, srcCollection: string | undefined, dst: EasFolder, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return;
  const { rows } = await getDb().execute(sql`select imap_modseq::text as v from messages where id = ${id} and mailbox_id = ${ctx.user.mailboxId} and folder_id = ${dst.id}`);
  const v = (rows[0] as { v: string } | undefined)?.v;
  const to = await stateRow(ctx, dst.serverId);
  if (to && v) await writeItems(ctx, dst.serverId, to.syncKey, [{ id, v }]);
  const from = srcCollection && srcCollection !== dst.serverId ? await stateRow(ctx, srcCollection) : undefined;
  if (from && srcCollection) await writeItems(ctx, srcCollection, from.syncKey, [{ id, v: null }]);
}

async function attachment(ctx: Ctx, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const a = await getDb().query.attachments.findFirst({ where: and(eq(schema.attachments.id, id), eq(schema.attachments.mailboxId, ctx.user.mailboxId)) });
  if (!a || a.scanStatus === "infected") return null;
  return { a, body: await blobStore().get(a.blobKey) };
}

async function getAttachment(ctx: Ctx, name: string): Promise<EasResponse> {
  const r = await attachment(ctx, name);
  if (!r) return { status: 500, headers: BASE_HEADERS };
  return { status: 200, headers: { ...BASE_HEADERS, "Content-Type": r.a.contentType }, body: r.body };
}

async function itemOperations(ctx: Ctx, doc: WNode | null) {
  const out: WNode[] = [];
  const folders = await folderList(ctx.user);
  for (const op of doc?.children ?? []) {
    if (op.tag === "ItemOperations:Fetch") {
      const ref = textOf(op, "AirSyncBase:FileReference");
      if (ref) {
        const r = await attachment(ctx, ref);
        out.push(el("ItemOperations:Fetch", r
          ? [el("ItemOperations:Status", 1), el("AirSyncBase:FileReference", ref), el("ItemOperations:Properties", [el("AirSyncBase:ContentType", r.a.contentType), el("ItemOperations:Data", r.body.toString("base64"))])]
          : [el("ItemOperations:Status", 15), el("AirSyncBase:FileReference", ref)]));
        continue;
      }
      const colId = textOf(op, "AirSync:CollectionId") ?? "", id = textOf(op, "AirSync:ServerId") ?? "";
      const f = folders.find((x) => x.serverId === colId);
      const row = f ? (await loadItems(ctx.user, f, [id])).get(id) : undefined;
      const o = optionsOf({ tag: "x", children: [{ tag: "AirSync:Options", children: child(op, "ItemOperations:Options")?.children ?? [] }] });
      out.push(el("ItemOperations:Fetch", row && f
        ? [el("ItemOperations:Status", 1), el("AirSync:CollectionId", colId), el("AirSync:ServerId", id), el("AirSync:Class", f.kind === "mail" ? "Email" : f.kind === "contacts" ? "Contacts" : "Calendar"), el("ItemOperations:Properties", await itemData(ctx.user, f, row, o))]
        : [el("ItemOperations:Status", 6), el("AirSync:CollectionId", colId), el("AirSync:ServerId", id)]));
    } else if (op.tag === "ItemOperations:EmptyFolderContents") {
      const f = folders.find((x) => x.serverId === textOf(op, "AirSync:CollectionId") && x.kind === "mail");
      try {
        if (!f) throw new Error("no folder");
        await emptyFolder(ctx.user.mailboxId, f.id!, ctx.user);
        out.push(el("ItemOperations:EmptyFolderContents", [el("ItemOperations:Status", 1), el("AirSync:CollectionId", f.serverId)]));
      } catch { out.push(el("ItemOperations:EmptyFolderContents", [el("ItemOperations:Status", 3)])); }
    }
  }
  return el("ItemOperations:ItemOperations", [el("ItemOperations:Status", 1), el("ItemOperations:Response", out)]);
}

// ================================================================ sending

const addrs = (o: AddressObject | AddressObject[] | undefined) => (o ? (Array.isArray(o) ? o : [o]).flatMap((x) => x.value) : []).filter((v) => v.address).map((v) => ({ name: v.name || "", address: v.address!.toLowerCase() }));
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function compose(ctx: Ctx, cmd: "SendMail" | "SmartReply" | "SmartForward", doc: WNode | null, req: EasRequest, body: Buffer): Promise<EasResponse> {
  const tag = `ComposeMail:${cmd}`;
  const fail = (s: number) => wbxml(el(tag, [el("ComposeMail:Status", s)]));
  // 14.x sends WBXML; a raw message (12.x style, message/rfc822) is accepted too.
  const mime = doc ? bytesOf(doc, "ComposeMail:Mime") : /rfc822/i.test(req.headers.get("content-type") ?? "") ? body : undefined;
  if (!mime?.length) return fail(102);
  try {
    let raw = mime;
    const parsed = await simpleParser(mime);
    const from = addrs(parsed.from)[0]?.address ?? ctx.user.email;
    const rcpts = [...new Set([...addrs(parsed.to), ...addrs(parsed.cc), ...addrs(parsed.bcc)].map((a) => a.address))];
    if (cmd !== "SendMail") {
      const source = child(doc, "ComposeMail:Source");
      const itemId = textOf(source, "ComposeMail:ItemId") ?? ctx.params.ItemId ?? "";
      const original = /^[0-9a-f-]{36}$/i.test(itemId) ? await getDb().query.messages.findFirst({ where: and(eq(schema.messages.id, itemId), eq(schema.messages.mailboxId, ctx.user.mailboxId)) }) : undefined;
      if (!original) return fail(150);
      if (!child(doc, "ComposeMail:ReplaceMime")) raw = await withOriginal(cmd, parsed, original);
    }
    await submitRaw(ctx.user, from, rcpts, raw);
    // Marked replied / forwarded only once it is on its way (a refused send leaves the original as it was).
    if (cmd !== "SendMail") {
      const itemId = textOf(child(doc, "ComposeMail:Source"), "ComposeMail:ItemId") ?? ctx.params.ItemId ?? "";
      await getDb().update(schema.messages).set(cmd === "SmartReply" ? { isAnswered: true } : { isForwarded: true })
        .where(and(eq(schema.messages.id, itemId), eq(schema.messages.mailboxId, ctx.user.mailboxId)));
    }
    // Success is an empty answer (MS-ASCMD 2.2.2.17).
    return { status: 200, headers: BASE_HEADERS };
  } catch (e) {
    if (!(e instanceof AppError)) console.error("[eas] send failed", e);
    return fail(e instanceof AppError && e.code === "quota_exceeded" ? 113 : e instanceof AppError && e.code === "forbidden" ? 115 : 110);
  }
}

/** SmartReply / SmartForward: the device sends only what's new; the original is quoted (and its files forwarded) here. */
async function withOriginal(cmd: "SmartReply" | "SmartForward", p: ParsedMail, o: typeof schema.messages.$inferSelect) {
  const who = o.fromName ? `${o.fromName} <${o.fromAddress}>` : o.fromAddress ?? "";
  const when = (o.sentAt ?? o.receivedAt).toUTCString();
  const header = cmd === "SmartReply" ? `On ${when}, ${who} wrote:` : `---------- Forwarded message ----------\nFrom: ${who}\nDate: ${when}\nSubject: ${o.subject}`;
  const origText = o.textBody ?? "";
  const text = `${p.text ?? ""}\n\n${header}\n${cmd === "SmartReply" ? origText.split("\n").map((l) => `> ${l}`).join("\n") : origText}`;
  const newHtml = typeof p.html === "string" ? p.html : `<div>${esc(p.text ?? "").replace(/\n/g, "<br>")}</div>`;
  const quoted = o.htmlBody ?? `<div>${esc(origText).replace(/\n/g, "<br>")}</div>`;
  const html = `${newHtml}<br><div>${esc(header).replace(/\n/g, "<br>")}</div><blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${quoted}</blockquote>`;
  const files = cmd === "SmartForward" ? await getDb().select().from(schema.attachments).where(eq(schema.attachments.messageId, o.id)) : [];
  const fmt = (l: { name: string; address: string }[]) => l.map((a) => (a.name ? { name: a.name, address: a.address } : a.address));
  return composeMime({
    from: fmt(addrs(p.from))[0], to: fmt(addrs(p.to)), cc: fmt(addrs(p.cc)), bcc: fmt(addrs(p.bcc)), subject: p.subject ?? "", text, html,
    ...(cmd === "SmartReply" && o.messageIdHeader ? { inReplyTo: o.messageIdHeader, references: [...o.references, o.messageIdHeader].join(" ") } : {}),
    attachments: [
      ...p.attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType, cid: a.cid })),
      ...(await Promise.all(files.map(async (a) => ({ filename: a.filename, content: await blobStore().get(a.blobKey), contentType: a.contentType, cid: a.contentId ?? undefined })))),
    ],
  });
}

// ================================================================ Search, Settings, MeetingResponse

const MAX_SEARCH_START = 10_000, MAX_SEARCH_TOTAL = 10_000;

async function search(ctx: Ctx, doc: WNode | null) {
  const store = child(doc, "Search:Store");
  const name = (textOf(store, "Search:Name") ?? "").toLowerCase();
  const range = /^(\d+)-(\d+)$/.exec(textOf(child(store, "Search:Options"), "Search:Range") ?? "0-49");
  // At most 100 results a time, starting no further in than MAX_SEARCH_START.
  const lo = Math.min(Number(range?.[1] ?? 0), MAX_SEARCH_START), hi = Math.max(lo, Math.min(Number(range?.[2] ?? 49), lo + 99));
  const wrap = (results: WNode[], total: number) => el("Search:Search", [el("Search:Status", 1), el("Search:Response", [el("Search:Store", [
    el("Search:Status", 1), ...results, el("Search:Range", results.length ? `${lo}-${lo + results.length - 1}` : "0-0"), el("Search:Total", total),
  ])])]);
  if (name === "gal") {
    const q = `%${(textOf(store, "Search:Query") ?? "").replace(/[%_\\]/g, "")}%`;
    const people = await getDb().select({ name: schema.users.displayName, email: schema.mailboxes.address }).from(schema.orgMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
      .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.userId, schema.users.id), eq(schema.mailboxAccess.permission, "owner")))
      .innerJoin(schema.mailboxes, and(eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId), eq(schema.mailboxes.kind, "user"), isNull(schema.mailboxes.disabledAt)))
      .where(and(eq(schema.orgMembers.orgId, ctx.user.orgId), eq(schema.orgMembers.status, "active"), or(ilike(schema.users.displayName, q), ilike(sql`${schema.mailboxes.address}::text`, q)))).limit(500);
    const groups = await getDb().select({ name: schema.mailGroups.name, email: schema.mailGroups.address }).from(schema.mailGroups)
      .where(and(eq(schema.mailGroups.orgId, ctx.user.orgId), or(ilike(schema.mailGroups.name, q), ilike(sql`${schema.mailGroups.address}::text`, q)))).limit(200);
    const all = [...people, ...groups].sort((a, b) => a.name.localeCompare(b.name));
    return wrap(all.slice(lo, hi + 1).map((p) => {
      const [first, ...rest] = p.name.split(" ");
      return el("Search:Result", [el("Search:Properties", [el("GAL:DisplayName", p.name), el("GAL:EmailAddress", p.email), opt("GAL:FirstName", first), opt("GAL:LastName", rest.join(" "))])]);
    }), all.length);
  }
  if (name === "mailbox") {
    const and_ = child(child(store, "Search:Query"), "Search:And");
    const text = textOf(and_, "Search:FreeText") ?? "";
    const colId = textOf(and_, "AirSync:CollectionId");
    const folders = await folderList(ctx.user);
    const f = folders.find((x) => x.serverId === colId && x.kind === "mail");
    const M = schema.messages;
    const conds = await searchConditions(ctx.user.mailboxId, [{ kind: "text", value: text, negate: false }]);
    const mailIds = folders.filter((x) => x.kind === "mail").map((x) => x.id!);
    const where = and(eq(M.mailboxId, ctx.user.mailboxId), f ? eq(M.folderId, f.id!) : inArray(M.folderId, mailIds), ...conds);
    // The page's ids first (no bodies read for the rows skipped), then whole rows for just those (their bodies are sent).
    const page = await getDb().select({ id: M.id }).from(M).where(where).orderBy(sql`${M.receivedAt} desc`, M.id).offset(lo).limit(hi - lo + 1);
    const full = page.length ? new Map((await getDb().select().from(M).where(and(eq(M.mailboxId, ctx.user.mailboxId), inArray(M.id, page.map((p) => p.id))))).map((m) => [m.id, m])) : new Map();
    const [{ n: total }] = await getDb().select({ n: sql<number>`count(*)::int` }).from(getDb().select({ one: sql`1` }).from(M).where(where).limit(MAX_SEARCH_TOTAL).as("hits")) as [{ n: number }];
    const o = optionsOf({ tag: "x", children: [{ tag: "AirSync:Options", children: child(store, "Search:Options")?.children ?? [] }] });
    const results: WNode[] = [];
    for (const { id } of page) {
      const m = full.get(id);
      const folder = m && folders.find((x) => x.id === m.folderId);
      if (!m || !folder) continue;
      results.push(el("Search:Result", [el("AirSync:Class", "Email"), el("Search:LongId", `${folder.serverId}:${m.id}`), el("AirSync:CollectionId", folder.serverId), el("Search:Properties", await itemData(ctx.user, folder, m, o))]));
    }
    return wrap(results, total);
  }
  return el("Search:Search", [el("Search:Status", 1), el("Search:Response", [el("Search:Store", [el("Search:Status", 3)])])]);
}

async function saveDeviceInfo(ctx: Ctx, info: WNode | undefined) {
  const set = child(info, "Settings:Set");
  const v = Object.fromEntries((set?.children ?? []).filter((c) => c.text).map((c) => [c.tag.replace("Settings:", ""), c.text!.slice(0, 200)]));
  await getDb().update(schema.easDevices).set({ info: v }).where(and(eq(schema.easDevices.userId, ctx.user.userId), eq(schema.easDevices.deviceId, ctx.deviceId)));
}

async function settings(ctx: Ctx, doc: WNode | null) {
  const out: WNode[] = [el("Settings:Status", 1)];
  const V = schema.vacationResponders;
  for (const s of doc?.children ?? []) {
    if (s.tag === "Settings:DeviceInformation") { await saveDeviceInfo(ctx, s); out.push(el("Settings:DeviceInformation", [el("Settings:Status", 1)])); }
    else if (s.tag === "Settings:UserInformation") {
      const box = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, ctx.user.mailboxId), columns: { address: true } });
      const addresses = [box?.address ?? ctx.user.email];
      out.push(el("Settings:UserInformation", [el("Settings:Status", 1), el("Settings:Get", ctx.version === "14.0"
        ? [el("Settings:EmailAddresses", addresses.map((a) => el("Settings:SmtpAddress", a)))]
        : [el("Settings:Accounts", [el("Settings:Account", [el("Settings:UserDisplayName", ctx.user.displayName), el("Settings:EmailAddresses", [el("Settings:PrimarySmtpAddress", addresses[0]!), ...addresses.map((a) => el("Settings:SmtpAddress", a))])])])])]));
    } else if (s.tag === "Settings:Oof") {
      const set = child(s, "Settings:Set");
      // The vacation reply locked or hidden by the person's mail policy (mail/managed-settings.ts): access denied.
      if (set && (await managedFor(ctx.user.userId)).settings.autoReply !== "open") { out.push(el("Settings:Oof", [el("Settings:Status", 3)])); continue; }
      if (set) {
        const state = Number(textOf(set, "Settings:OofState") ?? 0);
        const msgs = kids(set, "Settings:OofMessage");
        const internal = msgs.find((m) => child(m, "Settings:AppliesToInternal"));
        const external = msgs.find((m) => child(m, "Settings:AppliesToExternalUnknown") || child(m, "Settings:AppliesToExternalKnown"));
        const v = {
          enabled: state !== 0, startsAt: state === 2 ? parseEasDate(textOf(set, "Settings:StartTime")) : null, endsAt: state === 2 ? parseEasDate(textOf(set, "Settings:EndTime")) : null,
          body: (textOf(internal, "Settings:ReplyMessage") ?? textOf(external, "Settings:ReplyMessage") ?? "").slice(0, 50_000),
          externalBody: external ? (textOf(external, "Settings:ReplyMessage") ?? "").slice(0, 50_000) : null,
          replyToExternal: external ? textOf(external, "Settings:Enabled") === "1" : true,
        };
        await getDb().insert(V).values({ mailboxId: ctx.user.mailboxId, subject: "Out of office", ...v }).onConflictDoUpdate({ target: V.mailboxId, set: { ...v, updatedAt: new Date() } });
        out.push(el("Settings:Oof", [el("Settings:Status", 1)]));
      } else {
        const r = await getDb().query.vacationResponders.findFirst({ where: eq(V.mailboxId, ctx.user.mailboxId) });
        const state = !r?.enabled ? 0 : r.startsAt || r.endsAt ? 2 : 1;
        const msg = (applies: string, body: string, on: boolean) => el("Settings:OofMessage", [el(applies), el("Settings:Enabled", on ? 1 : 0), el("Settings:ReplyMessage", body), el("Settings:BodyType", "Text")]);
        out.push(el("Settings:Oof", [el("Settings:Status", 1), el("Settings:Get", [
          el("Settings:OofState", state),
          state === 2 && r?.startsAt ? el("Settings:StartTime", r.startsAt.toISOString()) : null,
          state === 2 && r?.endsAt ? el("Settings:EndTime", r.endsAt.toISOString()) : null,
          msg("Settings:AppliesToInternal", r?.body ?? "", Boolean(r?.enabled && r.replyToOrg)),
          msg("Settings:AppliesToExternalKnown", r?.externalBody ?? r?.body ?? "", Boolean(r?.enabled && r.replyToExternal)),
          msg("Settings:AppliesToExternalUnknown", r?.externalBody ?? r?.body ?? "", Boolean(r?.enabled && r.replyToExternal)),
        ])]));
      }
    }
  }
  return el("Settings:Settings", out);
}

async function meetingResponse(ctx: Ctx, doc: WNode | null) {
  const folders = await folderList(ctx.user);
  const out: WNode[] = [];
  for (const r of kids(doc, "MeetingResponse:Request")) {
    const requestId = textOf(r, "MeetingResponse:RequestId") ?? "";
    const status = ({ 1: "accepted", 2: "tentative", 3: "declined" } as const)[Number(textOf(r, "MeetingResponse:UserResponse")) as 1 | 2 | 3];
    const f = folders.find((x) => x.serverId === textOf(r, "MeetingResponse:CollectionId"));
    try {
      if (!status || !f) throw new Error("bad request");
      let calendarId: string | undefined;
      if (f.kind === "calendar") await respondFromEvent(ctx.user.userId, requestId, status);
      else {
        const e = await rsvp(ctx.user.userId, ctx.user.mailboxId, requestId, status) as { id?: string } | undefined;
        calendarId = e?.id;
      }
      out.push(el("MeetingResponse:Result", [el("MeetingResponse:RequestId", requestId), el("MeetingResponse:Status", 1), opt("MeetingResponse:CalendarId", calendarId)]));
    } catch {
      out.push(el("MeetingResponse:Result", [el("MeetingResponse:RequestId", requestId), el("MeetingResponse:Status", 2)]));
    }
  }
  return el("MeetingResponse:MeetingResponse", out);
}

export { CONTACTS_ID };
