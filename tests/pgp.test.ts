import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import * as openpgp from "openpgp";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { generateKeyFor, importKey, listPublicKeys, setWkdFetcher, wkdHash, wkdServe } from "@/server/mail/pgp";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ann: string, bob: string, orgId: string, annMb: MailboxContext, bobMbId: string;
const outgoing: Buffer[] = [];
let carol: { privateKey: openpgp.PrivateKey; publicKey: openpgp.PublicKey };
const compose = (over: Partial<ComposeInput>): ComposeInput => ({ from: "ann@pgp.test", to: "bob@pgp.test", cc: "", bcc: "", subject: "Plan", html: "<p>The secret plan is ready.</p>",
  plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over } as ComposeInput);
const inbox = (mailboxId: string, subject: string) => getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) });

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Pgp", domain: "pgp.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id; orgId = r.org.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  bob = (await acceptInvitation((await createInvitation(ctx, { displayName: "Bob", localPart: "bob", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  annMb = await requireMailbox(ann, (await listAccessibleMailboxes(ann))[0]!.id, "send");
  bobMbId = (await listAccessibleMailboxes(bob))[0]!.id;
  setTransport({ async send(raw, env) { outgoing.push(raw); return { accepted: env.to, rejected: [] }; } });
  const k = await openpgp.generateKey({ type: "curve25519", userIDs: [{ name: "Carol", email: "carol@far.example" }], format: "object" });
  carol = { privateKey: k.privateKey, publicKey: k.publicKey };
  setWkdFetcher(async (url) => (url.includes(wkdHash("carol")) && url.includes("far.example") ? Buffer.from(carol.publicKey.write()) : null));
});

describe("OpenPGP", () => {
  it("keys: generated for own addresses only; imports must not claim someone else's address", async () => {
    await expect(generateKeyFor(ann, "Ann", ["bob@pgp.test"])).rejects.toThrow(/your own addresses/);
    expect(await generateKeyFor(ann, "Ann", ["ann@pgp.test"])).toMatchObject({ emails: ["ann@pgp.test"] });
    expect(await generateKeyFor(bob, "Bob", ["bob@pgp.test"])).toMatchObject({ emails: ["bob@pgp.test"] });
    const both = await openpgp.generateKey({ type: "curve25519", userIDs: [{ email: "ann@pgp.test" }, { email: "ceo@pgp.test" }], passphrase: "pp", format: "armored" });
    await expect(importKey(ann, both.privateKey, "wrong")).rejects.toThrow(/Wrong passphrase/);
    await expect(importKey(ann, both.privateKey, "pp")).rejects.toThrow(/ceo@pgp\.test/);
  });

  it("a colleague gets it decrypted, with a valid signature; nothing readable leaves in the raw mail", async () => {
    await sendMessage(annMb, compose({ pgp: { sign: true, encrypt: true } }), { undoSeconds: 0 });
    await drainJobs();
    const got = (await inbox(bobMbId, "Plan"))!;
    expect(got.textBody).toContain("The secret plan is ready.");
    expect(got.pgp?.status).toMatchObject({ encrypted: { decrypted: true }, signed: { valid: true, known: true, fromMatches: true } });
    const sent = (await inbox(annMb.mailboxId, "Plan"))!;
    const { blobStore } = await import("@/server/platform/storage");
    const raw = (await blobStore().get(sent.rawBlobKey!)).toString("latin1");
    expect(raw).toMatch(/multipart\/encrypted; protocol="application\/pgp-encrypted"/);
    expect(raw).toMatch(/^Autocrypt: addr=ann@pgp\.test; keydata=/m);
    expect(raw).not.toContain("secret plan");
  });

  it("encrypts to an outside person with a key from their Web Key Directory", async () => {
    await sendMessage(annMb, compose({ to: "carol@far.example", subject: "Outside", pgp: { sign: true, encrypt: true } }), { undoSeconds: 0 });
    await drainJobs();
    const wire = outgoing.find((r) => /Subject: Outside/.test(r.toString("latin1")))!.toString("latin1");
    const armored = /-----BEGIN PGP MESSAGE-----[\s\S]+?-----END PGP MESSAGE-----/.exec(wire)![0].replace(/\r\n/g, "\n");
    const r = await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: armored }), decryptionKeys: carol.privateKey });
    expect(String(r.data)).toContain("The secret plan is ready.");
    expect((await listPublicKeys(orgId)).map((k) => `${k.email}:${k.source}`)).toContain("carol@far.example:wkd");
  });

  it("collects Autocrypt keys only from senders that passed DMARC, and checks their signatures", async () => {
    const dave = await openpgp.generateKey({ type: "curve25519", userIDs: [{ name: "Dave", email: "dave@far.example" }], format: "object" });
    const keydata = Buffer.from(dave.publicKey.write()).toString("base64");
    // RFC 3156: the signed part ends before the line break that precedes the boundary.
    const body = "Content-Type: text/plain; charset=utf-8\r\n\r\nSigned hello from Dave";
    const sig = await openpgp.sign({ message: await openpgp.createMessage({ text: body, format: "binary" }), signingKeys: dave.privateKey, detached: true }) as string;
    const mail = (subject: string) => Buffer.from([
      "From: Dave <dave@far.example>", "To: bob@pgp.test", `Subject: ${subject}`, `Message-ID: <${subject.replace(/\s/g, "")}@far.example>`, `Autocrypt: addr=dave@far.example; keydata=${keydata}`,
      "MIME-Version: 1.0", `Content-Type: multipart/signed; micalg=pgp-sha512; protocol="application/pgp-signature"; boundary="b1"`, "",
      "--b1", body.replace(/\r\n$/, ""), "--b1", "Content-Type: application/pgp-signature; name=\"signature.asc\"", "", sig.replace(/\r?\n/g, "\r\n"), "--b1--", "",
    ].join("\r\n"), "latin1");
    await ingestRaw(mail("Forged"), { mailFrom: "dave@far.example", rcptTo: ["bob@pgp.test"] }, { authenticator: async () => ({ spf: "fail", dkim: "fail", dmarc: "fail" }) });
    expect((await listPublicKeys(orgId)).some((k) => k.email === "dave@far.example")).toBe(false);
    await ingestRaw(mail("Genuine"), { mailFrom: "dave@far.example", rcptTo: ["bob@pgp.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    expect((await listPublicKeys(orgId)).some((k) => k.email === "dave@far.example" && k.source === "autocrypt")).toBe(true);
    const got = (await inbox(bobMbId, "Genuine"))!;
    expect(got.textBody).toContain("Signed hello from Dave");
    expect(got.pgp?.status?.signed).toMatchObject({ valid: true, known: true, fromMatches: true });
  });

  it("publishes its users' keys in a Web Key Directory", async () => {
    const key = await wkdServe("pgp.test", wkdHash("ann"));
    expect(key).toBeTruthy();
    const read = await openpgp.readKey({ binaryKey: new Uint8Array(key!) });
    expect(read.users[0]!.userID!.email).toBe("ann@pgp.test");
    expect(await wkdServe("pgp.test", wkdHash("nobody"))).toBeNull();
  });
});
