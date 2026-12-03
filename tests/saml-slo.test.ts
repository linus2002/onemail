import "./helpers";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createSign, createVerify, randomUUID } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { SignedXml } from "xml-crypto";
import { resetDb } from "./helpers";
import { register, resolveSession } from "@/server/auth/service";
import { completeSso, handleSlo, samlLogoutUrl, saveSsoConfig, spInfo, spMetadata, startSso } from "@/server/sso/saml";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };
const fx = (f: string) => readFileSync(path.join(import.meta.dirname, "fixtures", f), "utf8");
const IDP = { entityId: "https://idp.slo.test/metadata", ssoUrl: "https://idp.slo.test/sso", sloUrl: "https://idp.slo.test/slo", key: fx("saml-idp.key"), cert: fx("saml-idp.crt") };
let orgId = "", annId = "";
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const SIGALG = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256";

/** A signed Response from the fake identity provider (as in sso.test.ts). */
function idpResponse(o: { email: string; inResponseTo?: string | null; sessionIndex?: string }) {
  const sp = spInfo(orgId);
  const irt = o.inResponseTo ? ` InResponseTo="${o.inResponseTo}"` : "";
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a${randomUUID()}" Version="2.0" IssueInstant="${iso()}"><saml:Issuer>${IDP.entityId}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${o.email}</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${irt} NotOnOrAfter="${iso(300_000)}" Recipient="${sp.acsUrl}"/></saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${iso(-60_000)}" NotOnOrAfter="${iso(300_000)}"><saml:AudienceRestriction><saml:Audience>${sp.entityId}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${iso()}" SessionIndex="${o.sessionIndex ?? "_s1"}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement></saml:Assertion>`;
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID()}" Version="2.0" IssueInstant="${iso()}" Destination="${sp.acsUrl}"${irt}><saml:Issuer>${IDP.entityId}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${assertion}</samlp:Response>`;
  const sig = new SignedXml({ privateKey: IDP.key, signatureAlgorithm: SIGALG, canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#" });
  sig.addReference({ xpath: "//*[local-name(.)='Assertion']", transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"], digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256" });
  sig.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: "after" } });
  return Buffer.from(sig.getSignedXml()).toString("base64");
}

/** A LogoutRequest from the IdP, HTTP-Redirect binding, signed over the query string as the spec says. */
function idpLogoutQuery(nameId: string, sessionIndex?: string, key = IDP.key) {
  const xml = `<samlp:LogoutRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_l${randomUUID()}" Version="2.0" IssueInstant="${iso()}" Destination="${spInfo(orgId).sloUrl}">`
    + `<saml:Issuer>${IDP.entityId}</saml:Issuer><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${nameId}</saml:NameID>${sessionIndex ? `<samlp:SessionIndex>${sessionIndex}</samlp:SessionIndex>` : ""}</samlp:LogoutRequest>`;
  const signed = `SAMLRequest=${encodeURIComponent(deflateRawSync(Buffer.from(xml)).toString("base64"))}&SigAlg=${encodeURIComponent(SIGALG)}`;
  const signature = createSign("RSA-SHA256").update(signed).sign(key, "base64");
  return `${signed}&Signature=${encodeURIComponent(signature)}`;
}
const inflateParam = (url: string, name: string) => inflateRawSync(Buffer.from(new URL(url).searchParams.get(name)!, "base64")).toString("utf8");

async function signIn(email: string, sessionIndex = "_s1") {
  const s = await startSso(email);
  const requestId = /\sID="([^"]+)"/.exec(inflateParam(s.url, "SAMLRequest"))![1]!;
  return completeSso(orgId, idpResponse({ email, inResponseTo: requestId, sessionIndex }), s.binding, client);
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Slo", domain: "slo.test", localPart: "ann", displayName: "Ann", password: PW }, client);
  orgId = r.org.id; annId = r.user.id;
  await saveSsoConfig(orgId, annId, { enabled: true, idpEntityId: IDP.entityId, idpSsoUrl: IDP.ssoUrl, idpCerts: IDP.cert, idpSloUrl: IDP.sloUrl, createUsers: true });
});

describe("signed requests and metadata", () => {
  it("signs AuthnRequests with this organization's key, published in the metadata", async () => {
    const cfg = (await getDb().query.ssoConfigs.findFirst({ where: eq(schema.ssoConfigs.orgId, orgId) }))!;
    expect(cfg.spCert).toContain("BEGIN CERTIFICATE");
    expect(cfg.spPrivateKeyEnc).not.toContain("PRIVATE KEY"); // stored encrypted
    const { url } = await startSso("ann@slo.test");
    const q = new URL(url).searchParams;
    expect(q.get("SigAlg")).toBe(SIGALG);
    // The redirect signature covers SAMLRequest, RelayState (if any) and SigAlg, in that order, as sent.
    const raw = new URL(url).search.slice(1).split("&");
    const signedPart = raw.filter((p) => /^(SAMLRequest|RelayState|SigAlg)=/.test(p)).join("&");
    expect(createVerify("RSA-SHA256").update(signedPart).verify(cfg.spCert!, q.get("Signature")!, "base64")).toBe(true);
    const md = await spMetadata(orgId);
    expect(md).toContain('AuthnRequestsSigned="true"');
    expect(md).toContain(`Location="${spInfo(orgId).sloUrl}"`);
    expect(md.replace(/\s+/g, "")).toContain(cfg.spCert!.replace(/-----[^-]+-----|\s+/g, ""));
  });
});

describe("IdP-initiated sign-in", () => {
  it("is refused unless allowed; when allowed, a signed assertion works once and RelayState stays on this site", async () => {
    await expect(completeSso(orgId, idpResponse({ email: "ann@slo.test", inResponseTo: null }), undefined, client)).rejects.toThrow(/took too long|another browser/);
    await saveSsoConfig(orgId, annId, { enabled: true, idpEntityId: IDP.entityId, idpSsoUrl: IDP.ssoUrl, idpCerts: IDP.cert, idpSloUrl: IDP.sloUrl, createUsers: true, allowIdpInitiated: true });
    const resp = idpResponse({ email: "ann@slo.test", inResponseTo: null });
    const r = await completeSso(orgId, resp, undefined, client, "/mail/compose");
    expect(r.returnTo).toBe("/mail/compose");
    expect((await resolveSession(r.token))?.userId).toBe(annId);
    await expect(completeSso(orgId, resp, undefined, client)).rejects.toThrow(/couldn't be verified/); // replayed
    expect((await completeSso(orgId, idpResponse({ email: "ann@slo.test", inResponseTo: null }), undefined, client, "https://evil.example/")).returnTo).toBe("/mail");
    // A response to a request someone else started can't be passed off as unsolicited.
    const s = await startSso("ann@slo.test");
    const rid = /\sID="([^"]+)"/.exec(inflateParam(s.url, "SAMLRequest"))![1]!;
    await expect(completeSso(orgId, idpResponse({ email: "ann@slo.test", inResponseTo: rid }), undefined, client)).rejects.toThrow(/couldn't be verified/);
  });
});

describe("single logout", () => {
  it("signing out sends a signed LogoutRequest naming the person and their IdP session", async () => {
    const r = await signIn("ben@slo.test", "_sess-ben");
    const url = (await samlLogoutUrl(r.token))!;
    expect(url.startsWith(IDP.sloUrl)).toBe(true);
    const xml = inflateParam(url, "SAMLRequest");
    expect(xml).toContain(">ben@slo.test</saml:NameID>");
    expect(xml).toMatch(/>_sess-ben<\/\w+:SessionIndex>/);
    expect(new URL(url).searchParams.get("Signature")).toBeTruthy();
    expect(await samlLogoutUrl(undefined)).toBeNull();
  });

  it("a LogoutRequest from the IdP ends that person's matching sessions and answers with a LogoutResponse", async () => {
    const a = await signIn("cy@slo.test", "_one");
    const b = await signIn("cy@slo.test", "_two");
    const res = await handleSlo(orgId, { query: idpLogoutQuery("cy@slo.test", "_one") });
    expect(res.ended).toBe(1);
    expect(res.redirect.startsWith(IDP.sloUrl)).toBe(true);
    expect(inflateParam(res.redirect, "SAMLResponse")).toContain("urn:oasis:names:tc:SAML:2.0:status:Success");
    expect(await resolveSession(a.token)).toBeNull();
    expect(await resolveSession(b.token)).not.toBeNull(); // the other IdP session stays
    expect((await handleSlo(orgId, { query: idpLogoutQuery("cy@slo.test") })).ended).toBe(1); // no SessionIndex: all of them
    expect(await resolveSession(b.token)).toBeNull();
  });

  it("refuses logout messages that aren't signed by the identity provider", async () => {
    const c = await signIn("dee@slo.test");
    const forged = idpLogoutQuery("dee@slo.test", undefined, fx("saml-attacker.key"));
    await expect(handleSlo(orgId, { query: forged })).rejects.toThrow(/couldn't be verified/);
    const unsigned = idpLogoutQuery("dee@slo.test").replace(/&Signature=[^&]+/, "");
    await expect(handleSlo(orgId, { query: unsigned })).rejects.toThrow(/couldn't be verified/);
    expect(await resolveSession(c.token)).not.toBeNull();
  });
});
