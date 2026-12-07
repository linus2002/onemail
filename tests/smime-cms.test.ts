import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { X509Certificate } from "node:crypto";
import { decryptEnveloped, encryptEnveloped, envelopedFor, readPkcs12, signDetached, verifySignedData } from "@/server/mail/smime-cms";

const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, "fixtures", "smime", name));
const alice = () => readPkcs12(fixture("alice.p12"), "alice-pass");
const bob = () => readPkcs12(fixture("bob-3des.p12"), "bob-pass");
/** The base64 body of a single-part S/MIME message, decoded. */
const p7Body = (mime: Buffer) => Buffer.from(mime.toString("latin1").split(/\r?\n\r?\n/).slice(1).join("\n").replace(/[^A-Za-z0-9+/=]/g, ""), "base64");

describe("PKCS #12 import", () => {
  it("reads current (AES / PBKDF2) and older (3DES) files, with the chain", () => {
    const a = alice();
    expect(a.cert.subject).toContain("CN=Alice");
    expect(a.key.asymmetricKeyType).toBe("rsa");
    expect(a.chain.map((c) => c.subject)).toEqual(["CN=Relaymail Test S-MIME CA"]);
    expect(bob().cert.subject).toContain("CN=Bob");
  });

  it("explains wrong passwords and RC2 files", () => {
    expect(() => readPkcs12(fixture("alice.p12"), "nope")).toThrow(/Wrong password/);
    expect(() => readPkcs12(fixture("carol-rc2.p12"), "carol-pass")).toThrow(/RC2 or RC4/);
    expect(() => readPkcs12(Buffer.from("not a pfx"), "x")).toThrow(/isn't a \.p12/);
  });
});

describe("signatures", () => {
  it("verifies a signature made by OpenSSL", () => {
    const mime = fixture("bob-signed.p7s.mime").toString("latin1");
    const boundary = /boundary="([^"]+)"/.exec(mime)![1]!;
    const parts = mime.split(`--${boundary}`);
    const content = Buffer.from(parts[1]!.replace(/^\r?\n/, "").replace(/\r?\n$/, "").replace(/\r?\n/g, "\r\n"), "latin1");
    const sig = p7Body(Buffer.from(parts[2]!, "latin1"));
    const v = verifySignedData(sig, content);
    expect(v.valid).toBe(true);
    expect(v.signer!.subject).toContain("CN=Bob");
    expect(v.signingTime).toBeInstanceOf(Date);
    expect(verifySignedData(sig, Buffer.concat([content, Buffer.from("x")]))).toMatchObject({ valid: false, reason: "The message was changed after it was signed" });
  });

  it("signs in a way it (and the signed data) can verify, and detects tampering", () => {
    const a = alice();
    const content = Buffer.from("Content-Type: text/plain\r\n\r\nHi Bob\r\n");
    const sig = signDetached(content, { cert: a.cert, key: a.key, chain: a.chain });
    const v = verifySignedData(sig, content);
    expect(v).toMatchObject({ valid: true });
    expect(v.signer!.fingerprint256).toBe(a.cert.fingerprint256);
    expect(v.certificates).toHaveLength(2);
    // A different key's signature over the same digest attributes doesn't pass.
    const forged = Buffer.from(sig);
    forged[forged.length - 10] = forged[forged.length - 10]! ^ 0xff;
    expect(verifySignedData(forged, content).valid).toBe(false);
  });
});

describe("encryption", () => {
  it("decrypts what OpenSSL encrypted (PKCS #1 v1.5 and OAEP)", () => {
    const a = alice();
    for (const f of ["to-alice-pkcs1.mime", "to-alice-oaep.mime"]) {
      const plain = decryptEnveloped(p7Body(fixture(f)), [{ cert: a.cert, key: a.key }]).toString();
      expect(plain).toContain("Hello Alice, this is Bob.");
    }
  });

  it("encrypts for several recipients, each of whom can decrypt; others can't", () => {
    const a = alice(), b = bob();
    const p7 = encryptEnveloped(Buffer.from("secret plans"), [a.cert, b.cert]);
    expect(decryptEnveloped(p7, [{ cert: a.cert, key: a.key }]).toString()).toBe("secret plans");
    expect(decryptEnveloped(p7, [{ cert: b.cert, key: b.key }]).toString()).toBe("secret plans");
    expect(envelopedFor(p7, [a.cert, b.cert, new X509Certificate(fixture("ca.crt"))])).toHaveLength(2);
    const only = encryptEnveloped(Buffer.from("x"), [b.cert]);
    expect(() => decryptEnveloped(only, [{ cert: a.cert, key: a.key }])).toThrow(/wasn't encrypted for any of your certificates/);
  });
});

describe("elliptic-curve recipients (ECDH, RFC 5753)", () => {
  it("decrypts what OpenSSL encrypted to an EC certificate", () => {
    const d = readPkcs12(fixture("dave-ec.p12"), "dave-pass");
    expect(d.key.asymmetricKeyType).toBe("ec");
    expect(decryptEnveloped(p7Body(fixture("to-dave-ec.mime")), [{ cert: d.cert, key: d.key }]).toString()).toContain("Hello Dave, elliptic curves.");
  });

  it("encrypts to RSA and EC recipients together; each can decrypt", () => {
    const a = alice(), d = readPkcs12(fixture("dave-ec.p12"), "dave-pass");
    const p7 = encryptEnveloped(Buffer.from("mixed"), [a.cert, d.cert]);
    expect(decryptEnveloped(p7, [{ cert: d.cert, key: d.key }]).toString()).toBe("mixed");
    expect(decryptEnveloped(p7, [{ cert: a.cert, key: a.key }]).toString()).toBe("mixed");
    expect(envelopedFor(p7, [a.cert, d.cert])).toHaveLength(2);
  });
});
