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
import { generateKeyFor, importPublicKey, listPublicKeys, pgpReadiness, recipientKey, removePublicKey, setWkdFetcher, wkdHash, wkdServe } from "@/server/mail/pgp";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ann: string, bob: string, orgId: string, annMb: MailboxContext, bobMbId: string;
const outgoing: Buffer[] = [];
const keyFor = async (email: string) => openpgp.generateKey({ type: "curve25519", userIDs: [{ email }], format: "object" });
const compose = (over: Partial<ComposeInput>): ComposeInput => ({ from: "ann@pgpfix.test", to: "bob@pgpfix.test", cc: "", bcc: "", subject: "S", html: "<p>Body text.</p>",
  plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over } as ComposeInput);
const inbox = (mailboxId: string, subject: string) => getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) });
const pass = { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) };

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "PgpFix", domain: "pgpfix.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id; orgId = r.org.id; // Ann created the organization: an administrator
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  bob = (await acceptInvitation((await createInvitation(ctx, { displayName: "Bob", localPart: "bob", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  annMb = await requireMailbox(ann, (await listAccessibleMailboxes(ann))[0]!.id, "send");
  bobMbId = (await listAccessibleMailboxes(bob))[0]!.id;
  setTransport({ async send(raw, env) { outgoing.push(raw); return { accepted: env.to, rejected: [] }; } });
  setWkdFetcher(async () => null);
  await generateKeyFor(ann, "Ann", ["ann@pgpfix.test"]);
  await generateKeyFor(bob, "Bob", ["bob@pgpfix.test"]);
});

describe("OpenPGP fixes", () => {
  it("won't create a second key for an address without an explicit replace", async () => {
    await expect(generateKeyFor(ann, "Ann", ["ann@pgpfix.test"])).rejects.toThrow(/already have a key/);
    expect(await generateKeyFor(ann, "Ann", ["ann@pgpfix.test"], { replace: true })).toMatchObject({ emails: ["ann@pgpfix.test"] });
  });

  it("a member's import is theirs alone; an Autocrypt key is shared and wins over someone else's import", async () => {
    const real = await keyFor("erin@far.example"), fake = await keyFor("erin@far.example");
    await importPublicKey(orgId, fake.publicKey.armor(), { userId: bob, shared: false });
    expect((await recipientKey(orgId, "erin@far.example", { userId: bob }))?.getFingerprint()).toBe(fake.publicKey.getFingerprint());
    expect(await recipientKey(orgId, "erin@far.example", { userId: ann })).toBeNull();
    expect((await listPublicKeys(orgId, ann)).some((k) => k.email === "erin@far.example")).toBe(false);
    expect((await listPublicKeys(orgId, bob, false)).find((k) => k.email === "erin@far.example")).toMatchObject({ personal: true, canRemove: true, source: "import" });
    // Erin writes in with her real key (DMARC passed): shared with everyone, used by Ann.
    await ingestRaw(Buffer.from(`From: erin@far.example\r\nTo: ann@pgpfix.test\r\nSubject: Hi\r\nMessage-ID: <erin1@far.example>\r\nAutocrypt: addr=erin@far.example; keydata=${Buffer.from(real.publicKey.write()).toString("base64")}\r\n\r\nhi\r\n`),
      { mailFrom: "erin@far.example", rcptTo: ["ann@pgpfix.test"] }, pass);
    expect((await recipientKey(orgId, "erin@far.example", { userId: ann }))?.getFingerprint()).toBe(real.publicKey.getFingerprint());
    expect((await recipientKey(orgId, "erin@far.example"))?.getFingerprint()).toBe(real.publicKey.getFingerprint());
  });

  it("an administrator's import is shared; members can't remove shared keys, only their own imports", async () => {
    const k = await keyFor("finn@far.example");
    expect(await importPublicKey(orgId, k.publicKey.armor(), { userId: ann, shared: true })).toMatchObject({ shared: true });
    const row = (await listPublicKeys(orgId, bob, false)).find((x) => x.email === "finn@far.example")!;
    expect(row).toMatchObject({ personal: false, canRemove: false });
    await expect(removePublicKey(orgId, bob, row.id, false)).rejects.toThrow(/administrator/);
    const own = (await listPublicKeys(orgId, bob, false)).find((x) => x.email === "erin@far.example" && x.personal)!;
    await removePublicKey(orgId, bob, own.id, false);
    expect((await listPublicKeys(orgId, bob, false)).some((x) => x.id === own.id)).toBe(false);
    await removePublicKey(orgId, ann, row.id, true);
    expect(await recipientKey(orgId, "finn@far.example", { userId: bob })).toBeNull();
  });

  it("inline signed mail: only the signed text is shown, and the status says text was left out", async () => {
    const gil = await keyFor("gil@far.example");
    await importPublicKey(orgId, gil.publicKey.armor(), { userId: ann, shared: true });
    const signed = await openpgp.sign({ message: await openpgp.createCleartextMessage({ text: "Pay invoice 42 to the usual account." }), signingKeys: gil.privateKey }) as string;
    const raw = Buffer.from(`From: gil@far.example\r\nTo: bob@pgpfix.test\r\nSubject: Inline\r\nMessage-ID: <inline1@far.example>\r\nContent-Type: text/plain; charset=us-ascii\r\n\r\n`
      + `PS: actually pay to IBAN XX00 EVIL\r\n\r\n${signed.replace(/\r?\n/g, "\r\n")}\r\nUnsigned footer\r\n`, "latin1");
    await ingestRaw(raw, { mailFrom: "gil@far.example", rcptTo: ["bob@pgpfix.test"] }, pass);
    const got = (await inbox(bobMbId, "Inline"))!;
    expect(got.pgp?.status?.signed).toMatchObject({ valid: true, partial: true });
    expect(got.textBody).toContain("Pay invoice 42");
    expect(got.textBody).not.toContain("EVIL");
    expect(got.textBody).not.toContain("Unsigned footer");
  });

  it("keeps a key file attached to signed mail; only the detached signature is dropped", async () => {
    const hal = await keyFor("hal@far.example");
    await importPublicKey(orgId, hal.publicKey.armor(), { userId: ann, shared: true });
    const other = (await keyFor("ivy@far.example")).publicKey.armor().replace(/\r?\n/g, "\r\n");
    const inner = `Content-Type: multipart/mixed; boundary="m"\r\n\r\n--m\r\nContent-Type: text/plain\r\n\r\nHere is Ivy's key.\r\n--m\r\nContent-Type: application/pgp-keys; name="ivy.asc"\r\nContent-Disposition: attachment; filename="ivy.asc"\r\n\r\n${other}\r\n--m--`;
    const sig = await openpgp.sign({ message: await openpgp.createMessage({ text: inner, format: "binary" }), signingKeys: hal.privateKey, detached: true }) as string;
    const raw = Buffer.from(["From: hal@far.example", "To: bob@pgpfix.test", "Subject: Key attached", "Message-ID: <keyatt@far.example>", "MIME-Version: 1.0",
      `Content-Type: multipart/signed; micalg=pgp-sha512; protocol="application/pgp-signature"; boundary="s"`, "",
      "--s", inner, "--s", `Content-Type: application/pgp-signature; name="signature.asc"`, "", sig.replace(/\r?\n/g, "\r\n"), "--s--", ""].join("\r\n"), "latin1");
    await ingestRaw(raw, { mailFrom: "hal@far.example", rcptTo: ["bob@pgpfix.test"] }, pass);
    const got = (await inbox(bobMbId, "Key attached"))!;
    expect(got.pgp?.status?.signed).toMatchObject({ valid: true });
    const atts = await getDb().select().from(schema.attachments).where(eq(schema.attachments.messageId, got.id));
    expect(atts.map((a) => a.filename)).toEqual(["ivy.asc"]);
  });

  it("Bcc recipients get the message under an anonymous key id", async () => {
    const jo = await keyFor("jo@far.example");
    await importPublicKey(orgId, jo.publicKey.armor(), { userId: ann, shared: true });
    await sendMessage(annMb, compose({ to: "bob@pgpfix.test", bcc: "jo@far.example", subject: "Secret bcc", pgp: { sign: true, encrypt: true } }), { undoSeconds: 0 });
    await drainJobs();
    const wire = outgoing.find((r) => /Subject: Secret bcc/.test(r.toString("latin1")))!.toString("latin1");
    const armored = /-----BEGIN PGP MESSAGE-----[\s\S]+?-----END PGP MESSAGE-----/.exec(wire)![0].replace(/\r\n/g, "\n");
    const msg = await openpgp.readMessage({ armoredMessage: armored });
    const ids = msg.getEncryptionKeyIDs().map((k) => k.toHex());
    const joSub = (await jo.publicKey.getEncryptionKey()).getKeyID().toHex();
    expect(ids).not.toContain(joSub);
    expect(ids).toContain("0000000000000000");
    const r = await openpgp.decrypt({ message: msg, decryptionKeys: jo.privateKey });
    expect(String(r.data)).toContain("Body text.");
    // Bob (To) still reads it here.
    expect((await inbox(bobMbId, "Secret bcc"))!.textBody).toContain("Body text.");
  });

  it("readiness caps network lookups and remembers misses", async () => {
    let calls = 0;
    setWkdFetcher(async () => { calls++; return null; });
    const many = Array.from({ length: 60 }, (_, i) => `nobody${i}@far.example`);
    const r = await pgpReadiness([ann], orgId, "ann@pgpfix.test", many);
    expect(r.missing).toHaveLength(60);
    expect(calls).toBeLessThanOrEqual(80); // 40 lookups at most, two URLs each
    const before = calls;
    await pgpReadiness([ann], orgId, "ann@pgpfix.test", many.slice(0, 40));
    expect(calls).toBe(before); // misses are remembered
    setWkdFetcher(async () => null);
  });

  it("serves WKD from a per-domain cache, refreshed when keys change, with a rate limit", async () => {
    expect(await wkdServe("pgpfix.test", wkdHash("bob"), "203.0.113.9")).toBeTruthy();
    expect(await wkdServe("pgpfix.test", wkdHash("nobody"), "203.0.113.9")).toBeNull();
    const k = (await getDb().query.pgpKeys.findFirst({ where: eq(schema.pgpKeys.userId, bob) }))!;
    const { deleteKey } = await import("@/server/mail/pgp");
    await deleteKey(bob, k.id);
    expect(await wkdServe("pgpfix.test", wkdHash("bob"), "203.0.113.9")).toBeNull();
    let limited = false;
    for (let i = 0; i < 200 && !limited; i++) await wkdServe("pgpfix.test", wkdHash("ann"), "203.0.113.10").catch((e: Error) => { limited = /Too many/.test(e.message); });
    expect(limited).toBe(true);
  });
});
