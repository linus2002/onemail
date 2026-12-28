import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import MailComposer from "nodemailer/lib/mail-composer";
import { resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { adminContext } from "@/server/admin/admin";
import { checkDomainDns, recordsFor, setMtaSts, type Resolvers } from "@/server/admin/domain-dns";
import { parseDmarcReport, parseTlsReport, reportSummary, unzip } from "@/server/admin/mail-reports";
import { applyStsPolicy, mxMatches, parsePolicy, policyForHost, setStsDeps, stsPolicyFor, stsRecordId } from "@/server/mail/mta-sts";
import { ingestRaw } from "@/server/mail/ingest";
import { ZipWriter } from "@/server/platform/zip";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
let admin: Awaited<ReturnType<typeof adminContext>>;
let domainId: string;

beforeAll(async () => {
  await resetDb();
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: "a-very-strong-password" }, client);
  admin = await adminContext(a.user.id);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, a.org.id) }))!.id;
  await verifyDomains();
});

describe("MTA-STS parsing", () => {
  it("reads the TXT record id and the policy file", () => {
    expect(stsRecordId(["v=STSv1; id=2024-01-01"])).toBeNull(); // only alphanumerics
    expect(stsRecordId(["v=STSv1; id=20240101T000000"])).toBe("20240101T000000");
    expect(stsRecordId(["v=STSv1; id=abc123"])).toBe("abc123");
    expect(stsRecordId(["v=STSv1; id=a", "v=STSv1; id=b"])).toBeNull(); // two records: none
    expect(stsRecordId(["v=spf1 -all"])).toBeNull();
    expect(parsePolicy("version: STSv1\r\nmode: enforce\r\nmx: mx1.example.com\r\nmx: *.mail.example.com\r\nmax_age: 86400\r\n"))
      .toEqual({ mode: "enforce", mx: ["mx1.example.com", "*.mail.example.com"], maxAge: 86400 });
    expect(parsePolicy("version: STSv1\nmode: enforce\nmax_age: 86400\n")).toBeNull(); // enforce without mx
    expect(parsePolicy("version: STSv2\nmode: none\nmax_age: 1\n")).toBeNull();
    expect(parsePolicy("version: STSv1\nmode: testing\nmx: a.b\nmax_age: 99999999999\n")?.maxAge).toBe(31_557_600);
  });

  it("matches MX names, with a wildcard covering exactly one label", () => {
    expect(mxMatches("mx.example.com", "MX.example.com.")).toBe(true);
    expect(mxMatches("*.example.com", "a.example.com")).toBe(true);
    expect(mxMatches("*.example.com", "a.b.example.com")).toBe(false);
    expect(mxMatches("*.example.com", "example.com")).toBe(false);
    const hosts = [{ exchange: "evil.test" }, { exchange: "mx1.example.com" }];
    expect(applyStsPolicy({ mode: "enforce", mx: ["*.example.com"], maxAge: 1 }, hosts)).toEqual({ hosts: [{ exchange: "mx1.example.com" }], enforce: true });
    expect(applyStsPolicy({ mode: "testing", mx: ["*.example.com"], maxAge: 1 }, hosts)).toEqual({ hosts, enforce: false });
    expect(applyStsPolicy({ mode: "enforce", mx: ["mx.other.test"], maxAge: 1 }, hosts).problem).toMatch(/match its MTA-STS policy/);
  });
});

describe("MTA-STS policies of domains we send to", () => {
  let txt: Record<string, string[] | Error> = {};
  let policies: Record<string, string | Error> = {};
  let fetches = 0;
  let now = new Date("2026-06-01T00:00:00Z");
  const fail = (code: string) => Object.assign(new Error(code), { code });
  beforeEach(async () => {
    txt = {}; policies = {}; fetches = 0; now = new Date("2026-06-01T00:00:00Z");
    await getDb().delete(schema.mtaStsPolicies);
    setStsDeps({
      txt: async (name) => { const v = txt[name] ?? fail("ENOTFOUND"); if (v instanceof Error) throw v; return v.map((s) => [s]); },
      fetchPolicy: async (d) => { fetches++; const v = policies[d] ?? new Error("connection refused"); if (v instanceof Error) throw v; return v; },
      now: () => now,
    });
  });

  it("fetches a policy once, reuses it while the id is unchanged, and refetches when it changes", async () => {
    txt["_mta-sts.far.test"] = ["v=STSv1; id=one"];
    policies["far.test"] = "version: STSv1\nmode: enforce\nmx: mx.far.test\nmax_age: 86400\n";
    expect(await stsPolicyFor("far.test")).toEqual({ mode: "enforce", mx: ["mx.far.test"], maxAge: 86400 });
    expect(await stsPolicyFor("FAR.test")).toMatchObject({ mode: "enforce" });
    expect(fetches).toBe(1);
    txt["_mta-sts.far.test"] = ["v=STSv1; id=two"];
    policies["far.test"] = "version: STSv1\nmode: testing\nmx: mx.far.test\nmax_age: 86400\n";
    expect(await stsPolicyFor("far.test")).toMatchObject({ mode: "testing" });
    expect(fetches).toBe(2);
  });

  it("keeps a cached policy when DNS or the policy server fails, and drops it once expired", async () => {
    txt["_mta-sts.far.test"] = ["v=STSv1; id=one"];
    policies["far.test"] = "version: STSv1\nmode: enforce\nmx: mx.far.test\nmax_age: 3600\n";
    await stsPolicyFor("far.test");
    txt["_mta-sts.far.test"] = fail("ESERVFAIL");
    expect(await stsPolicyFor("far.test")).toMatchObject({ mode: "enforce" });
    // A new id whose policy can't be fetched: the cached one still applies.
    txt["_mta-sts.far.test"] = ["v=STSv1; id=two"];
    policies["far.test"] = new Error("timeout");
    expect(await stsPolicyFor("far.test")).toMatchObject({ mode: "enforce" });
    // Record removed: the cache applies until it expires.
    delete txt["_mta-sts.far.test"];
    expect(await stsPolicyFor("far.test")).toMatchObject({ mode: "enforce" });
    now = new Date(now.getTime() + 2 * 3600_000);
    expect(await stsPolicyFor("far.test")).toBeNull();
  });

  it("treats no record and no cache, or mode none, as no policy", async () => {
    expect(await stsPolicyFor("plain.test")).toBeNull();
    txt["_mta-sts.off.test"] = ["v=STSv1; id=x"];
    policies["off.test"] = "version: STSv1\nmode: none\nmax_age: 86400\n";
    expect(await stsPolicyFor("off.test")).toBeNull();
    setStsDeps(null);
  });
});

describe("our domains' MTA-STS and TLS-RPT records", () => {
  it("publishes report addresses and serves the policy once turned on", async () => {
    let d = (await getDb().query.domains.findFirst({ where: eq(schema.domains.id, domainId) }))!;
    const rec = (key: string) => recordsFor(d).find((r) => r.key === key);
    expect(rec("dmarc")?.value).toBe("v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@acme.test");
    expect(rec("tlsrpt")).toMatchObject({ name: "_smtp._tls.acme.test", value: "v=TLSRPTv1; rua=mailto:tls-reports@acme.test" });
    expect(rec("mtaSts")).toBeUndefined();
    expect(await policyForHost("mta-sts.acme.test")).toBeNull();

    await setMtaSts(admin, domainId, "enforce");
    d = (await getDb().query.domains.findFirst({ where: eq(schema.domains.id, domainId) }))!;
    expect(rec("mtaSts")).toMatchObject({ type: "TXT", name: "_mta-sts.acme.test", value: `v=STSv1; id=${d.mtaSts!.id}` });
    expect(rec("mtaStsHost")).toMatchObject({ type: "CNAME", name: "mta-sts.acme.test" });
    const policy = await policyForHost("MTA-STS.acme.test:443");
    expect(parsePolicy(policy!)).toEqual({ mode: "enforce", mx: ["mx.test"], maxAge: 604800 });
    expect(await policyForHost("acme.test")).toBeNull();

    const zone: Record<string, string[]> = {
      "_mta-sts.acme.test": [`v=STSv1; id=${d.mtaSts!.id}`],
      "_smtp._tls.acme.test": ["v=TLSRPTv1; rua=mailto:someone@elsewhere.test"],
      "_dmarc.acme.test": ["v=DMARC1; p=reject; rua=mailto:postmaster@acme.test"],
    };
    const dns: Resolvers = {
      txt: async (name) => { const v = zone[name]; if (!v) throw Object.assign(new Error("x"), { code: "ENOTFOUND" }); return v.map((s) => [s]); },
      mx: async () => [{ exchange: "mx.test", priority: 10 }],
      policy: async (name) => (await policyForHost(`mta-sts.${name}`)) ?? "",
    };
    let c = await checkDomainDns(d, dns);
    expect(c.details.mtaSts).toEqual({ status: "ok" });
    expect(c.details.mtaStsHost).toEqual({ status: "ok" });
    expect(c.details.tlsrpt).toMatchObject({ status: "ok", note: expect.stringContaining("tls-reports@acme.test") });
    expect(c.details.dmarc).toMatchObject({ status: "ok", note: expect.stringContaining("dmarc-reports@acme.test") });

    // A stale id, and an unreachable policy host.
    zone["_mta-sts.acme.test"] = ["v=STSv1; id=old"];
    c = await checkDomainDns(d, { ...dns, policy: async () => { throw new Error("certificate has expired"); } });
    expect(c.details.mtaSts).toMatchObject({ status: "wrong" });
    expect(c.details.mtaStsHost).toMatchObject({ status: "missing", note: expect.stringContaining("certificate has expired") });

    await setMtaSts(admin, domainId, "off");
    expect(await policyForHost("mta-sts.acme.test")).toBeNull();
  });

  it("serves an enforce policy as testing (short max_age) while inbound SMTP reports it has no TLS", async () => {
    await setMtaSts(admin, domainId, "enforce");
    const now = new Date();
    try {
      await getDb().insert(schema.serviceHeartbeats).values({ instance: "smtp:sts:1", kind: "smtp", host: "sts", startedAt: now, lastSeenAt: now, tlsProblem: null });
      expect(parsePolicy((await policyForHost("mta-sts.acme.test"))!)).toMatchObject({ mode: "enforce", maxAge: 604800 });
      await getDb().update(schema.serviceHeartbeats).set({ tlsProblem: "unreadable" }).where(eq(schema.serviceHeartbeats.instance, "smtp:sts:1"));
      expect(parsePolicy((await policyForHost("mta-sts.acme.test"))!)).toEqual({ mode: "testing", mx: ["mx.test"], maxAge: 86400 });
      // The DNS check explains the downgrade instead of calling the policy someone else's.
      const d = (await getDb().query.domains.findFirst({ where: eq(schema.domains.id, domainId) }))!;
      const c = await checkDomainDns(d, {
        txt: async (name) => (name === "_mta-sts.acme.test" ? [[`v=STSv1; id=${d.mtaSts!.id}`]] : []),
        mx: async () => [{ exchange: "mx.test", priority: 10 }],
        policy: async (name) => (await policyForHost(`mta-sts.${name}`)) ?? "",
      });
      expect(c.details.mtaStsHost).toMatchObject({ status: "warning", note: expect.stringContaining("without a TLS certificate") });
      // A stopped service (no fresh heartbeat) doesn't count.
      await getDb().update(schema.serviceHeartbeats).set({ lastSeenAt: new Date(now.getTime() - 10 * 60_000) }).where(eq(schema.serviceHeartbeats.instance, "smtp:sts:1"));
      expect(parsePolicy((await policyForHost("mta-sts.acme.test"))!)).toMatchObject({ mode: "enforce" });
    } finally {
      await getDb().delete(schema.serviceHeartbeats).where(eq(schema.serviceHeartbeats.instance, "smtp:sts:1"));
      await setMtaSts(admin, domainId, "off");
    }
  });
});

const dmarcXml = (opts: { id: string; domain?: string; rows: { ip: string; count: number; dkim: string; spf: string; disposition?: string }[] }) => `<?xml version="1.0" encoding="UTF-8" ?>
<feedback>
  <report_metadata><org_name>google.com</org_name><email>noreply-dmarc-support@google.com</email><report_id>${opts.id}</report_id>
    <date_range><begin>${Math.floor(Date.now() / 1000) - 86400}</begin><end>${Math.floor(Date.now() / 1000)}</end></date_range></report_metadata>
  <policy_published><domain>${opts.domain ?? "acme.test"}</domain><adkim>r</adkim><aspf>r</aspf><p>quarantine</p><sp>quarantine</sp><pct>100</pct></policy_published>
  ${opts.rows.map((r) => `<record><row><source_ip>${r.ip}</source_ip><count>${r.count}</count><policy_evaluated><disposition>${r.disposition ?? "none"}</disposition><dkim>${r.dkim}</dkim><spf>${r.spf}</spf></policy_evaluated></row>
    <identifiers><header_from>acme.test</header_from></identifiers>
    <auth_results><dkim><domain>acme.test</domain><result>${r.dkim}</result><selector>rm1</selector></dkim><spf><domain>acme.test</domain><result>${r.spf}</result></spf></auth_results></record>`).join("\n")}
</feedback>`;

async function reportMail(to: string, attachments: { filename: string; content: Buffer; contentType: string }[]) {
  const raw = await new MailComposer({ from: "noreply-dmarc-support@google.com", to, subject: "Report domain: acme.test", text: "This is an aggregate report.", attachments }).compile().build();
  // As if from the internet (authentication is irrelevant to reports).
  return ingestRaw(raw, { mailFrom: "noreply@google.com", rcptTo: [to], remoteIp: "203.0.113.9" }, { authenticator: async () => ({}) });
}

describe("DMARC and TLS reports", () => {
  it("parses aggregate reports and refuses DOCTYPEs", () => {
    const r = parseDmarcReport(dmarcXml({ id: "r1", rows: [{ ip: "192.0.2.1", count: 5, dkim: "pass", spf: "fail" }] }))!;
    expect(r).toMatchObject({ reporter: "google.com", reportId: "r1", domain: "acme.test", policy: { p: "quarantine", pct: "100" } });
    expect(r.rows[0]).toMatchObject({ sourceIp: "192.0.2.1", count: 5, dkim: "pass", spf: "fail", dkimAuth: [{ domain: "acme.test", result: "pass", selector: "rm1" }] });
    expect(parseDmarcReport(`<!DOCTYPE x [<!ENTITY a "b">]>${dmarcXml({ id: "r", rows: [] })}`)).toBeNull();
    expect(parseDmarcReport("<html></html>")).toBeNull();
  });

  it("stores gzip and zip reports sent to the domain's report address, once each, and summarizes them", async () => {
    const gz = gzipSync(dmarcXml({ id: "g-1", rows: [{ ip: "192.0.2.1", count: 40, dkim: "pass", spf: "pass" }, { ip: "198.51.100.7", count: 3, dkim: "fail", spf: "fail", disposition: "quarantine" }] }));
    const res = await reportMail("dmarc-reports@acme.test", [{ filename: "google.com!acme.test!1!2.xml.gz", content: gz, contentType: "application/gzip" }]);
    expect(res).toEqual([{ address: "dmarc-reports@acme.test", status: "delivered" }]);
    // The same report again (reporters resend): kept once.
    await reportMail("dmarc-reports@acme.test", [{ filename: "again.xml.gz", content: gz, contentType: "application/gzip" }]);
    const zip = new ZipWriter();
    zip.add("report.xml", Buffer.from(dmarcXml({ id: "z-1", rows: [{ ip: "192.0.2.1", count: 10, dkim: "pass", spf: "fail" }] })));
    const zipped = zip.finish();
    expect(unzip(zipped)[0]!.name).toBe("report.xml");
    await reportMail("dmarc-reports@acme.test", [{ filename: "r.zip", content: zipped, contentType: "application/zip" }]);
    // A report about someone else's domain sent here is dropped.
    await reportMail("dmarc-reports@acme.test", [{ filename: "x.xml", content: Buffer.from(dmarcXml({ id: "other", domain: "victim.test", rows: [{ ip: "192.0.2.50", count: 1, dkim: "pass", spf: "pass" }] })), contentType: "text/xml" }]);
    expect(await getDb().select().from(schema.dmarcReports)).toHaveLength(2);
    // Nothing reached a mailbox.
    expect(await getDb().select().from(schema.messages)).toHaveLength(0);

    const s = await reportSummary(admin.orgId, domainId, 30, { lookupNames: false });
    expect(s.dmarc).toMatchObject({ total: 53, passed: 50, failed: 3 });
    expect(s.dmarc.sources[0]).toMatchObject({ sourceIp: "192.0.2.1", total: 50, passed: 50, dkimDomains: ["acme.test"], spfDomains: ["acme.test"] });
    expect(s.dmarc.sources[1]).toMatchObject({ sourceIp: "198.51.100.7", total: 3, failed: 3, quarantined: 3, dkimDomains: [], spfDomains: [] });
  });

  it("stores TLS reports for the domain's policies only", async () => {
    const report = {
      "organization-name": "Google Inc.", "date-range": { "start-datetime": new Date(Date.now() - 86400_000).toISOString(), "end-datetime": new Date().toISOString() },
      "contact-info": "smtp-tls-reporting@google.com", "report-id": "2026-06-01T00:00:00Z_acme.test",
      policies: [
        { policy: { "policy-type": "sts", "policy-domain": "acme.test", "mx-host": ["mx.test"] }, summary: { "total-successful-session-count": 120, "total-failure-session-count": 4 },
          "failure-details": [{ "result-type": "certificate-expired", "sending-mta-ip": "209.85.1.1", "receiving-mx-hostname": "mx.test", "failed-session-count": 4 }] },
        { policy: { "policy-type": "sts", "policy-domain": "unrelated.test" }, summary: { "total-successful-session-count": 9, "total-failure-session-count": 9 } },
      ],
    };
    expect(parseTlsReport("{not json")).toBeNull();
    expect(parseTlsReport(JSON.stringify(report))?.policies).toHaveLength(2);
    await reportMail("tls-reports@acme.test", [{ filename: "google.com!acme.test!1!2.json.gz", content: gzipSync(JSON.stringify(report)), contentType: "application/tlsrpt+gzip" }]);
    const s = await reportSummary(admin.orgId, domainId, 30, { lookupNames: false });
    expect(s.tls).toMatchObject({ success: 120, failure: 4, failuresByType: [{ resultType: "certificate-expired", count: 4 }] });
  });

  it("leaves the report addresses to a real mailbox or alias that uses them", async () => {
    const mb = (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.orgId, admin.orgId) }))!;
    await getDb().insert(schema.mailboxAliases).values({ mailboxId: mb.id, address: "dmarc-reports@acme.test" });
    const before = (await getDb().select().from(schema.dmarcReports)).length;
    const res = await reportMail("dmarc-reports@acme.test", [{ filename: "n.xml", content: Buffer.from(dmarcXml({ id: "to-mailbox", rows: [{ ip: "192.0.2.9", count: 1, dkim: "pass", spf: "pass" }] })), contentType: "text/xml" }]);
    expect(res[0]).toMatchObject({ status: "delivered", mailboxId: mb.id });
    expect(await getDb().select().from(schema.dmarcReports)).toHaveLength(before);
    await getDb().delete(schema.mailboxAliases).where(eq(schema.mailboxAliases.address, "dmarc-reports@acme.test"));
  });
});
