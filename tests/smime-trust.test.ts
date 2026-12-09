import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { X509Certificate } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { adminContext } from "@/server/admin/admin";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { addTrustedCa, listPublicCertificates, setCrlFetcher, type SmimeStatus } from "@/server/mail/smime";
import { checkCrl, crlUrls } from "@/server/mail/smime-cms";
import { getDb, schema } from "@/server/db";

const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, "fixtures", "smime", name));
let ctx: Awaited<ReturnType<typeof adminContext>>, mailboxId: string;
const crlRequests: string[] = [];
const crl = "empty.crl";

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Trust", domain: "smime.test", localPart: "alice", displayName: "Alice", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await adminContext(r.user.id);
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  setCrlFetcher(async (url) => { crlRequests.push(url); return fixture(crl); });
});

/** Delivers a fixture message from outside under a new subject; returns its S/MIME status. */
async function receive(file: string, subject: string) {
  const raw = Buffer.from(fixture(file).toString("latin1").replace(/^Subject: .*$/m, `Subject: ${subject}`), "latin1");
  await ingestRaw(raw, { mailFrom: "x@smime.test", rcptTo: ["alice@smime.test"], remoteIp: "198.51.100.1" }, { authenticator: async () => ({}) });
  const m = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) });
  return (m!.smime as { status: SmimeStatus }).status.signed!;
}

describe("revocation lists (CRL)", () => {
  it("finds the CRL address and checks the list's signature and entries", () => {
    const erin = new X509Certificate(fixture("erin.crt")), ca = new X509Certificate(fixture("ca.crt")), bob = new X509Certificate(fixture("bob.crt"));
    expect(crlUrls(erin)).toEqual(["http://crl.smime.test/ca.crl"]);
    expect(crlUrls(bob)).toEqual([]);
    expect(checkCrl(fixture("erin-revoked.crl"), erin, ca)).toMatchObject({ ok: true, revoked: true });
    expect(checkCrl(fixture("empty.crl"), erin, ca)).toMatchObject({ ok: true, revoked: false });
    expect(checkCrl(fixture("erin-revoked.crl"), bob, ca)).toMatchObject({ ok: true, revoked: false });
    // A CRL checked against the wrong authority's key fails.
    expect(checkCrl(fixture("empty.crl"), erin, bob)).toMatchObject({ ok: false });
  });
});

describe("an organization's own trusted authorities", () => {
  it("unknown authority: valid signature, not trusted, no revocation lookup", async () => {
    const s = await receive("erin-signed.mime", "Before trusting");
    expect(s).toMatchObject({ valid: true, trusted: false, fromMatches: true });
    expect(s.revocation).toBeUndefined();
    expect(crlRequests).toEqual([]); // CRL addresses from untrusted certificates are never fetched
  });

  it("once the admin trusts the authority, its certificates are trusted, after checking the CRL", async () => {
    await expect(addTrustedCa(ctx, fixture("erin.crt").toString())).rejects.toThrow(/isn't a certificate authority/);
    await addTrustedCa(ctx, fixture("ca.crt").toString());
    const s = await receive("erin-signed.mime", "After trusting");
    expect(s).toMatchObject({ valid: true, trusted: true, revocation: "good" });
    expect(crlRequests).toEqual(["http://crl.smime.test/ca.crl"]);
  });

  it("a revoked certificate isn't trusted, and isn't kept for encrypting to its owner", async () => {
    setCrlFetcher(async () => fixture("erin-revoked.crl"));
    await getDb().delete(schema.smimePublicCerts);
    const s = await receive("erin-signed.mime", "After revocation");
    expect(s).toMatchObject({ valid: true, trusted: false, revocation: "revoked", reason: "The signer's certificate was revoked by its authority" });
    expect((await listPublicCertificates(ctx.orgId)).map((c) => c.email)).not.toContain("erin@smime.test");
  });
});
