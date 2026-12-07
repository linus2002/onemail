import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { createECDH, randomBytes } from "node:crypto";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { createAppPassword } from "@/server/access/auth";
import { dispatch } from "@/server/api/router";
import { createApiToken } from "@/server/api/tokens";
import { createWebhook, setWebhookTransport, webhookJob } from "@/server/platform/webhooks";
import { addSubscription, sendPush, setPushTransport } from "@/server/platform/web-push";
import { clearDavAuthCache, handleDav } from "@/server/dav/server";
import { importCertificate } from "@/server/mail/smime";
import { getDb, schema } from "@/server/db";

let userId: string, orgId: string, mailboxId: string;
const setIntegrations = async (v: Record<string, boolean>) => {
  const org = (await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) }))!;
  const policies = (org.policies ?? {}) as Record<string, unknown>;
  await getDb().update(schema.organizations).set({ policies: { ...policies, security: { ...(policies.security as object ?? {}), integrations: v } } }).where(eq(schema.organizations.id, orgId));
  clearDavAuthCache();
};
const browserKeys = () => { const e = createECDH("prime256v1"); e.generateKeys(); return { p256dh: e.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") }; };

beforeAll(async () => {
  await resetDb();
  process.env.WEBHOOK_ALLOW_PRIVATE_HOSTS = "true";
  const r = await register({ orgName: "Pol", domain: "smime.test", localPart: "alice", displayName: "Alice", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id; orgId = r.org.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  setWebhookTransport(async () => ({ status: 200 }));
  setPushTransport(async () => ({ status: 201 }));
});

describe("organization switches for integrations", () => {
  it("everything is allowed by default", async () => {
    expect((await createApiToken(userId, { name: "t", access: "read", expiresInDays: null })).token).toMatch(/^rm_/);
    await expect(addSubscription(userId, { endpoint: "https://fcm.googleapis.com/fcm/send/a", keys: browserKeys() }, null)).resolves.toBeTruthy();
  });

  it("turned off, each stops at once, including what was set up before", async () => {
    const token = (await createApiToken(userId, { name: "before", access: "read", expiresInDays: null })).token;
    const hook = await createWebhook(userId, { mailboxId, url: "https://hooks.example/x", events: ["message.sent"] });
    const [delivery] = await getDb().insert(schema.webhookDeliveries).values({ webhookId: hook.id, event: "message.sent", payload: {} }).returning();
    const app = await createAppPassword(userId, "Phone");
    await setIntegrations({ apiTokens: false, webhooks: false, dav: false, push: false, smime: false });

    await expect(createApiToken(userId, { name: "x", access: "read", expiresInDays: null })).rejects.toThrow(/API tokens is turned off/);
    const res = await dispatch(new NextRequest("http://localhost:3000/api/me", { headers: { Authorization: `Bearer ${token}` } }), ["me"]);
    expect(res.status).toBe(403);

    await expect(createWebhook(userId, { mailboxId, url: "https://hooks.example/y", events: ["message.sent"] })).rejects.toThrow(/Webhooks is turned off/);
    await webhookJob({ deliveryId: delivery!.id }, { attempt: 1 });
    expect((await getDb().query.webhookDeliveries.findFirst({ where: eq(schema.webhookDeliveries.id, delivery!.id) }))).toMatchObject({ status: "failed", error: "Webhooks are turned off for your organization" });

    const dav = await handleDav({ method: "PROPFIND", path: "/dav/", ip: "127.0.0.1", body: Buffer.alloc(0), headers: { authorization: `Basic ${Buffer.from(`alice@smime.test:${app.password}`).toString("base64")}` } });
    expect(dav).toMatchObject({ status: 401, body: expect.stringContaining("turned off for your organization") });

    await expect(addSubscription(userId, { endpoint: "https://fcm.googleapis.com/fcm/send/b", keys: browserKeys() }, null)).rejects.toThrow(/Push notifications is turned off/);
    expect(await sendPush([userId], { title: "x", body: "y", url: "/mail" })).toBe(0);

    await expect(importCertificate(userId, readFileSync(path.join(import.meta.dirname, "fixtures", "smime", "alice.p12")), "alice-pass")).rejects.toThrow(/S\/MIME is turned off/);

    await setIntegrations({ apiTokens: true, webhooks: true, dav: true, push: true, smime: true });
    expect((await dispatch(new NextRequest("http://localhost:3000/api/me", { headers: { Authorization: `Bearer ${token}` } }), ["me"])).status).toBe(200);
    expect(await sendPush([userId], { title: "x", body: "y", url: "/mail" })).toBe(1);
  });
});
