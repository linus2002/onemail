import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDecipheriv, createECDH, createHmac, createPublicKey, randomBytes, verify } from "node:crypto";
import { and, eq } from "drizzle-orm";
import MailComposer from "nodemailer/lib/mail-composer";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { addSubscription, allowedEndpoint, deviceName, encryptPayload, forgetVapidKeys, listSubscriptions, setPushTransport, vapidKeys } from "@/server/platform/web-push";
import { publish } from "@/server/platform/realtime";
import { ingestRaw } from "@/server/mail/ingest";
import { createFolder } from "@/server/mail/mailbox-service";
import { updatePreferences } from "@/server/settings/preferences";
import { getDb, schema } from "@/server/db";

/** A browser's side: its key pair and auth secret, and RFC 8291 decryption. */
function browser() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  const keys = { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") };
  const decrypt = (body: Buffer) => {
    const hmac = (k: Buffer, d: Buffer) => createHmac("sha256", k).update(d).digest();
    const salt = body.subarray(0, 16), idlen = body[20]!, asPublic = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
    const ikm = hmac(hmac(auth, ecdh.computeSecret(asPublic)), Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPublic, Buffer.from([1])]));
    const prk = hmac(salt, ikm);
    const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "binary")).subarray(0, 16);
    const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "binary")).subarray(0, 12);
    const d = createDecipheriv("aes-128-gcm", cek, nonce);
    d.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
    expect(plain[plain.length - 1]).toBe(2); // last-record delimiter
    return JSON.parse(plain.subarray(0, plain.length - 1).toString("utf8")) as { title: string; body: string; url: string; tag?: string };
  };
  return { keys, decrypt };
}

let userId: string, mailboxId: string;
const sent: { endpoint: string; headers: Record<string, string>; body: Buffer }[] = [];
let status = 201;

beforeAll(async () => {
  await resetDb();
  forgetVapidKeys();
  const r = await register({ orgName: "Push", domain: "push.test", localPart: "pia", displayName: "Pia", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  setPushTransport(async (endpoint, init) => { sent.push({ endpoint, ...init }); return { status }; });
});
beforeEach(() => { sent.length = 0; status = 201; });

const mailFromOutside = async (subject: string) => {
  const raw = await new MailComposer({ from: "Sam Sender <sam@outside.example>", to: "pia@push.test", subject, text: "Hello there" }).compile().build();
  await ingestRaw(raw, { mailFrom: "sam@outside.example", rcptTo: ["pia@push.test"], remoteIp: "203.0.113.5" }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
  await drainJobs();
};

describe("Web Push protocol", () => {
  it("encrypts payloads only the browser can read (RFC 8291)", () => {
    const b = browser();
    const body = encryptPayload(Buffer.from(JSON.stringify({ title: "Hi", body: "Über 🎉", url: "/mail" })), b.keys.p256dh, b.keys.auth);
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(b.decrypt(body)).toEqual({ title: "Hi", body: "Über 🎉", url: "/mail" });
    expect(() => b.decrypt(Buffer.concat([body.subarray(0, body.length - 1), Buffer.from([body[body.length - 1]! ^ 1])]))).toThrow();
  });

  it("signs a VAPID token push services can verify (RFC 8292)", async () => {
    const b = browser();
    await addSubscription(userId, { endpoint: "https://fcm.googleapis.com/fcm/send/vapid-check", keys: b.keys }, "Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36");
    await publish({ type: "notification", userId, title: "Ping" });
    await drainJobs();
    const h = sent.find((s) => s.endpoint.endsWith("vapid-check"))!.headers;
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h.Authorization!)!;
    const pub = Buffer.from(m[4]!, "base64url");
    expect(pub.equals((await vapidKeys()).publicKey)).toBe(true);
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") }, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(m[3]!, "base64url"))).toBe(true);
    const claims = JSON.parse(Buffer.from(m[2]!, "base64url").toString());
    expect(claims.aud).toBe("https://fcm.googleapis.com");
    expect(claims.exp).toBeGreaterThan(Date.now() / 1000);
    expect(h["Content-Encoding"]).toBe("aes128gcm");
    await getDb().delete(schema.pushSubscriptions);
  });

  it("accepts only the browsers' push services", async () => {
    expect(allowedEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(allowedEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
    expect(allowedEndpoint("https://web.push.apple.com/QGx")).toBe(true);
    expect(allowedEndpoint("https://db5p.notify.windows.com/w/?token=x")).toBe(true);
    expect(allowedEndpoint("http://fcm.googleapis.com/x")).toBe(false);
    expect(allowedEndpoint("https://169.254.169.254/latest")).toBe(false);
    expect(allowedEndpoint("https://evil.example/fcm.googleapis.com")).toBe(false);
    expect(allowedEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
    await expect(addSubscription(userId, { endpoint: "https://intranet.local/hook", keys: browser().keys }, null)).rejects.toThrow(/isn't supported/);
    expect(deviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605 Version/18.0 Mobile/15E148 Safari/604.1")).toBe("Safari on iPhone");
  });
});

describe("what gets pushed", () => {
  let b: ReturnType<typeof browser>;
  beforeAll(async () => {
    b = browser();
    await addSubscription(userId, { endpoint: "https://fcm.googleapis.com/fcm/send/pia-phone", keys: b.keys }, "Mozilla/5.0 (Linux; Android 15) Chrome/130.0 Mobile Safari/537.36");
  });

  it("new Inbox mail, with the sender and subject, linking to the message", async () => {
    await mailFromOutside("Quarterly numbers");
    expect(sent).toHaveLength(1);
    const msg = b.decrypt(sent[0]!.body);
    const row = (await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Quarterly numbers") }))!;
    expect(msg).toEqual({ title: "Sam Sender", body: "Quarterly numbers", url: `/mail/message?mb=${mailboxId}&id=${row.id}`, tag: row.id });
    expect(sent[0]!.headers.Urgency).toBe("high");
    expect((await listSubscriptions(userId))[0]!.lastSuccessAt).toBeInstanceOf(Date);
  });

  it("only 'New message' with previews off, and nothing with new-mail pushes off", async () => {
    await updatePreferences(userId, { notifications: { preview: false } });
    await mailFromOutside("Private matter");
    expect(b.decrypt(sent[0]!.body)).toMatchObject({ title: "Relaymail", body: "New message" });
    sent.length = 0;
    await updatePreferences(userId, { notifications: { newMail: false, preview: true } });
    await mailFromOutside("Silent");
    expect(sent).toHaveLength(0);
    await updatePreferences(userId, { notifications: { newMail: true } });
  });

  it("follows the per-folder choices: a silenced Inbox stays quiet, a chosen folder notifies", async () => {
    const inbox = (await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.kind, "inbox")) }))!;
    await updatePreferences(userId, { folders: { quiet: [inbox.id] } });
    await mailFromOutside("Muted inbox");
    expect(sent).toHaveLength(0);
    await updatePreferences(userId, { folders: { quiet: [] } });

    const projects = await createFolder(mailboxId, "Projects", null);
    const row = (await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Muted inbox") }))!;
    const filed = { type: "mail.new" as const, mailboxId, folderId: projects.id, messageId: row.id, from: "Sam Sender", subject: "Filed" };
    await publish(filed);
    await drainJobs();
    expect(sent).toHaveLength(0); // a custom folder doesn't notify unless chosen
    await updatePreferences(userId, { folders: { notify: [projects.id] } });
    await publish(filed);
    await drainJobs();
    expect(sent).toHaveLength(1);
    expect(b.decrypt(sent[0]!.body)).toMatchObject({ title: "Sam Sender", body: "Filed" });
    await updatePreferences(userId, { folders: { notify: [] } });
  });

  it("nothing for mail that doesn't land in the Inbox", async () => {
    await getDb().insert(schema.senderLists).values({ mailboxId, listType: "block", value: "sam@outside.example" });
    await mailFromOutside("Blocked → Spam");
    expect(sent).toHaveLength(0);
    await getDb().delete(schema.senderLists);
  });

  it("removes a subscription the push service says is gone", async () => {
    status = 410;
    await publish({ type: "notification", userId, title: "Reminder: Dentist" });
    await drainJobs();
    expect(b.decrypt(sent[0]!.body)).toMatchObject({ title: "Relaymail", body: "Reminder: Dentist" });
    expect(await listSubscriptions(userId)).toHaveLength(0);
  });
});

describe("shared mailboxes", () => {
  it("notify only the members who chose that mailbox", async () => {
    const { adminContext } = await import("@/server/admin/admin");
    const { createShared } = await import("@/server/admin/shared");
    const ctx = await adminContext(userId);
    const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, ctx.orgId) }))!.id;
    const shared = await createShared(ctx, { displayName: "Sales", localPart: "sales", domainId, members: [{ userId, access: "read" }] });
    const b = browser();
    await addSubscription(userId, { endpoint: "https://fcm.googleapis.com/fcm/send/pia-laptop", keys: b.keys }, null);
    const toSales = async (subject: string) => {
      const raw = await new MailComposer({ from: "Lead <lead@outside.example>", to: "sales@push.test", subject, text: "hi" }).compile().build();
      await ingestRaw(raw, { mailFrom: "lead@outside.example", rcptTo: ["sales@push.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
      await drainJobs();
    };
    sent.length = 0;
    await toSales("Quote please");
    expect(sent).toHaveLength(0);
    await updatePreferences(userId, { notifications: { sharedMailboxes: [shared.id] } });
    await toSales("Second lead");
    expect(sent).toHaveLength(1);
    expect(b.decrypt(sent[0]!.body)).toMatchObject({ title: "Lead → Sales", body: "Second lead" });
  });
});
