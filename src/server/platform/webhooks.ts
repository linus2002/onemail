/**
 * Webhooks: Relaymail POSTs JSON to a person's HTTPS endpoint when something happens in a mailbox
 * they can read, so CRMs, Zapier / Make / n8n flows and their own code can react.
 *
 * Events: message.received (incoming mail, including Spam, with `spam` set), message.sent, message.bounced
 * (a delivery failed for good). The body has the message's metadata, not its content: fetch that through
 * the API with an API token (api/tokens.ts).
 *
 * Every request carries
 *   X-Relaymail-Event, X-Relaymail-Delivery (unique id: deduplicate retries on it),
 *   X-Relaymail-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 * Any 2xx is success. Anything else, or no answer in 10 seconds, is retried with backoff (8 attempts over
 * about a day). After 20 deliveries in a row fail for good, the webhook is turned off and its owner told.
 *
 * Endpoints must be https:// and resolve to public addresses, checked when connecting (so DNS can't
 * be switched to an internal address after the check). WEBHOOK_ALLOW_PRIVATE_HOSTS=true lifts both for
 * development.
 */
import http from "node:http";
import https from "node:https";
import { createHmac } from "node:crypto";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { AppError, notFound } from "./errors";
import { audit } from "./audit";
import { decryptSecret, encryptSecret, randomToken } from "../security/crypto";
import { isInternalAddress } from "../migration/source";
import { requireMailbox } from "../auth/authz";
import { assertIntegration, integrationAllowed } from "../auth/security-policy";
import { publish } from "./realtime";

export const WEBHOOK_EVENTS = ["message.received", "message.sent", "message.bounced"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export const WEBHOOK_QUEUE = "webhook.deliver";
const MAX_PER_USER = 10;
const DISABLE_AFTER = 20;
const allowPrivate = () => process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS === "true";

// ---------------------------------------------------------------- managing

const inputSchema = z.object({
  mailboxId: z.string().uuid(),
  url: z.string().trim().url().max(2000),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, "Choose at least one event").max(WEBHOOK_EVENTS.length),
  description: z.string().max(200).default(""),
});

/** Checks an endpoint address (scheme, credentials, and that its host isn't on an internal network). */
export async function vetUrl(raw: string): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new AppError("invalid_input", "Enter a valid https:// address"); }
  if (u.username || u.password) throw new AppError("invalid_input", "Put credentials in the signature check, not in the address");
  if (u.protocol !== "https:" && !(allowPrivate() && u.protocol === "http:")) throw new AppError("invalid_input", "The address must start with https://");
  if (!allowPrivate()) {
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const addrs = await new Promise<LookupAddress[]>((res, rej) => dnsLookup(host, { all: true }, (err, a) => (err ? rej(err) : res(a)))).catch(() => {
      throw new AppError("invalid_input", `Couldn't find the server ${u.hostname}`);
    });
    if (!addrs.length || addrs.some((a) => isInternalAddress(a.address))) throw new AppError("invalid_input", "That address is on a private or internal network, which webhooks can't reach");
  }
  return u;
}

const newSecret = () => `whsec_${randomToken(24)}`;

async function ownWebhook(userId: string, id: string) {
  const w = await getDb().query.webhooks.findFirst({ where: and(eq(schema.webhooks.id, id), eq(schema.webhooks.userId, userId)) });
  if (!w) throw notFound("Webhook");
  return w;
}
const view = (w: typeof schema.webhooks.$inferSelect) => ({ id: w.id, mailboxId: w.mailboxId, url: w.url, events: w.events, description: w.description, disabledAt: w.disabledAt, failures: w.failures, createdAt: w.createdAt });

export async function listWebhooks(userId: string) {
  return (await getDb().select().from(schema.webhooks).where(eq(schema.webhooks.userId, userId)).orderBy(schema.webhooks.createdAt)).map(view);
}

/** Creates a webhook; the signing secret is returned this once. */
export async function createWebhook(userId: string, raw: unknown) {
  const v = inputSchema.parse(raw);
  await assertIntegration(userId, "webhooks");
  await requireMailbox(userId, v.mailboxId, "read");
  await vetUrl(v.url);
  const db = getDb();
  const n = (await db.select({ id: schema.webhooks.id }).from(schema.webhooks).where(eq(schema.webhooks.userId, userId))).length;
  if (n >= MAX_PER_USER) throw new AppError("invalid_input", `You can have at most ${MAX_PER_USER} webhooks`);
  const secret = newSecret();
  const [w] = await db.insert(schema.webhooks).values({ userId, mailboxId: v.mailboxId, url: v.url, events: v.events, description: v.description, secretEnc: encryptSecret(secret) }).returning();
  const member = await db.query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) });
  await audit({ orgId: member?.orgId, actorUserId: userId, action: "user.webhook_create", targetType: "webhook", targetId: w!.id, meta: { url: v.url, events: v.events } });
  anyWebhooks = null;
  return { ...view(w!), secret };
}

export async function updateWebhook(userId: string, id: string, raw: unknown) {
  const w = await ownWebhook(userId, id);
  const v = inputSchema.partial().extend({ enabled: z.boolean().optional() }).parse(raw);
  if (v.mailboxId) await requireMailbox(userId, v.mailboxId, "read");
  if (v.url) await vetUrl(v.url);
  const [row] = await getDb().update(schema.webhooks).set({
    ...(v.url ? { url: v.url } : {}), ...(v.events ? { events: v.events } : {}), ...(v.description !== undefined ? { description: v.description } : {}),
    ...(v.mailboxId ? { mailboxId: v.mailboxId } : {}),
    ...(v.enabled === true ? { disabledAt: null, failures: 0 } : v.enabled === false ? { disabledAt: w.disabledAt ?? new Date() } : {}),
  }).where(eq(schema.webhooks.id, w.id)).returning();
  anyWebhooks = null;
  return view(row!);
}

export async function deleteWebhook(userId: string, id: string) {
  const w = await ownWebhook(userId, id);
  await getDb().delete(schema.webhooks).where(eq(schema.webhooks.id, w.id));
  const member = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) });
  await audit({ orgId: member?.orgId, actorUserId: userId, action: "user.webhook_delete", targetType: "webhook", targetId: w.id, meta: { url: w.url } });
}

export async function rotateSecret(userId: string, id: string) {
  const w = await ownWebhook(userId, id);
  const secret = newSecret();
  await getDb().update(schema.webhooks).set({ secretEnc: encryptSecret(secret) }).where(eq(schema.webhooks.id, w.id));
  return { secret };
}

export async function listDeliveries(userId: string, id: string) {
  const w = await ownWebhook(userId, id);
  const d = schema.webhookDeliveries;
  return getDb().select({ id: d.id, event: d.event, status: d.status, attempts: d.attempts, responseStatus: d.responseStatus, error: d.error, createdAt: d.createdAt, deliveredAt: d.deliveredAt })
    .from(d).where(eq(d.webhookId, w.id)).orderBy(desc(d.createdAt)).limit(30);
}

// ---------------------------------------------------------------- sending

export function signature(secret: string, timestamp: number, body: string) {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export type WebhookTransport = (url: URL, init: { headers: Record<string, string>; body: string }) => Promise<{ status: number }>;

/** POST with the address re-checked at connection time, no redirects, 10-second limit. */
const httpTransport: WebhookTransport = (url, init) => new Promise((resolve, reject) => {
  const lib = url.protocol === "https:" ? https : http;
  const req = lib.request(url, {
    method: "POST", headers: { ...init.headers, "Content-Length": String(Buffer.byteLength(init.body)) }, timeout: 10_000,
    // Node may ask for one address or (happy eyeballs) all of them; internal ones are refused either way.
    lookup: ((host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => dnsLookup(host, { ...opts, all: true }, (err, addresses) => {
      if (err) return cb(err);
      const list = (addresses as LookupAddress[]).filter((a) => allowPrivate() || !isInternalAddress(a.address));
      if (!list.length) return cb(Object.assign(new Error("The endpoint resolves to an internal address"), { code: "EINTERNAL" }));
      if (opts.all) return cb(null, list);
      cb(null, list[0]!.address, list[0]!.family);
    })) as never,
  }, (res) => { res.resume(); res.on("end", () => resolve({ status: res.statusCode ?? 0 })); });
  req.on("timeout", () => req.destroy(new Error("No answer within 10 seconds")));
  req.on("error", reject);
  req.end(init.body);
});
let transport: WebhookTransport = httpTransport;
/** Tests: capture requests instead of sending (null restores the real transport). */
export function setWebhookTransport(t: WebhookTransport | null) { transport = t ?? httpTransport; }

async function post(w: typeof schema.webhooks.$inferSelect, deliveryId: string, event: string, data: Record<string, unknown>, createdAt: Date) {
  const body = JSON.stringify({ id: deliveryId, event, createdAt: createdAt.toISOString(), mailboxId: w.mailboxId, data });
  const ts = Math.floor(Date.now() / 1000);
  const url = await vetUrl(w.url);
  return transport(url, { body, headers: {
    "Content-Type": "application/json", "User-Agent": "Relaymail-Webhooks/1.0", "X-Relaymail-Event": event, "X-Relaymail-Delivery": deliveryId,
    "X-Relaymail-Signature": signature(decryptSecret(w.secretEnc), ts, body),
  } });
}

let anyWebhooks: { value: boolean; at: number } | null = null;

/** Records a delivery for each active webhook on the mailbox that wants the event, and queues it (in `tx` when given). */
export async function queueWebhooks(event: WebhookEvent, mailboxId: string, data: Record<string, unknown>, tx?: DBOrTx) {
  if (!anyWebhooks || Date.now() - anyWebhooks.at > 30_000) {
    const r = await getDb().execute<{ any: boolean }>(sql`select exists (select 1 from webhooks where disabled_at is null) as any`);
    anyWebhooks = { value: Boolean(r.rows[0]?.any), at: Date.now() };
  }
  if (!anyWebhooks.value) return;
  const db = tx ?? getDb();
  const hooks = await db.select({ id: schema.webhooks.id }).from(schema.webhooks)
    .where(and(eq(schema.webhooks.mailboxId, mailboxId), isNull(schema.webhooks.disabledAt), sql`${schema.webhooks.events} ? ${event}`));
  if (!hooks.length) return;
  const { enqueue } = await import("./jobs");
  const rows = await db.insert(schema.webhookDeliveries).values(hooks.map((h) => ({ webhookId: h.id, event, payload: data }))).returning({ id: schema.webhookDeliveries.id });
  for (const r of rows) await enqueue(WEBHOOK_QUEUE, { deliveryId: r.id }, { tx, maxAttempts: 8 });
}

/** Job: one delivery attempt. Throws to retry; on the last attempt it's marked failed. */
export async function webhookJob(p: Record<string, unknown>, ctx: { attempt: number; final?: boolean }) {
  const db = getDb();
  const d = await db.query.webhookDeliveries.findFirst({ where: eq(schema.webhookDeliveries.id, String(p.deliveryId ?? "")) });
  if (!d || d.status !== "pending") return;
  const w = await db.query.webhooks.findFirst({ where: eq(schema.webhooks.id, d.webhookId) });
  const fail = async (error: string, responseStatus: number | null, final: boolean) => {
    await db.update(schema.webhookDeliveries).set({ attempts: ctx.attempt, error: error.slice(0, 500), responseStatus, ...(final ? { status: "failed" } : {}) }).where(eq(schema.webhookDeliveries.id, d.id));
  };
  if (!w || w.disabledAt) return fail("The webhook is turned off", null, true);
  const owner = await db.query.users.findFirst({ where: eq(schema.users.id, w.userId), columns: { status: true } });
  if (owner?.status !== "active") return fail("The webhook's owner is no longer active", null, true);
  if (!(await integrationAllowed(w.userId, "webhooks"))) return fail("Webhooks are turned off for your organization", null, true);
  // The owner must still be able to read the mailbox (shared mailbox access can be taken away).
  try { await requireMailbox(w.userId, w.mailboxId, "read"); } catch { return fail("You no longer have access to this mailbox", null, true); }
  let status: number | null = null;
  try {
    status = (await post(w, d.id, d.event, d.payload, d.createdAt)).status;
    if (status >= 200 && status < 300) {
      await db.update(schema.webhookDeliveries).set({ status: "delivered", attempts: ctx.attempt, responseStatus: status, error: null, deliveredAt: new Date() }).where(eq(schema.webhookDeliveries.id, d.id));
      if (w.failures) await db.update(schema.webhooks).set({ failures: 0 }).where(eq(schema.webhooks.id, w.id));
      return;
    }
    throw new Error(`The endpoint answered ${status}`);
  } catch (e) {
    const message = e instanceof AppError ? e.message : (e as Error).message;
    await fail(message, status, Boolean(ctx.final));
    if (!ctx.final) throw e;
    // Gave up on this delivery: count it, and turn the webhook off after too many in a row.
    const [row] = await db.update(schema.webhooks).set({ failures: sql`${schema.webhooks.failures} + 1` }).where(eq(schema.webhooks.id, w.id)).returning();
    if (row && row.failures >= DISABLE_AFTER && !row.disabledAt) {
      await db.update(schema.webhooks).set({ disabledAt: new Date() }).where(eq(schema.webhooks.id, w.id));
      const title = `Webhook turned off: ${w.url.slice(0, 120)}`;
      await db.insert(schema.notifications).values({ userId: w.userId, kind: "webhook.disabled", title, body: `${DISABLE_AFTER} deliveries in a row failed. The last error: ${message}. Turn it back on in Settings → API & webhooks.`.slice(0, 1000) });
      await publish({ type: "notification", userId: w.userId, title });
      anyWebhooks = null;
    }
  }
}

/** Sends a "ping" right away and reports what the endpoint answered. */
export async function testWebhook(userId: string, id: string) {
  const w = await ownWebhook(userId, id);
  const [d] = await getDb().insert(schema.webhookDeliveries).values({ webhookId: w.id, event: "ping", payload: { message: "This is a test from Relaymail." } }).returning();
  try {
    const { status } = await post(w, d!.id, "ping", d!.payload, d!.createdAt);
    const ok = status >= 200 && status < 300;
    await getDb().update(schema.webhookDeliveries).set({ status: ok ? "delivered" : "failed", attempts: 1, responseStatus: status, deliveredAt: ok ? new Date() : null, error: ok ? null : `The endpoint answered ${status}` }).where(eq(schema.webhookDeliveries.id, d!.id));
    return { ok, status };
  } catch (e) {
    const error = (e as Error).message;
    await getDb().update(schema.webhookDeliveries).set({ status: "failed", attempts: 1, error: error.slice(0, 500) }).where(eq(schema.webhookDeliveries.id, d!.id));
    return { ok: false, status: null, error };
  }
}

/** Maintenance: keep 30 days of delivery history. */
export async function pruneDeliveries() {
  await getDb().delete(schema.webhookDeliveries).where(sql`${schema.webhookDeliveries.createdAt} < now() - interval '30 days' and ${schema.webhookDeliveries.status} <> 'pending'`);
}

/** Message metadata for event payloads (never the body). */
export async function messageSummary(messageId: string) {
  const m = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, messageId) });
  if (!m) return null;
  const folder = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, m.folderId), columns: { kind: true, name: true } });
  return {
    messageId: m.id, messageIdHeader: m.messageIdHeader, conversationId: m.conversationId, subject: m.subject,
    from: { name: m.fromName, address: m.fromAddress }, to: m.toList, cc: m.ccList, snippet: m.snippet,
    folder: folder ? { kind: folder.kind, name: folder.name } : null, hasAttachments: m.hasAttachments,
    receivedAt: m.receivedAt, sentAt: m.sentAt,
  };
}
