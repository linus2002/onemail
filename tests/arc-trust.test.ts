import "./helpers";
import { generateKeyPairSync } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { authenticate, sealMessage } from "mailauth";
import { dkimSign } from "mailauth/lib/dkim/sign";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { adminContext } from "@/server/admin/admin";
import { updateSpamSettings } from "@/server/admin/policies";
import { createMailauthAuthenticator, ingestRaw } from "@/server/mail/ingest";
import { arcVouch, parseAar, sealerTrusted, type ArcInfo } from "@/server/mail/arc";
import { HeuristicClassifier } from "@/server/mail/spam";
import { getDb, schema } from "@/server/db";

// ------------------------------------------------------------------ pure rules
describe("ARC trust rules", () => {
  it("reads dmarc and header.from from ARC-Authentication-Results, ignoring comments", () => {
    const aar = "ARC-Authentication-Results: i=2; mx.google.com;\r\n       dkim=pass header.i=@lists.example;\r\n"
      + "       arc=pass (i=1 spf=pass dkim=pass dmarc=fail fromdomain=evil.example);\r\n       spf=pass smtp.mailfrom=lists.example;\r\n"
      + "       dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=Bank.Example";
    expect(parseAar(aar)).toEqual({ dmarc: "pass", headerFrom: "bank.example" });
    expect(parseAar("i=1; mx.example; spf=fail (note: dmarc=pass header.from=x.example) smtp.mailfrom=a.example")).toEqual({});
  });

  it("trusts a sealer domain and its subdomains, not look-alikes", () => {
    expect(sealerTrusted("google.com", ["google.com"])).toBe(true);
    expect(sealerTrusted("arc.google.com.", ["google.com"])).toBe(true);
    expect(sealerTrusted("evilgoogle.com", ["google.com"])).toBe(false);
    expect(sealerTrusted("google.com.evil.example", ["google.com"])).toBe(false);
  });

  it("only counts results recorded by trusted hops, walking back from the newest", () => {
    const hop = (i: number, sealer: string, dmarc: string, headerFrom = "bank.example") => ({ i, sealer, dmarc, headerFrom });
    const chain = (...hops: ReturnType<typeof hop>[]): ArcInfo => ({ result: "pass", hops });
    // List (i=1) saw DMARC pass; Gmail (i=2) saw it already broken.
    const listThenGmail = chain(hop(1, "lists.example", "pass"), hop(2, "google.com", "fail"));
    expect(arcVouch(listThenGmail, "bank.example", ["google.com", "lists.example"])).toBe("lists.example");
    expect(arcVouch(listThenGmail, "bank.example", ["google.com"])).toBeNull(); // the pass came from an untrusted hop
    expect(arcVouch(listThenGmail, "bank.example", ["lists.example"])).toBeNull(); // the newest hop isn't trusted
    expect(arcVouch(chain(hop(1, "lists.example", "pass")), "other.example", ["lists.example"])).toBeNull(); // different From domain
    expect(arcVouch({ ...chain(hop(1, "lists.example", "pass")), result: "fail" }, "bank.example", ["lists.example"])).toBeNull(); // broken chain
    expect(arcVouch(chain(hop(1, "lists.example", "pass")), "bank.example", [])).toBeNull();
  });

  it("drops every authentication penalty for a vouched message, and nothing else", () => {
    const c = new HeuristicClassifier();
    const base = { from: "ceo@bank.example", subject: "Hello", text: "hi", html: null, headers: new Map([["message-id", "1"], ["date", "d"]]), recipientCount: 1, lists: { allow: [], block: [], trusted: [], reject: [] } };
    const auth = { spf: "fail", dkim: "fail", dmarc: "fail", dmarcPolicy: "reject", arc: { result: "pass", hops: [{ i: 1, sealer: "lists.example", dmarc: "pass", headerFrom: "bank.example" }] } };
    const strict = { spfFail: "reject" as const, dkimFail: "reject" as const };
    expect(c.classify({ ...base, auth, policy: strict }).action).toBe("reject");
    const v = c.classify({ ...base, auth, policy: { ...strict, trustedArcSealers: ["lists.example"] } });
    expect(v).toMatchObject({ action: "deliver", score: 0, arcOverride: "lists.example" });
    expect(v.reasons).toEqual(["authentication failures ignored: trusted forwarder lists.example (ARC) saw DMARC pass"]);
    // Content scoring still applies.
    expect(c.classify({ ...base, subject: "YOU HAVE WON!!!", auth, policy: { trustedArcSealers: ["lists.example"] } }).action).toBe("spam");
  });
});

// ------------------------------------------------------------------ a real ARC chain, end to end
const key = () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), dns: `v=DKIM1; k=rsa; p=${publicKey.export({ type: "spki", format: "der" }).toString("base64")}` };
};
const bankKey = key(), listKey = key(), evilKey = key();
const TXT: Record<string, string> = {
  "s1._domainkey.bank.example": bankKey.dns,
  "_dmarc.bank.example": "v=DMARC1; p=reject",
  "bank.example": "v=spf1 ip4:198.51.100.1 -all",
  "arc._domainkey.lists.example": listKey.dns,
  "lists.example": "v=spf1 ip4:203.0.113.5 -all",
  "arc._domainkey.evil.example": evilKey.dns,
  "evil.example": "v=spf1 ip4:192.0.2.66 -all",
};
const resolver = async (name: string, rr: string) => {
  const v = rr === "TXT" ? TXT[name.toLowerCase()] : undefined;
  if (v) return [[v]];
  throw Object.assign(new Error(`queryTxt ENOTFOUND ${name}`), { code: "ENOTFOUND" });
};
const authenticator = createMailauthAuthenticator({ resolver });

const original = (subject: string) => [
  "From: CEO <ceo@bank.example>", "To: team@lists.example", `Subject: ${subject}`, `Message-ID: <${crypto.randomUUID()}@bank.example>`,
  `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "", "Quarterly numbers are in.", "",
].join("\r\n");

/** bank.example sends to a list; the list checks it, tags the subject, adds a footer and ARC-seals it as `sealer`. */
async function throughList(subject: string, sealer: { domain: string; pem: string; ip: string }) {
  const signed = (await dkimSign(original(subject), { signatureData: [{ signingDomain: "bank.example", selector: "s1", privateKey: bankKey.pem }] })).signatures + original(subject);
  const seen = await authenticate(signed, { ip: "198.51.100.1", helo: "mail.bank.example", sender: "ceo@bank.example", mta: `mx.${sealer.domain}`, resolver } as Parameters<typeof authenticate>[1]);
  expect(seen.dmarc && seen.dmarc.status.result).toBe("pass"); // the list saw a genuine message
  const modified = signed.replace(`Subject: ${subject}`, `Subject: [team] ${subject}`).replace(/\r\n$/, "\r\n--\r\nTeam list footer\r\n");
  if (!seen.arc) throw new Error("no ARC result");
  const seal = await sealMessage(modified, { signingDomain: sealer.domain, selector: "arc", privateKey: sealer.pem, authResults: seen.arc.authResults, cv: seen.arc.status.result });
  return Buffer.concat([Buffer.from(seal), Buffer.from(modified)]);
}

describe("trusted forwarders end to end", () => {
  let orgCtx: Awaited<ReturnType<typeof adminContext>>;
  let mailboxId: string;
  const deliver = (raw: Buffer, ip = "203.0.113.5", from = "bounces@lists.example") =>
    ingestRaw(raw, { mailFrom: from, rcptTo: ["dee@acme.test"], remoteIp: ip, heloHost: "mail.lists.example" }, { authenticator });
  const stored = (subject: string) => getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) });

  beforeAll(async () => {
    await resetDb();
    const r = await register({ orgName: "Acme", domain: "acme.test", localPart: "dee", displayName: "Dee", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    orgCtx = await adminContext(r.user.id);
    mailboxId = r.mailbox.id;
  });

  it("parses the real chain: the list saw DMARC pass, we see a failure", async () => {
    const auth = await authenticator(await throughList("Numbers", { domain: "lists.example", pem: listKey.pem, ip: "203.0.113.5" }), { mailFrom: "bounces@lists.example", rcptTo: [], remoteIp: "203.0.113.5" });
    // The footer broke bank.example's DKIM body hash (mailauth reports that as "neutral").
    expect(auth).toMatchObject({ dkim: "neutral", dmarc: "fail", dmarcPolicy: "reject", arc: { result: "pass", hops: [{ i: 1, sealer: "lists.example", dmarc: "pass", headerFrom: "bank.example" }] } });
  });

  it("rejects list mail from a p=reject domain until the list is trusted", async () => {
    const [before] = await deliver(await throughList("Before trust", { domain: "lists.example", pem: listKey.pem, ip: "203.0.113.5" }));
    expect(before).toMatchObject({ status: "rejected", reason: expect.stringMatching(/DMARC policy/) });

    await updateSpamSettings(orgCtx, { trustedArcSealers: ["Lists.Example", "lists.example"] });
    const [after] = await deliver(await throughList("After trust", { domain: "lists.example", pem: listKey.pem, ip: "203.0.113.5" }));
    expect(after!.status).toBe("delivered");
    const msg = await stored("[team] After trust");
    expect(msg!.authResults).toMatchObject({ dmarc: "fail", arc: "pass", dmarcOverride: "arc:lists.example" });
    const folder = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, msg!.folderId) });
    expect(folder!.kind).toBe("inbox");
  });

  it("still rejects when the sealed message was changed afterwards", async () => {
    const sealed = await throughList("Tampered", { domain: "lists.example", pem: listKey.pem, ip: "203.0.113.5" });
    const tampered = Buffer.from(sealed.toString().replace("Quarterly numbers are in.", "Wire $40,000 today."));
    expect((await deliver(tampered))[0]!.status).toBe("rejected");
  });

  it("ignores a valid chain from a sealer nobody trusted", async () => {
    const forged = await throughList("Evil", { domain: "evil.example", pem: evilKey.pem, ip: "192.0.2.66" });
    expect((await deliver(forged, "192.0.2.66", "x@evil.example"))[0]!.status).toBe("rejected");
  });

  it("validates the trusted forwarder list", async () => {
    await expect(updateSpamSettings(orgCtx, { trustedArcSealers: ["not a domain"] })).rejects.toThrow(/Enter a domain/);
    expect((await updateSpamSettings(orgCtx, { trustedArcSealers: ["@Google.com.", "google.com"] })).trustedArcSealers).toEqual(["google.com"]);
  });
});
