/**
 * Exchange ActiveSync (MS-ASCMD, protocol 14.0 / 14.1) at /Microsoft-Server-ActiveSync: the "Exchange" account
 * type of iPhone, Android and Outlook mobile. Mail, contacts and the person's own calendars sync both ways;
 * Ping pushes changes; mail is sent through the same checks as mail apps (access/submission.ts).
 *
 * Sign-in is HTTP Basic with the mail-app rules (an app password when two-factor is on; allowed with IMAP).
 * Each device keeps its own sync state (eas_sync_states): snapshots of item versions at its current sync key and
 * the one before, so an answer the device never got can be asked for again.
 */
import { createHash, randomInt } from "node:crypto";
import { and, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import { getDb, schema } from "../../db";
import { AppError } from "../../platform/errors";
import { blobStore } from "../../platform/storage";
import { subscribe } from "../../platform/realtime";
import { authenticateClient, ClientAuthError } from "../auth";
import { submitRaw } from "../submission";
import { composeMime } from "../../mail/system-send";
import { applyAction, createFolder, deleteFolder, emptyFolder, searchConditions, updateFolder } from "../../mail/mailbox-service";
import { createEvent, deleteEvent, respondFromEvent, rsvp, updateEvent } from "../../apps/calendar-service";
import { decode, encode, el, opt, child, kids, textOf, bytesOf, type WNode } from "./wbxml";
import {
  CONTACTS_ID, contactFromData, eventFromData, folderList, folderVersion, itemData, itemVersions, loadItems, mailChange, parseEasDate,
  type BodyPref, type EasFolder, type EasUser, type ItemOptions,
} from "./items";

export type EasRequest = { method: string; query: string; headers: { get(name: string): string | null }; body: Buffer; ip: string | null };
export type EasResponse = { status: number; headers: Record<string, string>; body?: Buffer };

const VERSIONS = "14.0,14.1";
const COMMANDS = "Sync,SendMail,SmartForward,SmartReply,GetAttachment,FolderSync,FolderCreate,FolderDelete,FolderUpdate,MoveItems,GetItemEstimate,MeetingResponse,Search,Settings,Ping,ItemOperations,Provision";
const WBXML = "application/vnd.ms-sync.wbxml";
const BASE_HEADERS = { "MS-Server-ActiveSync": "14.1", "Cache-Control": "private" };

// Tests shorten Ping's waits.
let pingTiming = { min: 60, max: 3540, pollMs: 30_000 };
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
  const b = Buffer.from(decodeURIComponent(s), "base64");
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

const authCache = new Map<string, { user: EasUser; until: number }>();
export function clearEasAuthCache() { authCache.clear(); }
async function signIn(authorization: string | null, ip: string | null): Promise<EasUser> {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(authorization ?? "");
  if (!m) throw new AppError("unauthenticated", "Sign in");
  const key = createHash("sha256").update(m[1]!).update("\0").update(ip ?? "").digest("hex");
  const hit = authCache.get(key);
  if (hit && hit.until > Date.now()) return hit.user;
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  const i = decoded.indexOf(":");
  if (i < 1) throw new AppError("unauthenticated", "Sign in");
  // Some devices send DOMAIN\user.
  const login = decoded.slice(0, i).replace(/^[^\\]*\\/, "");
  try {
    const user = await authenticateClient(login, decoded.slice(i + 1), "eas", ip);
    authCache.set(key, { user, until: Date.now() + 60_000 });
    if (authCache.size > 5000) authCache.delete(authCache.keys().next().value!);
    return user;
  } catch (e) {
    if (e instanceof ClientAuthError) throw new AppError("unauthenticated", e.message);
    throw e;
  }
}

const wbxml = (root: WNode): EasResponse => ({ status: 200, headers: { ...BASE_HEADERS, "Content-Type": WBXML }, body: encode(root) });

export async function handleEas(req: EasRequest): Promise<EasResponse> {
  if (req.method === "OPTIONS") {
    return { status: 200, headers: { ...BASE_HEADERS, "MS-ASProtocolVersions": VERSIONS, "MS-ASProtocolCommands": COMMANDS, Allow: "OPTIONS,POST", Public: "OPTIONS,POST" } };
  }
  if (req.method !== "POST") return { status: 405, headers: { Allow: "OPTIONS,POST" } };
  let user: EasUser;
  try { user = await signIn(req.headers.get("authorization"), req.ip); }
  catch (e) {
    if (e instanceof AppError && e.code === "unauthenticated") return { status: 401, headers: { "WWW-Authenticate": 'Basic realm="Relaymail"' } };
    throw e;
  }
  const q = parseQuery(req.query);
  if (!q.cmd || !q.deviceId) return { status: 400, headers: {} };
  const deviceId = q.deviceId.slice(0, 64);
  await getDb().insert(schema.easDevices).values({ userId: user.userId, deviceId, deviceType: q.deviceType.slice(0, 64), userAgent: req.headers.get("user-agent")?.slice(0, 300) ?? null })
    .onConflictDoUpdate({ target: [schema.easDevices.userId, schema.easDevices.deviceId], set: { lastSeenAt: new Date(), deviceType: q.deviceType.slice(0, 64) } });
  const ctx: Ctx = { user, deviceId, version: req.headers.get("ms-asprotocolversion") ?? q.version ?? "14.1", params: q.params };
  let doc: WNode | null = null;
  try { doc = req.body.length ? decode(req.body) : null; } catch { return { status: 400, headers: BASE_HEADERS }; }
  switch (q.cmd) {
    case "Provision": return wbxml(await provision(ctx, doc));
    case "FolderSync": return wbxml(await folderSync(ctx, doc));
    case "FolderCreate": case "FolderUpdate": case "FolderDelete": return wbxml(await folderChange(ctx, q.cmd, doc));
    case "Sync": return wbxml(await sync(ctx, doc));
    case "GetItemEstimate": return wbxml(await estimate(ctx, doc));
    case "Ping": return wbxml(await ping(ctx, doc));
    case "MoveItems": return wbxml(await moveItems(ctx, doc));
    case "ItemOperations": return wbxml(await itemOperations(ctx, doc));
    case "GetAttachment": return getAttachment(ctx, q.params.AttachmentName ?? "");
    case "SendMail": case "SmartReply": case "SmartForward": return compose(ctx, q.cmd, doc, req);
    case "Search": return wbxml(await search(ctx, doc));
    case "Settings": return wbxml(await settings(ctx, doc));
    case "MeetingResponse": return wbxml(await meetingResponse(ctx, doc));
    default: return { status: 501, headers: BASE_HEADERS };
  }
}

type Ctx = { user: EasUser; deviceId: string; version: string; params: Record<string, string> };

// ================================================================ sync state

async function stateRow(ctx: Ctx, collectionId: string) {
  return getDb().query.easSyncStates.findFirst({ where: and(eq(schema.easSyncStates.userId, ctx.user.userId), eq(schema.easSyncStates.deviceId, ctx.deviceId), eq(schema.easSyncStates.collectionId, collectionId)) });
}
/** The snapshot at the key the device sent (its current one, or the one before when it repeats a request). */
async function stateAt(ctx: Ctx, collectionId: string, key: number) {
  if (key === 0) return { snapshot: {} as Record<string, string>, filterType: 0 };
  const row = await stateRow(ctx, collectionId);
  if (!row) return null;
  if (row.syncKey === key) return { snapshot: row.snapshot, filterType: row.filterType };
  if (row.prevSyncKey === key && row.prevSnapshot) return { snapshot: row.prevSnapshot, filterType: row.filterType };
  return null;
}
async function saveState(ctx: Ctx, collectionId: string, baseKey: number, base: Record<string, string>, snapshot: Record<string, string>, filterType = 0) {
  const syncKey = baseKey + 1;
  const values = { syncKey, snapshot, prevSyncKey: baseKey || null, prevSnapshot: baseKey ? base : null, filterType, updatedAt: new Date() };
  await getDb().insert(schema.easSyncStates).values({ userId: ctx.user.userId, deviceId: ctx.deviceId, collectionId, ...values })
    .onConflictDoUpdate({ target: [schema.easSyncStates.userId, schema.easSyncStates.deviceId, schema.easSyncStates.collectionId], set: values });
  return syncKey;
}
const keyOf = (s: string | undefined) => (s && /^\d+$/.test(s) ? Number(s) : -1);

// ================================================================ Provision

async function provision(ctx: Ctx, doc: WNode | null) {
  const policy = child(child(doc, "Provision:Policies"), "Provision:Policy");
  const type = textOf(policy, "Provision:PolicyType") ?? "MS-EAS-Provisioning-WBXML";
  if (child(doc, "Settings:DeviceInformation")) await saveDeviceInfo(ctx, child(doc, "Settings:DeviceInformation"));
  // No device policy is required here: phase 1 hands out a temporary key and an empty policy, phase 2 the final key.
  const acknowledging = textOf(policy, "Provision:PolicyKey");
  const key = String(randomInt(1, 2 ** 31 - 1));
  await getDb().update(schema.easDevices).set({ policyKey: key }).where(and(eq(schema.easDevices.userId, ctx.user.userId), eq(schema.easDevices.deviceId, ctx.deviceId)));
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

// ================================================================ folders

async function folderSync(ctx: Ctx, doc: WNode | null) {
  const key = keyOf(textOf(doc, "FolderHierarchy:SyncKey"));
  const base = key < 0 ? null : await stateAt(ctx, "folders", key);
  if (!base) return el("FolderHierarchy:FolderSync", [el("FolderHierarchy:Status", 9)]);
  const folders = await folderList(ctx.user);
  const now = Object.fromEntries(folders.map((f) => [f.serverId, folderVersion(f)]));
  const adds = folders.filter((f) => !(f.serverId in base.snapshot));
  const updates = folders.filter((f) => f.serverId in base.snapshot && base.snapshot[f.serverId] !== now[f.serverId]);
  const deletes = Object.keys(base.snapshot).filter((id) => !(id in now));
  const changed = adds.length + updates.length + deletes.length;
  const newKey = changed || key === 0 ? await saveState(ctx, "folders", key, base.snapshot, now) : key;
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
  const base = key < 0 ? null : await stateAt(ctx, "folders", key);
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
  const newKey = await saveState(ctx, "folders", key, base.snapshot, snap);
  return el(tag, [el("FolderHierarchy:Status", 1), el("FolderHierarchy:SyncKey", newKey), serverId ? el("FolderHierarchy:ServerId", serverId) : null]);
}

// ================================================================ Sync

const lastSync = new Map<string, WNode>();

function optionsOf(n: WNode | undefined): ItemOptions & { filterType: number } {
  const o = child(n, "AirSync:Options");
  const prefs: BodyPref[] = kids(o, "AirSyncBase:BodyPreference").map((p) => ({ type: Number(textOf(p, "AirSyncBase:Type") ?? 1), truncation: textOf(p, "AirSyncBase:TruncationSize") ? Number(textOf(p, "AirSyncBase:TruncationSize")) : null }));
  return { bodyPrefs: prefs, mimeSupport: Number(textOf(o, "AirSync:MIMESupport") ?? 0), filterType: Number(textOf(o, "AirSync:FilterType") ?? 0) };
}

async function applyClientCommand(ctx: Ctx, f: EasFolder, cmd: WNode, deletesAsMoves: boolean): Promise<{ id?: string; response?: WNode; removed?: boolean }> {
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
        const v = contactFromData(data);
        const r = await getDb().update(schema.contacts).set({ ...v, updatedAt: new Date() }).where(and(eq(schema.contacts.id, serverId), eq(schema.contacts.ownerUserId, u.userId))).returning({ id: schema.contacts.id });
        if (!r.length) return { response: status("AirSync:Change", 8, [el("AirSync:ServerId", serverId)]) };
      } else {
        const existing = await getDb().query.events.findFirst({ where: and(eq(schema.events.id, serverId), eq(schema.events.calendarId, f.id!)) });
        if (!existing) return { response: status("AirSync:Change", 8, [el("AirSync:ServerId", serverId)]) };
        const v = eventFromData(data);
        await updateEvent(u.userId, serverId, {
          calendarId: f.id!, title: v.title, description: v.description ?? existing.description, location: v.location, startsAt: v.startsAt ?? existing.startsAt, endsAt: v.endsAt ?? existing.endsAt,
          allDay: v.allDay, timezone: existing.timezone, rrule: v.rrule, reminderMinutes: v.reminderMinutes, attendees: existing.attendees, showAs: v.showAs,
        });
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
      const clientId = textOf(cmd, "AirSync:ClientId") ?? "";
      if (f.kind === "mail") return { response: status("AirSync:Add", 6, [el("AirSync:ClientId", clientId)]) };
      let id: string;
      if (f.kind === "contacts") {
        const [row] = await getDb().insert(schema.contacts).values({ ...contactFromData(data), orgId: u.orgId, ownerUserId: u.userId }).returning({ id: schema.contacts.id });
        id = row!.id;
      } else {
        const v = eventFromData(data);
        if (!v.startsAt || !v.endsAt) return { response: status("AirSync:Add", 6, [el("AirSync:ClientId", clientId)]) };
        const e = await createEvent(u.userId, {
          calendarId: f.id!, title: v.title, description: v.description ?? "", location: v.location, startsAt: v.startsAt, endsAt: v.endsAt,
          allDay: v.allDay, timezone: "UTC", rrule: v.rrule, reminderMinutes: v.reminderMinutes, attendees: v.attendees, showAs: v.showAs,
        });
        id = e.id;
      }
      return { id, response: status("AirSync:Add", 1, [el("AirSync:ClientId", clientId), el("AirSync:ServerId", id)]) };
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
  const base = key < 0 ? null : await stateAt(ctx, collectionId, key);
  if (!base) return el("AirSync:Collection", head(0, 3));
  const o = optionsOf(col);
  const filterType = child(col, "AirSync:Options") ? o.filterType : base.filterType;
  // First sync: a new key, nothing else (the device asks again for the items).
  if (key === 0) {
    const k = await saveState(ctx, collectionId, 0, {}, {}, filterType);
    return el("AirSync:Collection", head(k, 1));
  }
  const deletesAsMoves = textOf(col, "AirSync:DeletesAsMoves") !== "0";
  const responses: WNode[] = [];
  const touched = new Set<string>(), removed = new Set<string>();
  const commands = child(col, "AirSync:Commands")?.children ?? [];
  for (const c of commands) {
    const r = await applyClientCommand(ctx, f, c, deletesAsMoves);
    if (r.response) responses.push(r.response);
    if (r.id) (r.removed ? removed : touched).add(r.id);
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

  const current = await itemVersions(ctx.user, f, filterType);
  const snap = { ...base.snapshot };
  for (const id of touched) { const v = current.get(id); if (v) snap[id] = v; }
  for (const id of removed) delete snap[id];
  const getChanges = textOf(col, "AirSync:GetChanges") !== "0";
  const window = Math.min(512, Math.max(1, Number(textOf(col, "AirSync:WindowSize") ?? defaultWindow) || defaultWindow));
  const out: WNode[] = [];
  let more = false;
  if (getChanges) {
    const adds: string[] = [], changes: string[] = [];
    for (const [id, v] of current) { if (!(id in snap)) adds.push(id); else if (snap[id] !== v) changes.push(id); }
    const deletes = Object.keys(snap).filter((id) => !current.has(id));
    const queue: [string, "Add" | "Change" | "Delete"][] = [...deletes.map((id) => [id, "Delete"] as [string, "Delete"]), ...changes.map((id) => [id, "Change"] as [string, "Change"]), ...adds.map((id) => [id, "Add"] as [string, "Add"])];
    more = queue.length > window;
    const batch = queue.slice(0, window);
    const rows = await loadItems(ctx.user, f, batch.filter(([, k]) => k !== "Delete").map(([id]) => id));
    for (const [id, kind] of batch) {
      if (kind === "Delete") { out.push(el(deletesAsMoves || f.kind !== "mail" ? "AirSync:Delete" : "AirSync:SoftDelete", [el("AirSync:ServerId", id)])); delete snap[id]; continue; }
      const row = rows.get(id);
      if (!row) continue;
      if (kind === "Change" && f.kind === "mail") {
        // A message's read and flag state is all that changes.
        const m = row as typeof schema.messages.$inferSelect;
        out.push(el("AirSync:Change", [el("AirSync:ServerId", id), el("AirSync:ApplicationData", [el("Email:Read", m.isRead ? 1 : 0), el("Email:Flag", m.flag !== "none" ? [el("Email:FlagStatus", 2), el("Email:FlagType", "Flag for follow up")] : [])])]));
      } else out.push(el(`AirSync:${kind}`, [el("AirSync:ServerId", id), el("AirSync:ApplicationData", await itemData(ctx.user, f, row, o))]));
      snap[id] = current.get(id)!;
    }
  }
  const changed = out.length || touched.size || removed.size || JSON.stringify(snap) !== JSON.stringify(base.snapshot) || filterType !== base.filterType;
  const newKey = changed ? await saveState(ctx, collectionId, key, base.snapshot, snap, filterType) : key;
  return el("AirSync:Collection", [
    ...head(newKey, 1), more ? el("AirSync:MoreAvailable") : null,
    out.length ? el("AirSync:Commands", out) : null, responses.length ? el("AirSync:Responses", responses) : null,
  ]);
}

async function sync(ctx: Ctx, doc: WNode | null) {
  const cacheKey = `${ctx.user.userId}:${ctx.deviceId}`;
  // An empty Sync repeats the last one (MS-ASCMD 2.2.2.20).
  if (!doc) {
    const prev = lastSync.get(cacheKey);
    if (!prev) return el("AirSync:Sync", [el("AirSync:Status", 13)]);
    doc = { ...prev, children: prev.children?.map((c) => c.tag !== "AirSync:Collections" ? c : { ...c, children: c.children?.map((col) => ({ ...col, children: col.children?.filter((x) => x.tag !== "AirSync:Commands") })) }) };
  }
  const cols = kids(child(doc, "AirSync:Collections"), "AirSync:Collection");
  const folders = await folderList(ctx.user);
  const defaultWindow = Number(textOf(doc, "AirSync:WindowSize") ?? 100) || 100;
  const results: WNode[] = [];
  for (const col of cols) {
    results.push(await syncCollection(ctx, col, folders, defaultWindow));
    // Later empty Syncs continue from the key just handed out.
    const sent = textOf(results.at(-1), "AirSync:SyncKey");
    if (sent) col.children = col.children?.map((c) => (c.tag === "AirSync:SyncKey" ? { ...c, text: sent } : c));
  }
  lastSync.set(cacheKey, doc);
  if (lastSync.size > 5000) lastSync.delete(lastSync.keys().next().value!);
  return el("AirSync:Sync", [el("AirSync:Collections", results)]);
}

// ================================================================ GetItemEstimate and Ping

async function pending(ctx: Ctx, f: EasFolder) {
  const row = await stateRow(ctx, f.serverId);
  if (!row) return null;
  const current = await itemVersions(ctx.user, f, row.filterType);
  let n = 0;
  for (const [id, v] of current) if (row.snapshot[id] !== v) n++;
  for (const id of Object.keys(row.snapshot)) if (!current.has(id)) n++;
  return n;
}

async function estimate(ctx: Ctx, doc: WNode | null) {
  const folders = await folderList(ctx.user);
  const out: WNode[] = [];
  for (const c of kids(child(doc, "GetItemEstimate:Collections"), "GetItemEstimate:Collection")) {
    const id = textOf(c, "GetItemEstimate:CollectionId") ?? textOf(c, "AirSync:CollectionId") ?? "";
    const f = folders.find((x) => x.serverId === id);
    const n = f ? await pending(ctx, f) : null;
    out.push(el("GetItemEstimate:Response", n === null
      ? [el("GetItemEstimate:Status", f ? 4 : 2)]
      : [el("GetItemEstimate:Status", 1), el("GetItemEstimate:Collection", [el("GetItemEstimate:CollectionId", id), el("GetItemEstimate:Estimate", n)])]));
  }
  return el("GetItemEstimate:GetItemEstimate", out);
}

async function ping(ctx: Ctx, doc: WNode | null) {
  const device = await getDb().query.easDevices.findFirst({ where: and(eq(schema.easDevices.userId, ctx.user.userId), eq(schema.easDevices.deviceId, ctx.deviceId)) });
  let heartbeat = Number(textOf(doc, "Ping:HeartbeatInterval") ?? device?.lastPing?.heartbeat ?? 0);
  const ids = doc && child(doc, "Ping:Folders") ? kids(child(doc, "Ping:Folders"), "Ping:Folder").map((f) => textOf(f, "Ping:Id") ?? "") : device?.lastPing?.folders ?? [];
  if (!ids.length || !heartbeat) return el("Ping:Ping", [el("Ping:Status", 3)]);
  if (heartbeat < pingTiming.min || heartbeat > pingTiming.max) return el("Ping:Ping", [el("Ping:Status", 5), el("Ping:HeartbeatInterval", heartbeat < pingTiming.min ? pingTiming.min : pingTiming.max)]);
  if (ids.length > 300) return el("Ping:Ping", [el("Ping:Status", 6), el("Ping:MaxFolders", 300)]);
  await getDb().update(schema.easDevices).set({ lastPing: { heartbeat, folders: ids } }).where(and(eq(schema.easDevices.userId, ctx.user.userId), eq(schema.easDevices.deviceId, ctx.deviceId)));

  const check = async (): Promise<WNode | null> => {
    const folders = await folderList(ctx.user);
    const fstate = await stateRow(ctx, "folders");
    if (!fstate || folders.some((f) => fstate.snapshot[f.serverId] !== folderVersion(f)) || Object.keys(fstate.snapshot).length !== folders.length) return el("Ping:Ping", [el("Ping:Status", 7)]);
    const changed: string[] = [];
    for (const id of ids) {
      const f = folders.find((x) => x.serverId === id);
      if (!f) return el("Ping:Ping", [el("Ping:Status", 7)]);
      const n = await pending(ctx, f);
      if (n === null || n > 0) changed.push(id);
    }
    return changed.length ? el("Ping:Ping", [el("Ping:Status", 2), el("Ping:Folders", changed.map((id) => el("Ping:Folder", id)))]) : null;
  };
  const first = await check();
  if (first) return first;
  // Wait for a change (mail arrives through realtime; contacts and calendars are checked every poll).
  const deadline = Date.now() + heartbeat * 1000;
  let wake: () => void = () => {};
  const unsub = await subscribe((ev) => { if ("mailboxId" in ev && ev.mailboxId === ctx.user.mailboxId) wake(); });
  try {
    while (Date.now() < deadline) {
      await new Promise<void>((r) => { const t = setTimeout(r, Math.min(pingTiming.pollMs, Math.max(0, deadline - Date.now()))); wake = () => { clearTimeout(t); r(); }; });
      const r = await check();
      if (r) return r;
    }
  } finally { unsub(); }
  return el("Ping:Ping", [el("Ping:Status", 1)]);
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
    try { await applyAction(ctx.user.mailboxId, [src], { op: "move", folderId: dst.id! }, ctx.user); out.push(res(3)); }
    catch { out.push(res(1)); }
  }
  return el("Move:MoveItems", out);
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

async function compose(ctx: Ctx, cmd: "SendMail" | "SmartReply" | "SmartForward", doc: WNode | null, req: EasRequest): Promise<EasResponse> {
  const tag = `ComposeMail:${cmd}`;
  const fail = (s: number) => wbxml(el(tag, [el("ComposeMail:Status", s)]));
  // 14.x sends WBXML; a raw message (12.x style, message/rfc822) is accepted too.
  const mime = doc ? bytesOf(doc, "ComposeMail:Mime") : /rfc822/i.test(req.headers.get("content-type") ?? "") ? req.body : undefined;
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
      await getDb().update(schema.messages).set(cmd === "SmartReply" ? { isAnswered: true } : { isForwarded: true }).where(eq(schema.messages.id, original.id));
    }
    await submitRaw(ctx.user, from, rcpts, raw);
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

async function search(ctx: Ctx, doc: WNode | null) {
  const store = child(doc, "Search:Store");
  const name = (textOf(store, "Search:Name") ?? "").toLowerCase();
  const range = /^(\d+)-(\d+)$/.exec(textOf(child(store, "Search:Options"), "Search:Range") ?? "0-49");
  const lo = Number(range?.[1] ?? 0), hi = Math.min(Number(range?.[2] ?? 49), lo + 99);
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
    const rows = await getDb().select().from(M).where(and(eq(M.mailboxId, ctx.user.mailboxId), f ? eq(M.folderId, f.id!) : inArray(M.folderId, mailIds), ...conds)).orderBy(sql`${M.receivedAt} desc`).limit(hi + 1);
    const o = optionsOf({ tag: "x", children: [{ tag: "AirSync:Options", children: child(store, "Search:Options")?.children ?? [] }] });
    const results: WNode[] = [];
    for (const m of rows.slice(lo)) {
      const folder = folders.find((x) => x.id === m.folderId)!;
      results.push(el("Search:Result", [el("AirSync:Class", "Email"), el("Search:LongId", `${folder.serverId}:${m.id}`), el("AirSync:CollectionId", folder.serverId), el("Search:Properties", await itemData(ctx.user, folder, m, o))]));
    }
    return wrap(results, rows.length);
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
