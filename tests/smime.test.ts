import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { blobStore } from "@/server/platform/storage";
import { importCertificate, listPublicCertificates, sendReadiness, setExtraTrustRoots, type SmimeStatus } from "@/server/mail/smime";
import { getDb, schema } from "@/server/db";

const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, "fixtures", "smime", name));
const PW = "a-very-strong-password";
let alice: string, bob: string, orgId: string;
let aliceMb: MailboxContext, bobMbId: string;
const outgoing: Buffer[] = [];

beforeAll(async () => {
  await resetDb();
  setExtraTrustRoots([fixture("ca.crt").toString()]);
  const r = await register({ orgName: "Smime", domain: "smime.test", localPart: "alice", displayName: "Alice", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  alice = r.user.id; orgId = r.org.id;
  const ctx = await adminContext(alice);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  bob = (await acceptInvitation((await createInvitation(ctx, { displayName: "Bob", localPart: "bob", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  aliceMb = await requireMailbox(alice, (await listAccessibleMailboxes(alice))[0]!.id, "send");
  bobMbId = (await listAccessibleMailboxes(bob))[0]!.id;
  setTransport({ async send(raw, env) { outgoing.push(raw); return { accepted: env.to, rejected: [] }; } });
});

const compose = (to: string, subject: string, smime: { sign: boolean; encrypt: boolean }): ComposeInput & { smime: typeof smime } =>
  ({ from: "alice@smime.test", to, cc: "", bcc: "", subject, html: "<p>The launch date is 3 March.</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, smime });
const inbox = async (mailboxId: string, subject: string) => {
  const m = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) });
  return m ? { ...m, smime: m.smime as { status?: SmimeStatus } | null } : undefined;
};
const fromOutside = (raw: Buffer, to: string) =>
  ingestRaw(raw, { mailFrom: "bob@smime.test", rcptTo: [to], remoteIp: "198.51.100.20" }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });

describe("certificates", () => {
  it("imports a certificate for one's own address only", async () => {
    await expect(importCertificate(alice, fixture("bob-3des.p12"), "bob-pass")).rejects.toThrow(/isn't one of your addresses/);
    await expect(importCertificate(alice, fixture("alice.p12"), "wrong")).rejects.toThrow(/Wrong password/);
    expect(await importCertificate(alice, fixture("alice.p12"), "alice-pass")).toMatchObject({ emails: ["alice@smime.test"], name: "Alice", issuer: "Relaymail Test S-MIME CA" });
    expect(await importCertificate(bob, fixture("bob-3des.p12"), "bob-pass")).toMatchObject({ emails: ["bob@smime.test"] });
  });

  it("knows who can receive encrypted mail", async () => {
    expect(await sendReadiness([alice], orgId, "alice@smime.test", ["bob@smime.test"])).toEqual({ canSign: true, canEncrypt: true, missing: [] });
    expect(await sendReadiness([alice], orgId, "alice@smime.test", ["bob@smime.test", "dave@elsewhere.test"])).toEqual({ canSign: true, canEncrypt: false, missing: ["dave@elsewhere.test"] });
    expect((await sendReadiness([bob], orgId, "alice@smime.test", [])).canSign).toBe(false);
  });
});

describe("sending and receiving", () => {
  it("signs and encrypts; the recipient sees it decrypted and verified, the wire sees only ciphertext", async () => {
    await sendMessage(aliceMb, compose("bob@smime.test, carol@far.example", "Launch plan", { sign: true, encrypt: false }), { undoSeconds: 0 }).catch(() => undefined);
    // carol has no certificate: encrypting to her is refused before anything is queued.
    await expect(sendMessage(aliceMb, compose("bob@smime.test, carol@far.example", "Secret plan", { sign: true, encrypt: true }), { undoSeconds: 0 })).rejects.toThrow(/no certificate for carol@far\.example/);
    await sendMessage(aliceMb, compose("bob@smime.test", "Secret plan", { sign: true, encrypt: true }), { undoSeconds: 0 });
    await drainJobs();
    const got = (await inbox(bobMbId, "Secret plan"))!;
    expect(got.smime?.status).toMatchObject({ encrypted: { decrypted: true }, signed: { valid: true, trusted: true, fromMatches: true, signer: { emails: ["alice@smime.test"] } } });
    expect(got.textBody).toContain("The launch date is 3 March.");
    const atts = await getDb().select().from(schema.attachments).where(eq(schema.attachments.messageId, got.id));
    expect(atts.map((a) => a.filename)).toEqual([]); // no smime.p7s / smime.p7m attachments
    // What was stored as received (and what IMAP serves) is the encrypted original.
    const raw = (await blobStore().get(got.rawBlobKey!)).toString("latin1");
    expect(raw).toMatch(/application\/pkcs7-mime; smime-type=enveloped-data/);
    expect(raw).not.toContain("launch date");
    // Alice's Sent copy is encrypted for her too, and readable in Relaymail.
    const sent = (await inbox(aliceMb.mailboxId, "Secret plan"))!;
    expect((await blobStore().get(sent.rawBlobKey!)).toString("latin1")).toMatch(/pkcs7-mime/);
  });

  it("signed-only mail to outside people carries a detached signature", async () => {
    const signed = outgoing.map((r) => r.toString("latin1")).find((r) => r.includes("Subject: Launch plan"))!;
    expect(signed).toMatch(/Content-Type: multipart\/signed; protocol="application\/pkcs7-signature"; micalg=sha-256/);
    expect(signed).toContain("smime.p7s");
    expect((await inbox(bobMbId, "Launch plan"))!.smime?.status).toMatchObject({ signed: { valid: true, trusted: true } });
  });

  it("reads mail signed and encrypted by other programs, and collects the sender's certificate", async () => {
    await fromOutside(fixture("bob-signed.p7s.mime"), "alice@smime.test");
    expect((await inbox(aliceMb.mailboxId, "Signed by OpenSSL"))!.smime?.status).toMatchObject({ signed: { valid: true, trusted: true, fromMatches: true } });
    expect((await listPublicCertificates(orgId)).map((c) => c.email)).toContain("bob@smime.test");
    await fromOutside(fixture("to-alice-pkcs1.mime"), "alice@smime.test");
    const enc = (await inbox(aliceMb.mailboxId, "Encrypted by OpenSSL"))!;
    expect(enc.smime?.status).toEqual({ encrypted: { decrypted: true } });
    expect(enc.textBody).toContain("Hello Alice, this is Bob.");
  });

  it("flags tampered signatures and mail it can't decrypt", async () => {
    const tampered = Buffer.from(fixture("bob-signed.p7s.mime").toString("latin1").replace("Hello Alice", "Hello Mallory").replace("Signed by OpenSSL", "Tampered"), "latin1");
    await fromOutside(tampered, "alice@smime.test");
    expect((await inbox(aliceMb.mailboxId, "Tampered"))!.smime?.status).toMatchObject({ signed: { valid: false, reason: "The message was changed after it was signed" } });
    // Encrypted for Alice, delivered to Bob: he can't open it.
    await fromOutside(fixture("to-alice-oaep.mime"), "bob@smime.test");
    expect((await inbox(bobMbId, "Encrypted (OAEP)"))!.smime?.status).toMatchObject({ encrypted: { decrypted: false, reason: "The message wasn't encrypted for any of your certificates" } });
  });
});

describe("each recipient's copy is opened with that recipient's keys only", () => {
  it("adding yourself to the envelope of mail encrypted for someone else gets you nothing", async () => {
    // Encrypted for Alice alone; Bob puts himself next to her in the envelope.
    const raw = Buffer.from(fixture("to-alice-oaep.mime").toString("latin1").replace(/^Subject: .*$/m, "Subject: Resent secret"), "latin1");
    await ingestRaw(raw, { mailFrom: "bob@smime.test", rcptTo: ["alice@smime.test", "bob@smime.test"], remoteIp: "198.51.100.20" }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    expect((await inbox(aliceMb.mailboxId, "Resent secret"))!.smime?.status?.encrypted).toEqual({ decrypted: true });
    expect((await inbox(bobMbId, "Resent secret"))!.smime?.status?.encrypted).toMatchObject({ decrypted: false });
  });
});
