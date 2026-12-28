/**
 * Web Push: notifications on phones and computers even when Bishnoi isn't open
 * (Chrome, Edge, Firefox, Safari on macOS, and Bishnoi installed to the Home Screen on iPhone / iPad).
 *
 *  - VAPID (RFC 8292): the server's signing key pair is generated on first use and kept encrypted in
 *    platform_secrets; browsers subscribe with its public key.
 *  - Payloads are encrypted for the browser (RFC 8291, aes128gcm), so push services can't read them.
 *  - Subscriptions are accepted only for the browsers' push services (allowlist), so a subscription
 *    can't make the server post to an arbitrary address. A subscription the push service reports gone
 *    (404 / 410), or that keeps failing, is removed.
 *
 * What is pushed: new mail arriving in the Inbox of a person's own mailbox, and in-app notifications
 * (reminders, mentions, failed sends). queuePush() is called from realtime.publish for those events.
 */
import { createCipheriv, createECDH, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema, type DBOrTx } from "../db";
import { env } from "../env";
import { decryptSecret, encryptSecret } from "../security/crypto";
import { AppError } from "./errors";
import type { RealtimeEvent } from "./realtime";
import type { Lang } from "../../lib/languages";
import { pushLanguage, pushText } from "./push-text";

const b64u = (b: Buffer) => b.toString("base64url");
const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();

// ---------------------------------------------------------------- VAPID

let keys: { publicKey: Buffer; privateKey: KeyObject } | null = null;
export async function vapidKeys() {
  if (keys) return keys;
  const db = getDb();
  let row = await db.query.platformSecrets.findFirst({ where: eq(schema.platformSecrets.key, "vapid") });
  if (!row) {
    const jwk = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
    await db.insert(schema.platformSecrets).values({ key: "vapid", valueEnc: encryptSecret(JSON.stringify(jwk)) }).onConflictDoNothing();
    row = (await db.query.platformSecrets.findFirst({ where: eq(schema.platformSecrets.key, "vapid") }))!;
  }
  const jwk = JSON.parse(decryptSecret(row.valueEnc)) as { x: string; y: string };
  keys = { publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]), privateKey: createPrivateKey({ key: jwk as never, format: "jwk" }) };
  return keys;
}
/** Tests: forget the cached key (after the database was reset). */
export const forgetVapidKeys = () => { keys = null; };

function vapidHeader(endpoint: string, k: { publicKey: Buffer; privateKey: KeyObject }) {
  const origin = env().APP_ORIGIN;
  const sub = origin.startsWith("https://") ? origin : `mailto:postmaster@${env().SMTP_HOSTNAME}`;
  const head = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub })));
  const sig = sign("sha256", Buffer.from(`${head}.${claims}`), { key: k.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${b64u(k.publicKey)}`;
}

// ---------------------------------------------------------------- encryption (RFC 8291)

const RECORD_SIZE = 4096;
/** Encrypts a payload for one subscription: the aes128gcm body to POST. */
export function encryptPayload(payload: Buffer, p256dh: string, authSecret: string, opts: { salt?: Buffer; ecdh?: ReturnType<typeof createECDH> } = {}): Buffer {
  const uaPublic = Buffer.from(p256dh, "base64url"), auth = Buffer.from(authSecret, "base64url");
  if (uaPublic.length !== 65 || auth.length !== 16) throw new Error("Invalid subscription keys");
  const ecdh = opts.ecdh ?? createECDH("prime256v1");
  if (!opts.ecdh) ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = opts.salt ?? randomBytes(16);
  const prkKey = hmac(auth, ecdh.computeSecret(uaPublic));
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "binary")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "binary")).subarray(0, 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

// ---------------------------------------------------------------- subscriptions

/** The browsers' push services. PUSH_ALLOWED_HOSTS adds more (comma-separated host names). */
export function allowedEndpoint(endpoint: string): boolean {
  let u: URL;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== "https:" || u.port || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  const extra = (process.env.PUSH_ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  return extra.includes(host) || /^(fcm|android|jmt17)\.googleapis\.com$/.test(host) || host === "updates.push.services.mozilla.com"
    || /(^|\.)push\.apple\.com$/.test(host) || /(^|\.)notify\.windows\.com$/.test(host);
}

/** "Chrome on Windows" from a user agent, for the device list. */
export function deviceName(ua: string | null): string {
  const s = ua ?? "";
  const browser = /Edg\//.test(s) ? "Edge" : /OPR\//.test(s) ? "Opera" : /Firefox\//.test(s) ? "Firefox" : /Chrome\//.test(s) ? "Chrome" : /Safari\//.test(s) ? "Safari" : "Browser";
  const os = /iPhone/.test(s) ? "iPhone" : /iPad/.test(s) ? "iPad" : /Android/.test(s) ? "Android" : /Mac OS X/.test(s) ? "Mac" : /Windows/.test(s) ? "Windows" : /Linux/.test(s) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

let anySubscriptions: { value: boolean; at: number } | null = null;
const MAX_PER_USER = 20;

export async function addSubscription(userId: string, input: { endpoint: string; keys: { p256dh: string; auth: string } }, userAgent: string | null) {
  if (!allowedEndpoint(input.endpoint)) throw new AppError("invalid_input", "This browser's push service isn't supported");
  const { assertIntegration } = await import("../auth/security-policy");
  await assertIntegration(userId, "push");
  if (Buffer.from(input.keys.p256dh, "base64url").length !== 65 || Buffer.from(input.keys.auth, "base64url").length !== 16) throw new AppError("invalid_input", "Invalid push subscription");
  const db = getDb();
  // The same browser subscribing again (or after someone else signed out of it) takes the subscription over. Only
  // the browser itself knows the subscription's keys, so a known endpoint moves to another account only with them:
  // someone who merely learned the URL can't redirect that device's notifications.
  const P = schema.pushSubscriptions;
  const saved = await db.insert(P).values({ userId, endpoint: input.endpoint, p256dh: input.keys.p256dh, auth: input.keys.auth, device: deviceName(userAgent) })
    .onConflictDoUpdate({
      target: P.endpoint, set: { userId, p256dh: input.keys.p256dh, auth: input.keys.auth, device: deviceName(userAgent), failures: 0 },
      setWhere: sql`${P.userId} = ${userId} or (${P.p256dh} = ${input.keys.p256dh} and ${P.auth} = ${input.keys.auth})`,
    }).returning({ id: P.id });
  // Kept for another account (different keys): say so instead of reporting a subscription that wasn't saved.
  if (!saved.length) throw new AppError("conflict", "This browser's notifications are registered to another account. Turn notifications off and on again in this browser.");
  const mine = await db.select({ id: schema.pushSubscriptions.id }).from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userId)).orderBy(sql`${schema.pushSubscriptions.createdAt} desc`);
  if (mine.length > MAX_PER_USER) await db.delete(schema.pushSubscriptions).where(inArray(schema.pushSubscriptions.id, mine.slice(MAX_PER_USER).map((m) => m.id)));
  anySubscriptions = null;
  return { ok: true };
}

export async function listSubscriptions(userId: string) {
  return getDb().select({ id: schema.pushSubscriptions.id, device: schema.pushSubscriptions.device, createdAt: schema.pushSubscriptions.createdAt, lastSuccessAt: schema.pushSubscriptions.lastSuccessAt, endpoint: schema.pushSubscriptions.endpoint })
    .from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userId)).orderBy(schema.pushSubscriptions.createdAt);
}

export async function removeSubscription(userId: string, by: { id?: string; endpoint?: string }) {
  const S = schema.pushSubscriptions;
  await getDb().delete(S).where(and(eq(S.userId, userId), by.id ? eq(S.id, by.id) : eq(S.endpoint, by.endpoint ?? "")));
}

// ---------------------------------------------------------------- sending

export type PushMessage = { title: string; body: string; url: string; tag?: string };
export type PushTransport = (endpoint: string, init: { headers: Record<string, string>; body: Buffer }) => Promise<{ status: number }>;
const fetchTransport: PushTransport = async (endpoint, init) => {
  const res = await fetch(endpoint, { method: "POST", headers: init.headers, body: new Uint8Array(init.body), redirect: "error", signal: AbortSignal.timeout(15_000) });
  return { status: res.status };
};
let transport: PushTransport = fetchTransport;
/** Tests: capture pushes instead of sending them (null restores the real transport). */
export function setPushTransport(t: PushTransport | null) { transport = t ?? fetchTransport; }

/** Sends to every device of these people. Gone subscriptions are removed; others that keep failing too. */
export async function sendPush(userIds: string[], message: PushMessage, opts: { urgency?: "normal" | "high"; ttlSeconds?: number } = {}) {
  const { integrationAllowed } = await import("../auth/security-policy");
  const allowed: string[] = [];
  // Suspended or deleted people get nothing more on their devices.
  const active = new Set(userIds.length ? (await getDb().select({ id: schema.users.id }).from(schema.users).where(and(inArray(schema.users.id, userIds), eq(schema.users.status, "active")))).map((u) => u.id) : []);
  for (const id of userIds) if (active.has(id) && await integrationAllowed(id, "push")) allowed.push(id);
  userIds = allowed;
  if (!userIds.length) return 0;
  const db = getDb();
  const subs = await db.select().from(schema.pushSubscriptions).where(inArray(schema.pushSubscriptions.userId, userIds));
  if (!subs.length) return 0;
  const k = await vapidKeys();
  const payload = Buffer.from(JSON.stringify({ ...message, title: message.title.slice(0, 120), body: message.body.slice(0, 400) }));
  let sent = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      if (!allowedEndpoint(s.endpoint)) throw Object.assign(new Error("endpoint not allowed"), { gone: true });
      const res = await transport(s.endpoint, {
        headers: { Authorization: vapidHeader(s.endpoint, k), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
          TTL: String(opts.ttlSeconds ?? 86_400), Urgency: opts.urgency ?? "normal" },
        body: encryptPayload(payload, s.p256dh, s.auth),
      });
      if (res.status === 404 || res.status === 410) throw Object.assign(new Error(`push service answered ${res.status}`), { gone: true });
      if (res.status < 200 || res.status >= 300) throw new Error(`push service answered ${res.status}`);
      sent++;
      await db.update(schema.pushSubscriptions).set({ failures: 0, lastSuccessAt: new Date() }).where(eq(schema.pushSubscriptions.id, s.id));
    } catch (e) {
      if ((e as { gone?: boolean }).gone || s.failures >= 19) await db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.id, s.id));
      else await db.update(schema.pushSubscriptions).set({ failures: sql`${schema.pushSubscriptions.failures} + 1` }).where(eq(schema.pushSubscriptions.id, s.id));
    }
  }));
  return sent;
}

// ---------------------------------------------------------------- which events become pushes

export const PUSH_QUEUE = "push.deliver";

/** Called by realtime.publish: queues a push for events people want on their devices (only when anyone has push on). */
export async function queuePush(event: RealtimeEvent, tx?: DBOrTx) {
  if (event.type !== "mail.new" && event.type !== "notification") return;
  if (!anySubscriptions || Date.now() - anySubscriptions.at > 30_000) {
    const r = await getDb().execute<{ any: boolean }>(sql`select exists (select 1 from push_subscriptions) as any`);
    anySubscriptions = { value: Boolean(r.rows[0]?.any), at: Date.now() };
  }
  if (!anySubscriptions.value) return;
  const { enqueue } = await import("./jobs");
  await enqueue(PUSH_QUEUE, { event }, { tx, maxAttempts: 2 });
}

/**
 * Job: turns one event into pushes. New mail: the mailbox owner (for a shared mailbox, the members who asked), for
 * the folders their preferences say notify (the Inbox unless silenced, other folders when turned on).
 */
export async function pushJob(p: Record<string, unknown>) {
  const event = p.event as (RealtimeEvent & { eventId?: string }) | undefined;
  if (!event) return;
  const db = getDb();
  const { getPreferencesMany, folderNotifies, NOTIFIABLE_FOLDER_KINDS } = await import("../settings/preferences");
  if (event.type === "notification") {
    // Same tag as the open tab's notification for this event (its SSE id), so a device shows it once.
    await sendPush([event.userId], { title: "Bishnoi", body: event.title, url: "/mail?panel=notifications", tag: event.eventId ?? `n-${Date.now()}` });
    return;
  }
  if (event.type !== "mail.new") return;
  const folder = await db.query.folders.findFirst({ where: eq(schema.folders.id, event.folderId), columns: { id: true, kind: true, mailboxId: true } });
  if (!folder || !NOTIFIABLE_FOLDER_KINDS.has(folder.kind) || folder.mailboxId !== event.mailboxId) return;
  // The mailbox owner; for a shared mailbox, the members who asked for its notifications.
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, event.mailboxId), columns: { kind: true, displayName: true } });
  const shared = mailbox?.kind === "shared";
  const people = await db.select({ userId: schema.mailboxAccess.userId }).from(schema.mailboxAccess)
    .where(and(eq(schema.mailboxAccess.mailboxId, event.mailboxId), shared ? undefined : eq(schema.mailboxAccess.permission, "owner")));
  // Everyone's preferences in one query, then one push per kind of message (with or without the preview).
  const allPrefs = await getPreferencesMany(people.map((x) => x.userId));
  // Grouped by language too: the words the push writes itself are in each person's interface language.
  const groups = new Map<string, { lang: Lang; preview: boolean; userIds: string[] }>();
  for (const { userId } of people) {
    const all = allPrefs.get(userId)!;
    const prefs = all.notifications;
    if (!prefs.newMail || (shared && !prefs.sharedMailboxes.includes(event.mailboxId)) || !folderNotifies(all, folder)) continue;
    const lang = pushLanguage(all.region);
    const key = `${lang}:${prefs.preview}`;
    const g = groups.get(key) ?? groups.set(key, { lang, preview: prefs.preview, userIds: [] }).get(key)!;
    g.userIds.push(userId);
  }
  const url = `/mail/message?mb=${encodeURIComponent(event.mailboxId)}&id=${encodeURIComponent(event.messageId)}`;
  await Promise.all([...groups.values()].map(({ lang, preview, userIds }) => {
    const newMessage = pushText(lang, "New message");
    return preview
      ? sendPush(userIds, { title: shared ? `${event.from || newMessage} → ${mailbox!.displayName}` : event.from || newMessage, body: event.subject || pushText(lang, "(no subject)"), url, tag: event.messageId }, { urgency: "high" })
      : sendPush(userIds, { title: "Bishnoi", body: newMessage, url, tag: event.messageId }, { urgency: "high" });
  }));
}
