import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import MailComposer from "nodemailer/lib/mail-composer";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox } from "@/server/auth/authz";
import { dispatch } from "@/server/api/router";
import { createApiToken, revokeApiToken } from "@/server/api/tokens";
import { createWebhook, setWebhookTransport, testWebhook, vetUrl, webhookJob } from "@/server/platform/webhooks";
import { ingestRaw } from "@/server/mail/ingest";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

let userId: string, mailboxId: string, otherUserId: string;
const hooks: { url: string; headers: Record<string, string>; body: string }[] = [];
let hookStatus = 200;

beforeAll(async () => {
  await resetDb();
  process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = "true"; // the endpoints below aren't resolved (no DNS in tests); vetUrl is tested separately
  const r = await register({ orgName: "Api", domain: "api.test", localPart: "ada", displayName: "Ada", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  otherUserId = (await register({ orgName: "Other", domain: "other-api.test", localPart: "oz", displayName: "Oz", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" })).user.id;
  setWebhookTransport(async (url, init) => { hooks.push({ url: url.href, ...init }); return { status: hookStatus }; });
  setTransport({ async send(_raw, env) { return { accepted: [], rejected: env.to.map((address) => ({ address, response: "550 5.1.1 No such user", permanent: true })) }; } });
});
beforeEach(() => { hooks.length = 0; hookStatus = 200; });

/** A request from a script: no cookie, no Origin header. */
const call = async (method: string, path: string, token: string | null, body?: unknown) => {
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${path}`, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }), path.split("?")[0]!.split("/"));
  return { status: res.status, json: await res.json().catch(() => null) as Record<string, unknown> | null };
};
const compose = (to: string, subject: string): ComposeInput => ({ from: "ada@api.test", to, cc: "", bcc: "", subject, html: "<p>Hi</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false });

describe("API tokens", () => {
  it("read tokens read; write tokens also send", async () => {
    const read = await createApiToken(userId, { name: "Reporting", access: "read", expiresInDays: null });
    expect(read.token).toMatch(/^rm_/);
    const list = await call("GET", `mailboxes/${mailboxId}/folders`, read.token);
    expect(list.status).toBe(200);
    expect(Array.isArray(list.json?.folders)).toBe(true);
    const send = { message: compose("ada@api.test", "From a script") };
    expect((await call("POST", `mailboxes/${mailboxId}/send`, read.token, send))).toMatchObject({ status: 403, json: { error: { message: "This API token is read-only" } } });
    const write = await createApiToken(userId, { name: "Automation", access: "write", expiresInDays: 30 });
    expect((await call("POST", `mailboxes/${mailboxId}/send`, write.token, send)).status).toBe(200);
  });

  it("never reaches account security, admin or other people's mailboxes", async () => {
    const t = (await createApiToken(userId, { name: "All", access: "write", expiresInDays: null })).token;
    expect((await call("POST", "me/password", t, { current: "x", next: "y" })).status).toBe(403);
    expect((await call("POST", "me/api-tokens", t, { name: "more", access: "write" })).status).toBe(403);
    expect((await call("GET", "me/sessions", t)).status).toBe(403);
    expect((await call("GET", "admin/overview", t)).status).toBe(403);
    expect((await call("GET", `mailboxes/${mailboxId}/external-accounts`, t)).status).toBe(403);
    const foreign = (await listAccessibleMailboxes(otherUserId))[0]!.id;
    expect((await call("GET", `mailboxes/${foreign}/folders`, t)).status).toBe(404);
  });

  it("stops working when revoked or expired, and a wrong token is refused", async () => {
    const t = await createApiToken(userId, { name: "Short", access: "read", expiresInDays: 1 });
    expect((await call("GET", "me", t.token)).status).toBe(200);
    await getDb().update(schema.apiTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.apiTokens.id, t.id));
    expect((await call("GET", "me", t.token)).status).toBe(401);
    const u = await createApiToken(userId, { name: "Gone", access: "read", expiresInDays: null });
    await revokeApiToken(userId, u.id);
    expect((await call("GET", "me", u.token)).status).toBe(401);
    expect((await call("GET", "me", "rm_not-a-real-token")).status).toBe(401);
    // Without a token, a cookie-less POST from elsewhere is still refused as cross-site.
    expect((await call("POST", `mailboxes/${mailboxId}/folders`, null, { name: "x" })).status).toBe(403);
  });
});

describe("webhooks", () => {
  let secret = "";
  beforeAll(async () => {
    const w = await createWebhook(userId, { mailboxId, url: "https://hooks.example/relaymail", events: ["message.received", "message.sent", "message.bounced"] });
    secret = w.secret;
    expect(secret).toMatch(/^whsec_/);
  });
  const verify = (h: { headers: Record<string, string>; body: string }) => {
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(h.headers["X-Relaymail-Signature"]!)!;
    return createHmac("sha256", secret).update(`${m[1]}.${h.body}`).digest("hex") === m[2];
  };

  it("posts signed events for received, sent and bounced mail", async () => {
    const raw = await new MailComposer({ from: "Carl <carl@outside.example>", to: "ada@api.test", subject: "Invoice 42", text: "Please pay" }).compile().build();
    await ingestRaw(raw, { mailFrom: "carl@outside.example", rcptTo: ["ada@api.test"], remoteIp: "203.0.113.7" }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    await drainJobs();
    const received = hooks.find((h) => h.headers["X-Relaymail-Event"] === "message.received")!;
    expect(verify(received)).toBe(true);
    const body = JSON.parse(received.body);
    expect(body).toMatchObject({ event: "message.received", mailboxId, data: { subject: "Invoice 42", from: { name: "Carl", address: "carl@outside.example" }, folder: { kind: "inbox" }, spam: false } });
    expect(body.id).toBe(received.headers["X-Relaymail-Delivery"]);
    expect(body.data.textBody).toBeUndefined(); // metadata only

    hooks.length = 0;
    await sendMessage(await requireMailbox(userId, mailboxId, "send"), compose("nobody@far.example", "Quote"), { undoSeconds: 0 });
    await drainJobs();
    const events = hooks.map((h) => h.headers["X-Relaymail-Event"]);
    expect(events).toContain("message.sent");
    expect(events).toContain("message.bounced");
    const bounced = JSON.parse(hooks.find((h) => h.headers["X-Relaymail-Event"] === "message.bounced")!.body);
    expect(bounced.data).toMatchObject({ subject: "Quote", failures: [{ recipient: "nobody@far.example", response: "550 5.1.1 No such user" }] });
    const deliveries = await getDb().select().from(schema.webhookDeliveries);
    expect(deliveries.every((d) => d.status === "delivered")).toBe(true);
  });

  it("retries failures, then gives up, and turns the webhook off after 20 in a row", async () => {
    hookStatus = 503;
    const [w] = await getDb().select().from(schema.webhooks);
    const [d] = await getDb().insert(schema.webhookDeliveries).values({ webhookId: w!.id, event: "message.received", payload: { x: 1 } }).returning();
    await expect(webhookJob({ deliveryId: d!.id }, { attempt: 1 })).rejects.toThrow(/503/);
    expect((await getDb().query.webhookDeliveries.findFirst({ where: eq(schema.webhookDeliveries.id, d!.id) }))).toMatchObject({ status: "pending", responseStatus: 503 });
    await getDb().update(schema.webhooks).set({ failures: 19 }).where(eq(schema.webhooks.id, w!.id));
    await webhookJob({ deliveryId: d!.id }, { attempt: 8, final: true });
    expect((await getDb().query.webhookDeliveries.findFirst({ where: eq(schema.webhookDeliveries.id, d!.id) }))!.status).toBe("failed");
    expect((await getDb().query.webhooks.findFirst({ where: eq(schema.webhooks.id, w!.id) }))!.disabledAt).toBeInstanceOf(Date);
    expect((await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, userId))).some((n) => n.kind === "webhook.disabled")).toBe(true);
    // "Send test" still works on a turned-off webhook, so its owner can check the endpoint before turning it back on.
    hookStatus = 200;
    expect(await testWebhook(userId, w!.id)).toMatchObject({ ok: true, status: 200 });
  });

  it("refuses internal addresses and other people's mailboxes", async () => {
    process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = "false";
    try {
      await expect(vetUrl("http://93.184.216.34/hook")).rejects.toThrow(/https/);
      await expect(vetUrl("https://127.0.0.1/hook")).rejects.toThrow(/internal network/);
      await expect(vetUrl("https://10.1.2.3/hook")).rejects.toThrow(/internal network/);
      await expect(vetUrl("https://169.254.169.254/latest/meta-data")).rejects.toThrow(/internal network/);
      await expect(vetUrl("https://user:pw@93.184.216.34/hook")).rejects.toThrow(/credentials/);
      expect((await vetUrl("https://93.184.216.34/hook")).hostname).toBe("93.184.216.34");
    } finally { process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = "true"; }
    const foreign = (await listAccessibleMailboxes(otherUserId))[0]!.id;
    await expect(createWebhook(userId, { mailboxId: foreign, url: "https://hooks.example/x", events: ["message.sent"] })).rejects.toThrow();
  });
});
