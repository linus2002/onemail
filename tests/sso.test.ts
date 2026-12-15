import "./helpers";
import { readFileSync } from "node:fs";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { SignedXml } from "xml-crypto";
import { resetDb } from "./helpers";
import { createSession, login, register, resolveSession } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { authenticateClient, createAppPassword } from "@/server/access/auth";
import { ruleFor } from "@/server/admin/roles";
import { completeSso, parseIdpMetadata, purgeSamlCache, safeReturnTo, saveSsoConfig, spInfo, spMetadata, ssoOverview, startSso } from "@/server/sso/saml";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };
const fx = (f: string) => readFileSync(path.join(import.meta.dirname, "fixtures", f), "utf8");
const IDP = { entityId: "https://idp.sso.test/metadata", ssoUrl: "https://idp.sso.test/sso", key: fx("saml-idp.key"), cert: fx("saml-idp.crt") };
const ATTACKER = { key: fx("saml-attacker.key"), cert: fx("saml-attacker.crt") };

let orgId = "";
let otherOrgId = "";
let annId = "";
let benId = "";

// ---------------------------------------------------------------- fake identity provider
const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const requestIdOf = (url: string) => {
  const xml = inflateRawSync(Buffer.from(new URL(url).searchParams.get("SAMLRequest")!, "base64")).toString("utf8");
  return /\sID="([^"]+)"/.exec(xml)![1]!;
};

function idpResponse(o: {
  org: string; email: string; inResponseTo?: string | null; key?: string; issuer?: string; audience?: string;
  attributes?: Record<string, string>; tamper?: (signedXml: string) => string;
}) {
  const sp = spInfo(o.org);
  const issuer = o.issuer ?? IDP.entityId;
  const irt = o.inResponseTo ? ` InResponseTo="${o.inResponseTo}"` : "";
  const attrs = Object.entries(o.attributes ?? {}).map(([k, v]) => `<saml:Attribute Name="${k}"><saml:AttributeValue>${v}</saml:AttributeValue></saml:Attribute>`).join("");
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a${randomUUID()}" Version="2.0" IssueInstant="${iso()}">`
    + `<saml:Issuer>${issuer}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${o.email}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${irt} NotOnOrAfter="${iso(5 * 60_000)}" Recipient="${sp.acsUrl}"/></saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${iso(-60_000)}" NotOnOrAfter="${iso(5 * 60_000)}"><saml:AudienceRestriction><saml:Audience>${o.audience ?? sp.entityId}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${iso()}" SessionIndex="_s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
    + (attrs ? `<saml:AttributeStatement>${attrs}</saml:AttributeStatement>` : "")
    + `</saml:Assertion>`;
  const xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r${randomUUID()}" Version="2.0" IssueInstant="${iso()}" Destination="${sp.acsUrl}"${irt}>`
    + `<saml:Issuer>${issuer}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${assertion}</samlp:Response>`;
  const sig = new SignedXml({ privateKey: o.key ?? IDP.key, signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256", canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#" });
  sig.addReference({ xpath: "//*[local-name(.)='Assertion']", transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"], digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256" });
  sig.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: "after" } });
  const signed = sig.getSignedXml();
  return Buffer.from(o.tamper ? o.tamper(signed) : signed).toString("base64");
}

/** Starts sign-in like the browser would and returns what the IdP would get back. */
async function begin(email: string, returnTo?: string) {
  const s = await startSso(email, returnTo);
  return { ...s, requestId: requestIdOf(s.url) };
}

const saveConfig = (patch: Record<string, unknown> = {}) => saveSsoConfig(orgId, annId, {
  enabled: true, idpEntityId: IDP.entityId, idpSsoUrl: IDP.ssoUrl, idpCerts: IDP.cert, enforce: false, createUsers: false, ...patch,
});

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Sso", domain: "sso.test", localPart: "ann", displayName: "Ann Super", password: PW }, client);
  orgId = r.org.id; annId = r.user.id;
  const ctx = await adminContext(annId);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  benId = (await acceptInvitation((await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  otherOrgId = (await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: PW }, client)).org.id;
  await saveConfig();
});

describe("settings", () => {
  it("validates certificates, reads IdP metadata and publishes SP metadata", async () => {
    await expect(saveConfig({ idpCerts: "not a certificate!" })).rejects.toThrow(/certificate/);
    await expect(saveConfig({ enabled: false, enforce: true })).rejects.toThrow(/Turn single sign-on on/);
    const o = await ssoOverview(orgId);
    expect(o.config?.idpCerts[0]?.subject).toContain("relaymail-test-idp");
    expect(o.sp.acsUrl).toMatch(new RegExp(`/api/auth/saml/${orgId}/acs$`));

    const body = IDP.cert.replace(/-----[^-]+-----|\s/g, "");
    const meta = `<?xml version="1.0"?><md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="${IDP.entityId}">
      <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
        <md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${body}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>
        <md:KeyDescriptor use="encryption"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${ATTACKER.cert.replace(/-----[^-]+-----|\s/g, "")}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>
        <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://idp.sso.test/post"/>
        <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${IDP.ssoUrl}"/>
      </md:IDPSSODescriptor></md:EntityDescriptor>`;
    const parsed = parseIdpMetadata(meta);
    expect(parsed).toMatchObject({ idpEntityId: IDP.entityId, idpSsoUrl: IDP.ssoUrl });
    expect(parsed.idpCerts).toHaveLength(1); // the encryption key isn't trusted for signatures
    expect(() => parseIdpMetadata(`<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>${meta}`)).toThrow(/DOCTYPE/);
    expect(await spMetadata(orgId)).toContain(spInfo(orgId).acsUrl);
  });

  it("only the super admin can change it", () => {
    expect(ruleFor("GET", "admin/sso")).toBe("full");
    expect(ruleFor("PUT", "admin/sso")).toBe("super");
    expect(ruleFor("DELETE", "admin/sso")).toBe("super");
    expect(ruleFor("POST", "admin/sso/metadata")).toBe("super");
  });

  it("keeps return links on this site", () => {
    expect(safeReturnTo("/mail?x=1")).toBe("/mail?x=1");
    for (const bad of ["https://evil.example", "//evil.example", "/\\evil.example", "/api/auth/logout", "javascript:alert(1)", null]) expect(safeReturnTo(bad)).toBe("/mail");
  });
});

describe("sign-in", () => {
  it("signs an existing person in and returns them where they started", async () => {
    const s = await begin("ben@sso.test", "/mail/inbox");
    expect(s.url.startsWith(IDP.ssoUrl)).toBe(true);
    expect(new URL(s.url).searchParams.get("login_hint")).toBe("ben@sso.test");
    const r = await completeSso(orgId, idpResponse({ org: orgId, email: "Ben@SSO.test", inResponseTo: s.requestId }), s.binding, client);
    expect(r.mfaPending).toBe(false);
    expect(r.returnTo).toBe("/mail/inbox");
    expect((await resolveSession(r.token))?.userId).toBe(benId);
    const ev = await getDb().query.loginEvents.findFirst({ where: eq(schema.loginEvents.reason, "sso") });
    expect(ev?.userId).toBe(benId);
  });

  /** Rejected with the generic message, for the specific reason recorded for the admin. */
  const rejected = async (resp: string, binding: string | undefined, why: RegExp) => {
    await expect(completeSso(orgId, resp, binding, client)).rejects.toThrow(/couldn't be verified|another browser/);
    expect((await getDb().query.ssoConfigs.findFirst({ where: eq(schema.ssoConfigs.orgId, orgId) }))?.lastError).toMatch(why);
  };

  it("rejects replays, other browsers, unsolicited responses and wrong signatures", async () => {
    const s = await begin("ben@sso.test");
    const good = idpResponse({ org: orgId, email: "ben@sso.test", inResponseTo: s.requestId });
    await rejected(good, "someone-elses-cookie", /InResponseTo is not valid/);
    await rejected(good, undefined, /without the browser cookie/);
    await completeSso(orgId, good, s.binding, client);
    await rejected(good, s.binding, /InResponseTo is not valid/); // replay: the request was used up

    const s2 = await begin("ben@sso.test");
    const as = (o: Partial<Parameters<typeof idpResponse>[0]>, req = s2) => idpResponse({ org: orgId, email: "ben@sso.test", inResponseTo: req.requestId, ...o });
    // Forged or unsigned answers prove nothing, so they don't use up the request...
    await rejected(as({ inResponseTo: null }), s2.binding, /InResponseTo is missing/);
    await rejected(as({ key: ATTACKER.key }), s2.binding, /signature/i);
    await rejected(as({ tamper: (x) => x.replace("ben@sso.test</saml:NameID>", "ann@sso.test</saml:NameID>") }), s2.binding, /signature/i);
    expect((await completeSso(orgId, as({}), s2.binding, client)).returnTo).toBe("/mail");
    // ...while a signed answer that fails the checks does (the IdP has answered it).
    for (const [o, why] of [[{ audience: "https://other-sp.example" }, /audience/i], [{ issuer: "https://not-the-idp.example" }, /issuer/i]] as const) {
      const s3 = await begin("ben@sso.test");
      await rejected(as(o, s3), s3.binding, why);
      await rejected(as({}, s3), s3.binding, /InResponseTo is not valid/);
    }
  });

  it("accepts only one of two copies of a response posted at the same moment", async () => {
    const s = await begin("ben@sso.test");
    const resp = idpResponse({ org: orgId, email: "ben@sso.test", inResponseTo: s.requestId });
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => completeSso(orgId, resp, s.binding, client)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("can't sign anyone into another organization", async () => {
    const s = await begin("ben@sso.test");
    // The IdP asserts a person on another organization's domain.
    await expect(completeSso(orgId, idpResponse({ org: orgId, email: "zed@other.test", inResponseTo: s.requestId }), s.binding, client)).rejects.toThrow(/organization's domains/);
    // A request started for this organization can't be completed at another organization's endpoint.
    await getDb().insert(schema.ssoConfigs).values({ orgId: otherOrgId, enabled: true, idpEntityId: IDP.entityId, idpSsoUrl: IDP.ssoUrl, idpCerts: [IDP.cert.trim()] });
    const s2 = await begin("ben@sso.test");
    await expect(completeSso(otherOrgId, idpResponse({ org: otherOrgId, email: "zed@other.test", inResponseTo: s2.requestId }), s2.binding, client)).rejects.toThrow(/couldn't be verified/);
  });

  it("creates accounts on first sign-in only when allowed, and refuses suspended people", async () => {
    let s = await begin("cy@sso.test");
    await expect(completeSso(orgId, idpResponse({ org: orgId, email: "cy@sso.test", inResponseTo: s.requestId }), s.binding, client)).rejects.toThrow(/don't have an account/);
    await saveConfig({ createUsers: true, nameAttribute: "displayName" });
    s = await begin("cy@sso.test");
    const r = await completeSso(orgId, idpResponse({ org: orgId, email: "cy@sso.test", inResponseTo: s.requestId, attributes: { displayName: "Cy Park" } }), s.binding, client);
    const cy = (await getDb().query.users.findFirst({ where: eq(schema.users.email, "cy@sso.test") }))!;
    expect(cy.displayName).toBe("Cy Park");
    expect(await login("cy@sso.test", "!sso", client).catch((e) => e.message)).toMatch(/Incorrect/); // no usable password
    expect(await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, "cy@sso.test") })).toBeTruthy();
    expect((await resolveSession(r.token))?.userId).toBe(cy.id);

    await getDb().update(schema.users).set({ status: "suspended" }).where(eq(schema.users.id, cy.id));
    s = await begin("cy@sso.test");
    await expect(completeSso(orgId, idpResponse({ org: orgId, email: "cy@sso.test", inResponseTo: s.requestId }), s.binding, client)).rejects.toThrow(/suspended/);
  });

  it("still asks for the Relaymail two-factor code when the person turned it on", async () => {
    await getDb().update(schema.users).set({ totpEnabledAt: new Date(), totpSecretEnc: "x" }).where(eq(schema.users.id, benId));
    const s = await begin("ben@sso.test");
    const r = await completeSso(orgId, idpResponse({ org: orgId, email: "ben@sso.test", inResponseTo: s.requestId }), s.binding, client);
    expect(r.mfaPending).toBe(true);
    expect(await resolveSession(r.token)).toBeNull();
    await getDb().update(schema.users).set({ totpEnabledAt: null, totpSecretEnc: null }).where(eq(schema.users.id, benId));
  });

  it("explains when an address has no single sign-on", async () => {
    await expect(startSso("someone@nowhere.example")).rejects.toThrow(/isn't set up/);
  });
});

describe("require single sign-on", () => {
  it("turns off passwords for everyone but the super admin; app passwords keep working", async () => {
    const app = await createAppPassword(benId, "Phone");
    await saveConfig({ enforce: true });
    await expect(login("ben@sso.test", PW, client)).rejects.toThrow(/single sign-on/);
    expect((await login("ann@sso.test", PW, client)).status).toBe("ok"); // break-glass
    await expect(authenticateClient("ben@sso.test", PW, "imap", "127.0.0.1")).rejects.toThrow(/app password/);
    expect((await authenticateClient("ben@sso.test", app.password, "imap", "127.0.0.1")).userId).toBe(benId);
    // A wrong password still says "incorrect", so the check doesn't reveal anything about accounts.
    await expect(login("ben@sso.test", "wrong-password", client)).rejects.toThrow(/Incorrect/);
    await saveConfig({ enforce: false });
    expect((await login("ben@sso.test", PW, client)).status).toBe("ok");
  });
});

describe("HTTP routes", () => {
  const origin = "http://localhost:3000";
  it("start sets the browser cookie; the ACS accepts the IdP's cross-site post and sets the session", async () => {
    const start = await dispatch(new NextRequest(`${origin}/api/auth/sso/start?email=ben%40sso.test&returnTo=%2Fmail%2Fx`), ["auth", "sso", "start"]);
    expect(start.status).toBe(302);
    const cookie = start.cookies.get("rm_sso")!;
    expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "none", path: "/api/auth/saml" });
    const requestId = requestIdOf(start.headers.get("location")!);

    const body = new URLSearchParams({ SAMLResponse: idpResponse({ org: orgId, email: "ben@sso.test", inResponseTo: requestId }) }).toString();
    const acs = await dispatch(new NextRequest(`${origin}/api/auth/saml/${orgId}/acs`, {
      method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://idp.sso.test", cookie: `rm_sso=${cookie.value}` },
    }), ["auth", "saml", orgId, "acs"]);
    expect(acs.status).toBe(303);
    expect(acs.headers.get("location")).toMatch(/\/mail\/x$/);
    expect((await resolveSession(acs.cookies.get("rm_session")!.value))?.userId).toBe(benId);

    // Errors land on the sign-in page as a short code (the page shows its own wording for it).
    const again = await dispatch(new NextRequest(`${origin}/api/auth/saml/${orgId}/acs`, {
      method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://idp.sso.test", cookie: `rm_sso=${cookie.value}` },
    }), ["auth", "saml", orgId, "acs"]);
    expect(again.headers.get("location")).toMatch(/\/login\?sso_error=response_invalid$/);
    expect(again.cookies.get("rm_session")).toBeUndefined();

    const noSso = await dispatch(new NextRequest(`${origin}/api/auth/sso/start?email=x%40nowhere.example`), ["auth", "sso", "start"]);
    expect(noSso.headers.get("location")).toMatch(/\/login\?sso_error=not_configured$/);
  });

  it("other routes still refuse cross-site posts", async () => {
    const { token } = await createSession(benId, client, false);
    const res = await dispatch(new NextRequest(`${origin}/api/auth/logout`, { method: "POST", headers: { origin: "https://evil.example", cookie: `rm_session=${token}` } }), ["auth", "logout"]);
    expect(res.status).toBe(403);
  });

  it("maintenance drops expired state", async () => {
    await getDb().insert(schema.samlCache).values({ key: "req:old", value: "x", expiresAt: new Date(Date.now() - 1000) });
    await purgeSamlCache();
    expect(await getDb().query.samlCache.findFirst({ where: eq(schema.samlCache.key, "req:old") })).toBeUndefined();
  });
});
