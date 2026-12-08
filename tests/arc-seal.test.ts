import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { authenticate } from "mailauth";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { deliverRedirect, setTransport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { authResultsFor, sealForwarded } from "@/server/mail/arc-seal";
import { encryptSecret } from "@/server/security/crypto";
import { getDb, schema } from "@/server/db";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const pubB64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
// DNS for the check: our selector's key, nothing else.
const resolver = async (name: string, type: string) => {
  if (type === "TXT" && name === "arc1._domainkey.fwd.test") return [[`v=DKIM1; k=rsa; p=${pubB64}`]];
  throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
};
const original = Buffer.from("From: Vendor <billing@vendor.example>\r\nTo: ann@fwd.test\r\nSubject: Invoice 42\r\nMessage-ID: <inv42@vendor.example>\r\nDate: Mon, 1 Jan 2024 10:00:00 +0000\r\n\r\nPlease pay.\r\n");
const wire: Buffer[] = [];

let mailboxId: string;
beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Fwd", domain: "fwd.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  await getDb().update(schema.domains).set({ dkimSelector: "arc1", dkimPrivateKeyEnc: encryptSecret(privPem), dkimPublicKey: pubB64, verifiedAt: new Date(), dkimVerifiedAt: new Date() }).where(eq(schema.domains.name, "fwd.test"));
  setTransport({ async send(raw, env) { wire.push(raw); return { accepted: env.to, rejected: [] }; } });
});

describe("ARC sealing of forwarded mail", () => {
  it("records what we saw, and receivers can verify the seal", async () => {
    expect(authResultsFor({ spf: "pass", dkim: "pass", dmarc: "pass" }, "bounce@vendor.example", "billing@vendor.example"))
      .toMatch(/spf=pass smtp\.mailfrom=vendor\.example;[\s\S]*dkim=pass header\.d=vendor\.example;[\s\S]*dmarc=pass header\.from=vendor\.example/);
    const sealed = await sealForwarded(original, { domainName: "fwd.test", keySelector: "arc1", privateKey: privPem }, { spf: "pass", dkim: "pass", dmarc: "pass" }, "bounce@vendor.example", "billing@vendor.example");
    const text = sealed.toString("latin1");
    expect(text).toMatch(/^ARC-Seal: i=1; a=rsa-sha256; t=\d+; cv=none; d=fwd\.test; s=arc1;/m);
    expect(text).toMatch(/^ARC-Message-Signature: i=1;/m);
    expect(text).toMatch(/^ARC-Authentication-Results: i=1;[\s\S]*dmarc=pass/m);
    const check = await authenticate(sealed, { resolver: resolver as never, ip: "198.51.100.1", helo: "mx.fwd.test", sender: "ann@fwd.test", mta: "mx.receiver.example" });
    expect(check.arc && check.arc.status.result).toBe("pass");
  });

  it("leaves mail unchanged without a published key", async () => {
    expect(await sealForwarded(original, undefined, { spf: "pass" }, null, null)).toBe(original);
  });

  it("account forwarding to outside sends the sealed message", async () => {
    await getDb().update(schema.mailboxes).set({ forwardEnabled: true }).where(eq(schema.mailboxes.id, mailboxId));
    await getDb().insert(schema.forwardingAddresses).values({ mailboxId, address: "ann@home.example", verifiedAt: new Date() });
    await ingestRaw(original, { mailFrom: "bounce@vendor.example", rcptTo: ["ann@fwd.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    const msg = (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, "Invoice 42")) }))!;
    wire.length = 0;
    await deliverRedirect({ mailboxId, messageId: msg.id, to: ["ann@home.example"] }, 1);
    const out = wire.at(-1)!.toString("latin1");
    expect(out).toMatch(/^ARC-Seal: i=1;[^\r\n]*d=fwd\.test/m);
    expect(out).toMatch(/^Resent-From: ann@fwd\.test/m);
  });
});
