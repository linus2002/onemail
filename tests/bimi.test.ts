import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { resetDb, verifyDomains } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { adminContext } from "@/server/admin/admin";
import { checkDomainDns, recordsFor, type Resolvers } from "@/server/admin/domain-dns";
import { checkBimiSvg } from "@/server/mail/bimi-svg";
import { brandLogoFor, cachedBimiLogo, refreshBimiLogo, setDomainBimi } from "@/server/mail/bimi";
import { updateSpamSettings } from "@/server/admin/policies";
import { ingestRaw } from "@/server/mail/ingest";
import { getMessage, applyAction } from "@/server/mail/mailbox-service";
import { dispatch } from "@/server/api/router";
import { getDb, getPool, schema } from "@/server/db";

const PW = "a-very-strong-password";
const svg = (body = '<path d="M10 10h80v80H10z" fill="#c00"/>', attrs = 'version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100"') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" ${attrs}><title>Brand</title>${body}</svg>`;
const GOOD = svg();

let ann = "", annMb = "", domainId = "", token = "";

async function call(method: string, url: string, opts: { body?: unknown; signedIn?: boolean } = {}) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, {
    method,
    headers: { ...(opts.signedIn === false ? {} : { cookie: `rm_session=${token}` }), origin: "http://localhost:3000", ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return dispatch(req, url.split("?")[0]!.split("/"));
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Bi", domain: "bi.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  annMb = (await getDb().query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.userId, ann), eq(schema.mailboxAccess.permission, "owner")) }))!.mailboxId;
  await verifyDomains();
  token = (await createSession(ann, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
});

describe("BIMI logo check (SVG Tiny PS)", () => {
  it("accepts a square tiny-ps logo with a title", () => {
    const r = checkBimiSvg(GOOD);
    expect(r.ok).toBe(true);
  });

  it("refuses what the profile doesn't allow, saying why", () => {
    const problems = (s: string | Buffer) => { const r = checkBimiSvg(s); return r.ok ? [] : r.problems.join(" "); };
    expect(problems(svg(undefined, 'version="1.2" viewBox="0 0 100 100"'))).toMatch(/baseProfile="tiny-ps"/);
    expect(problems(svg(undefined, 'version="1.2" baseProfile="tiny-ps" viewBox="0 0 200 100"'))).toMatch(/square/);
    expect(problems(svg(undefined, 'version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100" x="0"'))).toMatch(/x and y/);
    expect(problems(svg('<script>alert(1)</script>'))).toMatch(/<script>/);
    expect(problems(svg('<image href="https://evil.example/x.png" width="10" height="10"/>'))).toMatch(/<image>/);
    expect(problems(svg('<use href="https://evil.example/x.svg#a"/>'))).toMatch(/only references inside the file/);
    expect(problems(svg('<use href="#a"/>'))).toEqual([]);
    expect(problems(svg('<rect width="1" height="1" onclick="x()"/>'))).toMatch(/event handlers/);
    expect(problems(svg('<rect width="1" height="1" style="fill:red"/>'))).toMatch(/style attributes/);
    expect(problems(svg('<rect width="1" height="1" fill="url(https://evil.example/#g)"/>'))).toMatch(/outside resource/);
    expect(problems(svg('<foreignObject/>'))).toMatch(/<foreignObject>/);
    expect(problems(svg('<sodipodi:namedview xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"/>'))).toMatch(/not SVG/);
    expect(problems(GOOD.replace("<title>Brand</title>", ""))).toMatch(/<title>/);
    expect(problems(`<!DOCTYPE svg [<!ENTITY x "y">]>${GOOD.slice(GOOD.indexOf("<svg"))}`)).toMatch(/DOCTYPE/);
    expect(problems(svg(`<desc>${"a".repeat(33 * 1024)}</desc>`))).toMatch(/at most 32 KB/);
    expect(problems("<html><body/></html>")).toMatch(/isn't an SVG/);
    expect(problems("not xml at all <")).toMatch(/couldn't be read|isn't an SVG/);
  });
});

describe("brand logo for our own domain", () => {
  it("stores a valid logo, serves it publicly and recommends the record", async () => {
    const ctx = await adminContext(ann);
    await expect(setDomainBimi(ctx, domainId, { svg: svg("<script/>") })).rejects.toThrow(/can't be used for BIMI.*<script>/);
    await expect(setDomainBimi(ctx, domainId, { certUrl: "https://ca.example/vmc.pem" })).rejects.toThrow(/Upload the logo first/);
    await setDomainBimi(ctx, domainId, { svg: GOOD });

    const d = (await getDb().query.domains.findFirst({ where: eq(schema.domains.id, domainId) }))!;
    const rec = recordsFor(d).find((r) => r.key === "bimi")!;
    expect(rec).toMatchObject({ type: "TXT", name: "default._bimi.bi.test", value: `v=BIMI1; l=http://localhost:3000/api/bimi/${domainId}/logo.svg;` });

    // Anyone (receivers) can fetch it, as an inert image.
    const res = await call("GET", `bimi/${domainId}/logo.svg`, { signedIn: false });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await res.text()).toBe(GOOD);

    // The certificate address is kept with the logo and goes into a=.
    await setDomainBimi(ctx, domainId, { certUrl: "https://ca.example/vmc.pem" });
    await expect(setDomainBimi(ctx, domainId, { certUrl: "http://ca.example/vmc.pem" })).rejects.toThrow();
    const d2 = (await getDb().query.domains.findFirst({ where: eq(schema.domains.id, domainId) }))!;
    expect(recordsFor(d2).find((r) => r.key === "bimi")!.value).toBe(`v=BIMI1; l=http://localhost:3000/api/bimi/${domainId}/logo.svg; a=https://ca.example/vmc.pem;`);
    expect(d2.bimi!.sha256).toBe(d.bimi!.sha256);

    // Through the admin API too.
    const api = await call("PUT", `admin/domains/${domainId}/bimi`, { body: { svg: GOOD, certUrl: "" } });
    expect(api.status).toBe(200);
    const listed = await (await call("GET", "admin/domains")).json() as { id: string; bimi: { certUrl: string | null } | null; records: { key: string }[] }[];
    expect(listed.find((x) => x.id === domainId)!.bimi).toMatchObject({ certUrl: null });
    expect(listed.find((x) => x.id === domainId)!.records.map((r) => r.key)).toContain("bimi");
  });

  it("checks the published record and that DMARC is enforced", async () => {
    const d = (await getDb().query.domains.findFirst({ where: eq(schema.domains.id, domainId) }))!;
    const ours = `v=BIMI1; l=http://localhost:3000/api/bimi/${domainId}/logo.svg;`;
    const dns = (bimi: string[] | null, dmarc = "v=DMARC1; p=reject"): Resolvers => ({
      mx: async () => [{ exchange: "mx.test", priority: 10 }],
      txt: async (name) => {
        if (name === "default._bimi.bi.test") { if (!bimi) throw Object.assign(new Error("no"), { code: "ENODATA" }); return bimi.map((b) => [b]); }
        if (name === "_dmarc.bi.test") return [[dmarc]];
        return [[d.verificationToken]];
      },
    });
    const bimiOf = async (r: Resolvers) => (await checkDomainDns(d, r)).details.bimi!;
    expect(await bimiOf(dns(null))).toEqual({ status: "missing" });
    // APP_ORIGIN is http in tests, so even a correct record carries that warning.
    expect(await bimiOf(dns([ours]))).toMatchObject({ status: "warning", note: expect.stringMatching(/only over https/) });
    expect((await bimiOf(dns([ours]))).note).not.toMatch(/DMARC/);
    expect((await bimiOf(dns([ours], "v=DMARC1; p=none"))).note).toMatch(/p=quarantine or p=reject/);
    expect((await bimiOf(dns([ours], "v=DMARC1; p=reject; pct=50"))).note).toMatch(/50% of mail/);
    expect((await bimiOf(dns([ours], "v=DMARC1; p=reject; sp=none"))).note).toMatch(/subdomains/);
    expect((await bimiOf(dns(["v=BIMI1; l=https://cdn.example/other.svg"]))).note).toMatch(/points at https:\/\/cdn.example\/other.svg/);
    expect(await bimiOf(dns(["v=BIMI1; l=;"]))).toMatchObject({ status: "wrong" });
    expect(await bimiOf(dns([ours, ours]))).toMatchObject({ status: "wrong", note: expect.stringMatching(/more than one/) });
    // Without a logo there is nothing to check.
    expect((await checkDomainDns({ ...d, bimi: null }, dns(null))).details.bimi).toBeUndefined();
  });
});

describe("logos of other senders", () => {
  const deliver = (from: string, auth: Record<string, string>, subject = "Hi") => ingestRaw(
    Buffer.from(`From: News <${from}>\r\nTo: ann@bi.test\r\nSubject: ${subject}\r\nMessage-ID: <${Math.random()}@x>\r\n\r\nhello\r\n`),
    { mailFrom: from, rcptTo: ["ann@bi.test"] }, { authenticator: async () => auth });
  const pass = { spf: "pass", dkim: "pass", dmarc: "pass", dmarcPolicy: "reject" };
  const jobsFor = async (domain: string) => (await getPool().query("select 1 from jobs where queue = 'mail.bimi' and payload->>'domain' = $1", [domain])).rowCount;
  const txt = (records: Record<string, string>) => async (name: string) => {
    if (records[name] === undefined) throw Object.assign(new Error("none"), { code: "ENOTFOUND" });
    return [[records[name]!]];
  };

  it("looks the logo up after authenticated mail and shows it in the reader", async () => {
    const r = await deliver("news@brand.example", pass);
    const id = r[0]!.messageId!;
    expect(await jobsFor("brand.example")).toBe(1);
    expect((await getMessage(annMb, id)).brandLogo).toBeNull(); // not fetched yet

    const fetched: string[] = [];
    const row = await refreshBimiLogo("brand.example", {
      txt: txt({ "default._bimi.brand.example": "v=BIMI1; l=https://cdn.brand.example/logo.svg; a=;" }),
      fetch: async (url) => { fetched.push(url); return Buffer.from(GOOD); },
    });
    expect(row).toMatchObject({ status: "ok", url: "https://cdn.brand.example/logo.svg" });
    expect(fetched).toEqual(["https://cdn.brand.example/logo.svg"]);
    const logo = (await getMessage(annMb, id)).brandLogo!;
    expect(logo).toMatch(/^\/api\/bimi-logos\/brand\.example\?v=/);
    expect((await cachedBimiLogo("brand.example")).toString()).toBe(GOOD);
    const res = await call("GET", "bimi-logos/brand.example");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml");
    expect((await call("GET", "bimi-logos/brand.example", { signedIn: false })).status).toBe(401);

    // A second message soon after doesn't look it up again.
    await getPool().query("delete from jobs where queue = 'mail.bimi'");
    await deliver("news@brand.example", pass, "Again");
    expect(await jobsFor("brand.example")).toBe(0);

    // Not in Spam, and not when the organization turns logos off.
    await applyAction(annMb, [id], { op: "spam" }, { userId: ann });
    expect((await getMessage(annMb, id)).brandLogo).toBeNull();
    await applyAction(annMb, [id], { op: "not_spam" }, { userId: ann });
    expect((await getMessage(annMb, id)).brandLogo).not.toBeNull();
    await updateSpamSettings(await adminContext(ann), { senderLogos: false });
    expect((await getMessage(annMb, id)).brandLogo).toBeNull();
    await deliver("news@other-brand.example", pass);
    expect(await jobsFor("other-brand.example")).toBe(0);
    await updateSpamSettings(await adminContext(ann), { senderLogos: true });
  });

  it("only for mail that passed DMARC under an enforced policy", async () => {
    const forged = await deliver("news@brand.example", { spf: "fail", dkim: "fail", dmarc: "fail", dmarcPolicy: "reject" });
    const monitoring = await deliver("hello@lax.example", { spf: "pass", dkim: "pass", dmarc: "pass", dmarcPolicy: "none" });
    expect(forged[0]!.messageId && (await getMessage(annMb, forged[0]!.messageId)).brandLogo).toBeFalsy();
    expect((await getMessage(annMb, monitoring[0]!.messageId!)).brandLogo).toBeNull();
    expect(await jobsFor("lax.example")).toBe(0);
  });

  it("falls back to the organizational domain and remembers why there is no logo", async () => {
    const fake = { fetch: async () => Buffer.from(GOOD) };
    expect(await refreshBimiLogo("mail.shop.example", { ...fake, txt: txt({ "default._bimi.shop.example": "v=BIMI1; l=https://shop.example/l.svg" }) }))
      .toMatchObject({ status: "ok", url: "https://shop.example/l.svg" });
    expect(await refreshBimiLogo("none.example", { ...fake, txt: txt({}) })).toMatchObject({ status: "none", blobKey: null });
    expect(await refreshBimiLogo("declined.example", { ...fake, txt: txt({ "default._bimi.declined.example": "v=BIMI1; l=; a=;" }) })).toMatchObject({ status: "none" });
    expect(await refreshBimiLogo("plain.example", { ...fake, txt: txt({ "default._bimi.plain.example": "v=BIMI1; l=http://plain.example/l.svg" }) })).toMatchObject({ status: "invalid", note: expect.stringMatching(/https/) });
    expect(await refreshBimiLogo("bad.example", { fetch: async () => Buffer.from(svg("<script/>")), txt: txt({ "default._bimi.bad.example": "v=BIMI1; l=https://bad.example/l.svg" }) }))
      .toMatchObject({ status: "invalid", note: expect.stringMatching(/<script>/) });
    // The real fetcher never connects to internal addresses.
    expect(await refreshBimiLogo("inside.example", { txt: txt({ "default._bimi.inside.example": "v=BIMI1; l=https://127.0.0.1/l.svg" }) }))
      .toMatchObject({ status: "invalid", note: expect.stringMatching(/private network/) });
    // A logo that turns bad replaces the good one.
    expect(await refreshBimiLogo("brand.example", { fetch: async () => Buffer.from("nope"), txt: txt({ "default._bimi.brand.example": "v=BIMI1; l=https://cdn.brand.example/logo.svg" }) }))
      .toMatchObject({ status: "invalid", blobKey: null });
    await expect(cachedBimiLogo("brand.example")).rejects.toThrow();
  });
});

describe("brandLogoFor", () => {
  it("ignores outgoing mail", async () => {
    expect(await brandLogoFor(annMb, { direction: "outbound", fromAddress: "x@shop.example", folderId: crypto.randomUUID(), authResults: { dmarc: "pass", dmarcPolicy: "reject" } })).toBeNull();
  });
});
