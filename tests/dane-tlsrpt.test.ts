import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { createHash, X509Certificate } from "node:crypto";
import type { AddressInfo } from "node:net";
import nodemailer from "nodemailer";
import { SMTPServer } from "smtp-server";
import { simpleParser } from "mailparser";
import { resetDb } from "./helpers";
import { buildQuery, daneFor, daneTlsOptions, matchesTlsa, parseResponse, probeCertificates, setRawDns, type DnsAnswer, type Tlsa } from "@/server/mail/dane";
import { buildReport, recordTlsSession, resultType, sendTlsReports } from "@/server/mail/tls-report";
import { getDb, schema } from "@/server/db";

const fixture = (name: string) => readFileSync(path.join(import.meta.dirname, "fixtures", "smime", name));
const spkiSha256 = (c: X509Certificate) => createHash("sha256").update(c.publicKey.export({ format: "der", type: "spki" })).digest();
const selfCert = new X509Certificate(fixture("mx-self.crt")), caCert = new X509Certificate(fixture("ca.crt")), serverCert = new X509Certificate(fixture("mx-server.crt"));

describe("DNS with DNSSEC status", () => {
  it("asks with DO and AD, and reads the AD flag and TLSA answers", () => {
    const q = buildQuery("_25._tcp.mx.dane.test", 52, 0x1234);
    expect(q.readUInt16BE(2) & 0x0120).toBe(0x0120);
    // A response: same id, QR+RD+RA+AD, one question, one TLSA answer (3 1 1 <32 bytes>).
    const tlsa = Buffer.concat([Buffer.from([3, 1, 1]), Buffer.alloc(32, 0xab)]);
    const question = q.subarray(12, q.length - 11);
    const answer = Buffer.concat([Buffer.from([0xc0, 0x0c, 0, 52, 0, 1, 0, 0, 0x0e, 0x10, 0, tlsa.length]), tlsa]);
    const header = Buffer.from([0x12, 0x34, 0x81, 0xa0, 0, 1, 0, 1, 0, 0, 0, 0]);
    const r = parseResponse(Buffer.concat([header, question, answer]), 0x1234);
    expect(r).toMatchObject({ secure: true, rcode: 0, truncated: false });
    expect(r.records[0]!.data.equals(tlsa)).toBe(true);
    expect(() => parseResponse(Buffer.concat([header, question, answer]), 0x9999)).toThrow(/another query/);
  });

  it("applies DANE only when both MX and TLSA are DNSSEC-signed", async () => {
    const tlsaData = Buffer.concat([Buffer.from([3, 1, 1]), spkiSha256(selfCert)]);
    let mxSecure = true, tlsaSecure = true;
    setRawDns(async (_name, type): Promise<DnsAnswer> => type === 15 ? { secure: mxSecure, rcode: 0, records: [] }
      : { secure: tlsaSecure, rcode: 0, records: [{ type: 52, data: tlsaData, rdOffset: 0, message: tlsaData }] });
    expect(await daneFor("dane.test", "mx.dane.test.")).toMatchObject({ unusable: false, records: [{ usage: 3, selector: 1, matching: 1 }] });
    mxSecure = false;
    expect(await daneFor("dane.test", "mx.dane.test")).toBeNull();
    mxSecure = true; tlsaSecure = false;
    expect(await daneFor("dane.test", "mx.dane.test")).toBeNull();
    setRawDns(null);
  });
});

describe("matching certificates to TLSA", () => {
  it("DANE-EE matches the leaf whatever its names; DANE-TA needs the chain and the name", () => {
    const ee: Tlsa = { usage: 3, selector: 1, matching: 1, data: spkiSha256(selfCert) };
    expect(matchesTlsa([selfCert], [ee], ["other.example"])).toBe(true);
    expect(matchesTlsa([serverCert], [ee], ["mx.dane.test"])).toBe(false);
    const fullCert: Tlsa = { usage: 3, selector: 0, matching: 0, data: selfCert.raw };
    expect(matchesTlsa([selfCert], [fullCert], [])).toBe(true);
    const ta: Tlsa = { usage: 2, selector: 0, matching: 1, data: createHash("sha256").update(caCert.raw).digest() };
    expect(matchesTlsa([serverCert, caCert], [ta], ["mx.dane.test"])).toBe(true);
    expect(matchesTlsa([serverCert, caCert], [ta], ["wrong.dane.test"])).toBe(false);
    expect(matchesTlsa([serverCert], [ta], ["mx.dane.test"])).toBe(false); // anchor not presented
  });
});

describe("delivering to a DANE host", () => {
  let server: SMTPServer, port = 0;
  const received: string[] = [];
  beforeAll(async () => {
    server = new SMTPServer({ key: fixture("mx-self.key"), cert: fixture("mx-self.crt"), authOptional: true, logger: false, disabledCommands: ["AUTH"],
      onData(stream, _s, cb) { const c: Buffer[] = []; stream.on("data", (d: Buffer) => c.push(d)); stream.on("end", () => { received.push(Buffer.concat(c).toString()); cb(); }); } });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("probes the certificate, then delivers pinned to it over TLS", async () => {
    const probe = await probeCertificates("127.0.0.1", { port, helo: "mx.test" });
    expect(probe.chain[0]!.fingerprint256).toBe(selfCert.fingerprint256);
    expect(probe.authorized).toBe(false);
    const opts = await daneTlsOptions("dane.test", "127.0.0.1", [{ usage: 3, selector: 1, matching: 1, data: spkiSha256(selfCert) }], "mx.test", port);
    expect(opts).toMatchObject({ requireTLS: true, opportunisticTLS: false, tls: { rejectUnauthorized: true, ca: [selfCert.toString()] } });
    const t = nodemailer.createTransport({ host: "127.0.0.1", port, secure: false, ...opts, tls: { ...opts.tls, servername: undefined } });
    await t.sendMail({ envelope: { from: "a@mx.test", to: ["b@dane.test"] }, raw: "From: a@mx.test\r\nTo: b@dane.test\r\nSubject: DANE\r\n\r\nhello\r\n" });
    expect(received.at(-1)).toContain("Subject: DANE");
  });

  it("refuses a server whose certificate doesn't match the TLSA records", async () => {
    const wrong: Tlsa = { usage: 3, selector: 1, matching: 1, data: spkiSha256(serverCert) };
    await expect(daneTlsOptions("dane.test", "127.0.0.1", [wrong], "mx.test", port)).rejects.toMatchObject({ resultType: "validation-failure" });
  });
});

describe("TLS reports we send", () => {
  beforeAll(async () => { await resetDb(); await getDb().delete(schema.tlsRptSessions); });

  it("classifies failures", () => {
    expect(resultType(Object.assign(new Error("certificate has expired"), { code: "CERT_HAS_EXPIRED" }))).toBe("certificate-expired");
    expect(resultType(new Error("Hostname/IP does not match certificate's altnames"))).toBe("certificate-host-mismatch");
    expect(resultType(Object.assign(new Error("x"), { resultType: "starttls-not-supported" }))).toBe("starttls-not-supported");
  });

  it("counts sessions per day and sends yesterday's report to the domain's rua, once", async () => {
    const policy = { type: "sts" as const, strings: ["version: STSv1", "mode: enforce", "mx: mx.far.test", "max_age: 86400"] };
    await recordTlsSession("far.test", policy, "mx.far.test.", true);
    await recordTlsSession("far.test", policy, "mx.far.test", true);
    await recordTlsSession("far.test", policy, "mx.far.test", false, "certificate-expired");
    // Make it yesterday's.
    const yesterday = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
    await getDb().update(schema.tlsRptSessions).set({ day: yesterday });
    const rows = await getDb().select().from(schema.tlsRptSessions);
    expect(buildReport("far.test", yesterday, rows).policies[0]).toMatchObject({
      summary: { "total-successful-session-count": 2, "total-failure-session-count": 1 },
      "failure-details": [{ "result-type": "certificate-expired", "receiving-mx-hostname": "mx.far.test", "failed-session-count": 1 }],
    });
    const mails: { to: string; raw: Buffer }[] = [];
    const transport = { mail: async (to: string, raw: Buffer) => { mails.push({ to, raw }); }, post: async () => 200,
      txt: async (name: string) => (name === "_smtp._tls.far.test" ? [["v=TLSRPTv1; rua=mailto:tls@far.test"]] : []) };
    expect(await sendTlsReports(transport)).toEqual({ sent: 1 });
    expect(mails[0]!.to).toBe("tls@far.test");
    const parsed = await simpleParser(mails[0]!.raw);
    expect(parsed.headers.get("tls-report-domain")).toBe("far.test");
    const att = parsed.attachments[0]!;
    expect(att.contentType).toBe("application/tlsrpt+gzip");
    expect(JSON.parse(gunzipSync(att.content).toString())).toMatchObject({ "date-range": { "start-datetime": `${yesterday}T00:00:00Z` }, policies: [{ policy: { "policy-domain": "far.test", "policy-type": "sts" } }] });
    expect(await sendTlsReports(transport)).toEqual({ sent: 0 });
  });
});
