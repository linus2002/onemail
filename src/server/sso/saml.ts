/**
 * SAML 2.0 single sign-on (service provider side).
 *
 * Each organization can connect one identity provider (Okta, Microsoft Entra ID,
 * Google Workspace, OneLogin, ...). Sign-in is SP-initiated only: the person
 * enters their email address, we send an AuthnRequest to the IdP
 * (HTTP-Redirect binding), and the IdP posts a SAMLResponse back to the
 * organization's ACS URL.
 *
 * What a response must pass before anyone is signed in:
 * - the assertion is signed by one of the IdP certificates on file (XML signature
 *   checks are done by @node-saml/node-saml, never by hand);
 * - Issuer, Audience (our entity ID), Destination/Recipient and time conditions match;
 * - InResponseTo names a request we issued in the last 10 minutes, to this same
 *   browser (a random cookie set when the request was made), and it is used once;
 * - the assertion ID has not been seen before (replay protection);
 * - the email address is on one of this organization's own domains, and an
 *   existing account belongs to this organization. An IdP can only ever sign
 *   people into the organization that configured it.
 *
 * Unsolicited (IdP-initiated) responses are refused: they can't be tied to a
 * request, which makes login CSRF and replay much easier.
 *
 * "Require single sign-on" turns off password sign-in (web, and account passwords
 * in mail apps; app passwords keep working) for everyone except the super admin,
 * who keeps a password so the organization can't be locked out by a broken IdP.
 * Only the super admin can change these settings: whoever controls the IdP can
 * sign in as anyone in the organization.
 */
import { X509Certificate, createHash } from "node:crypto";
import { and, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { SAML, ValidateInResponseTo, type CacheProvider, type Profile } from "@node-saml/node-saml";
import { DOMParser } from "@xmldom/xmldom";
import { getDb, schema } from "../db";
import { env, isPrivateOrigin } from "../env";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { decryptSecret, encryptSecret, hashToken, randomToken } from "../security/crypto";
import { generateSpKeyPair } from "./sp-keys";
import { createMailbox } from "../org/provisioning";
import { ipAllowed, ipBlockedError, securityForOrg } from "../auth/security-policy";
import { createSession, type ClientInfo } from "../auth/service";
import { hasSecondFactor } from "../auth/mfa";

const S = schema.ssoConfigs;
const C = schema.samlCache;
export const SSO_REQUEST_TTL_MS = 10 * 60_000;
const CLOCK_SKEW_MS = 2 * 60_000;
/** Password hash for accounts created by single sign-on: never matches any password. */
export const SSO_PASSWORD_HASH = "!sso";
const MAX_METADATA_BYTES = 512 * 1024;

// ---------------------------------------------------------------- service provider identity
export function spInfo(orgId: string) {
  const base = `${env().APP_ORIGIN.replace(/\/$/, "")}/api/auth/saml/${orgId}`;
  return { entityId: `${base}/metadata`, acsUrl: `${base}/acs`, metadataUrl: `${base}/metadata`, sloUrl: `${base}/slo` };
}

/** The organization's service-provider key pair (made on first use), decrypted. */
async function spKeys(c: typeof S.$inferSelect): Promise<{ privateKey: string; cert: string }> {
  if (c.spPrivateKeyEnc && c.spCert) return { privateKey: decryptSecret(c.spPrivateKeyEnc), cert: c.spCert };
  const { privateKeyPem, certPem } = await generateSpKeyPair(c.orgId);
  // Only the first writer's key is kept, so two requests at once can't leave mismatched halves.
  const [row] = await getDb().update(S).set({ spPrivateKeyEnc: encryptSecret(privateKeyPem), spCert: certPem })
    .where(and(eq(S.id, c.id), sql`${S.spPrivateKeyEnc} is null`)).returning();
  const saved = row ?? (await getDb().query.ssoConfigs.findFirst({ where: eq(S.id, c.id) }))!;
  return { privateKey: decryptSecret(saved.spPrivateKeyEnc!), cert: saved.spCert! };
}

// ---------------------------------------------------------------- certificates
const PEM_RE = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g;

/** Accepts PEM (one or more blocks) or a bare base64 certificate; returns normalized PEM blocks. */
export function normalizeCerts(input: string): string[] {
  const bodies = [...input.matchAll(PEM_RE)].map((m) => m[1]!);
  if (!bodies.length && input.trim()) bodies.push(input);
  return bodies.map((b) => {
    const clean = b.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]+=*$/.test(clean)) throw new AppError("invalid_input", "The certificate isn't valid. Paste the PEM text, starting with -----BEGIN CERTIFICATE-----");
    const pem = `-----BEGIN CERTIFICATE-----\n${clean.match(/.{1,64}/g)!.join("\n")}\n-----END CERTIFICATE-----`;
    try { new X509Certificate(pem); } catch { throw new AppError("invalid_input", "The certificate couldn't be read. Paste the IdP's signing certificate in PEM format"); }
    return pem;
  });
}

export function describeCert(pem: string) {
  const c = new X509Certificate(pem);
  return { subject: c.subject.replace(/\n/g, ", "), validFrom: new Date(c.validFrom).toISOString(), validTo: new Date(c.validTo).toISOString(), fingerprint256: c.fingerprint256 };
}

// ---------------------------------------------------------------- IdP metadata
/** Reads entity ID, sign-in URL (HTTP-Redirect) and signing certificates from IdP metadata XML. */
export function parseIdpMetadata(xml: string) {
  if (xml.length > MAX_METADATA_BYTES) throw new AppError("invalid_input", "The metadata file is too large");
  // Entities are never resolved by xmldom; DOCTYPEs are refused outright anyway.
  if (/<!DOCTYPE/i.test(xml)) throw new AppError("invalid_input", "The metadata can't contain a DOCTYPE");
  let failed = false;
  const doc = new DOMParser({ errorHandler: { error: () => { failed = true; }, fatalError: () => { failed = true; } } }).parseFromString(xml, "text/xml");
  if (failed || !doc?.documentElement) throw new AppError("invalid_input", "The metadata isn't valid XML");
  const byName = (root: Element | Document, local: string) => Array.from(root.getElementsByTagNameNS("*", local) as unknown as ArrayLike<Element>);
  const entity = doc.documentElement.localName === "EntityDescriptor" ? doc.documentElement : byName(doc, "EntityDescriptor")[0];
  const idp = entity && byName(entity, "IDPSSODescriptor")[0];
  if (!entity || !idp) throw new AppError("invalid_input", "This doesn't look like identity provider metadata (no IDPSSODescriptor)");
  const entityId = entity.getAttribute("entityID")?.trim();
  const sso = byName(idp, "SingleSignOnService").find((e) => e.getAttribute("Binding") === "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect");
  const certs = byName(idp, "KeyDescriptor").filter((k) => !k.getAttribute("use") || k.getAttribute("use") === "signing")
    .flatMap((k) => byName(k, "X509Certificate").map((x) => x.textContent ?? "")).filter(Boolean);
  if (!entityId) throw new AppError("invalid_input", "The metadata has no entityID");
  if (!sso?.getAttribute("Location")) throw new AppError("invalid_input", "The metadata has no sign-in URL for the HTTP-Redirect binding");
  if (!certs.length) throw new AppError("invalid_input", "The metadata has no signing certificate");
  const slo = byName(idp, "SingleLogoutService").find((e) => e.getAttribute("Binding") === "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect");
  return { idpEntityId: entityId, idpSsoUrl: sso.getAttribute("Location")!, idpCerts: [...new Set(certs.flatMap(normalizeCerts))], idpSloUrl: slo?.getAttribute("Location") ?? null };
}

// ---------------------------------------------------------------- admin settings
const attr = z.string().trim().min(1).max(300).nullable().optional();
const configInput = z.object({
  enabled: z.boolean().default(false),
  idpEntityId: z.string().trim().min(1).max(1000),
  idpSsoUrl: z.string().trim().url().max(2000).refine((u) => u.startsWith("https://") || env().NODE_ENV !== "production", "The sign-in URL must use https://"),
  /** PEM text; one or more certificates. */
  idpCerts: z.string().max(100_000),
  emailAttribute: attr,
  nameAttribute: attr,
  enforce: z.boolean().default(false),
  createUsers: z.boolean().default(false),
  idpSloUrl: z.string().trim().url().max(2000).refine((u) => u.startsWith("https://") || env().NODE_ENV !== "production", "The logout URL must use https://").nullable().optional(),
  allowIdpInitiated: z.boolean().default(false),
  signRequests: z.boolean().default(true),
});

const publicConfig = (c: typeof S.$inferSelect) => ({
  enabled: c.enabled, idpEntityId: c.idpEntityId, idpSsoUrl: c.idpSsoUrl, idpCerts: c.idpCerts.map((pem) => ({ pem, ...describeCert(pem) })),
  emailAttribute: c.emailAttribute, nameAttribute: c.nameAttribute, enforce: c.enforce, createUsers: c.createUsers,
  idpSloUrl: c.idpSloUrl, allowIdpInitiated: c.allowIdpInitiated, signRequests: c.signRequests,
  spCert: c.spCert ? { pem: c.spCert, ...describeCert(c.spCert) } : null,
  lastLoginAt: c.lastLoginAt, lastError: c.lastError, lastErrorAt: c.lastErrorAt,
});

export async function ssoOverview(orgId: string) {
  const c = await getDb().query.ssoConfigs.findFirst({ where: eq(S.orgId, orgId) });
  return { config: c ? publicConfig(c) : null, sp: spInfo(orgId) };
}

export async function saveSsoConfig(orgId: string, actorUserId: string, raw: unknown) {
  const v = configInput.parse(raw);
  const idpCerts = normalizeCerts(v.idpCerts);
  if (!idpCerts.length) throw new AppError("invalid_input", "Add the identity provider's signing certificate");
  if (v.enforce && !v.enabled) throw new AppError("invalid_input", "Turn single sign-on on before requiring it");
  const db = getDb();
  const values = {
    enabled: v.enabled, idpEntityId: v.idpEntityId, idpSsoUrl: v.idpSsoUrl, idpCerts, emailAttribute: v.emailAttribute || null, nameAttribute: v.nameAttribute || null,
    enforce: v.enforce, createUsers: v.createUsers, idpSloUrl: v.idpSloUrl || null, allowIdpInitiated: v.allowIdpInitiated, signRequests: v.signRequests, updatedAt: new Date(),
  };
  let [row] = await db.insert(S).values({ orgId, ...values }).onConflictDoUpdate({ target: S.orgId, set: values }).returning();
  // Make the service-provider key pair now, so the metadata the admin downloads already has it.
  if (!row!.spCert) { await spKeys(row!); row = (await db.query.ssoConfigs.findFirst({ where: eq(S.id, row!.id) }))!; }
  await audit({ orgId, actorUserId, action: "admin.sso.update", targetType: "org", targetId: orgId, meta: {
    enabled: v.enabled, enforce: v.enforce, createUsers: v.createUsers, idpEntityId: v.idpEntityId, certs: idpCerts.map((p) => describeCert(p).fingerprint256),
    idpSloUrl: v.idpSloUrl ?? null, allowIdpInitiated: v.allowIdpInitiated, signRequests: v.signRequests,
  } });
  return publicConfig(row!);
}

export async function removeSsoConfig(orgId: string, actorUserId: string) {
  const [row] = await getDb().delete(S).where(eq(S.orgId, orgId)).returning();
  if (!row) throw notFound("Single sign-on settings");
  await audit({ orgId, actorUserId, action: "admin.sso.remove", targetType: "org", targetId: orgId, meta: { idpEntityId: row.idpEntityId } });
  return { ok: true };
}

/** For password sign-in: true when the organization requires SSO and this person isn't the super admin. */
export async function passwordSignInBlocked(orgId: string | null | undefined, role: string | null | undefined): Promise<boolean> {
  if (!orgId || role === "super_admin") return false;
  const c = await getDb().query.ssoConfigs.findFirst({ where: eq(S.orgId, orgId), columns: { enabled: true, enforce: true } });
  return Boolean(c?.enabled && c.enforce);
}

// ---------------------------------------------------------------- SAML plumbing
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Postgres-backed request/assertion cache. Request IDs are only visible to the
 * browser that started them (binding = hash of its cookie), and are taken once.
 */
function cacheProvider(opts: { orgId: string; binding: string; returnTo?: string; onConsume?: (meta: { returnTo: string }) => void }): CacheProvider {
  const db = getDb();
  const reqKey = (k: string) => `req:${k}`;
  const live = (k: string) => and(eq(C.key, reqKey(k)), gt(C.expiresAt, new Date()), sql`${C.meta}->>'binding' = ${opts.binding}`, sql`${C.meta}->>'orgId' = ${opts.orgId}`);
  return {
    async saveAsync(key, value) {
      const createdAt = Date.now();
      await db.insert(C).values({ key: reqKey(key), value, meta: { orgId: opts.orgId, binding: opts.binding, returnTo: opts.returnTo ?? "/mail" }, expiresAt: new Date(createdAt + SSO_REQUEST_TTL_MS) });
      return { value, createdAt };
    },
    async getAsync(key) {
      return (await db.query.samlCache.findFirst({ where: live(key) }))?.value ?? null;
    },
    async consumeAsync(key) {
      const [row] = await db.delete(C).where(live(key)).returning();
      if (row?.meta) opts.onConsume?.({ returnTo: row.meta.returnTo });
      return row?.value ?? null;
    },
    async removeAsync(key) {
      // Only the browser that started a request can retire it.
      if (!key) return null;
      const [row] = await db.delete(C).where(live(key)).returning();
      return row?.value ?? null;
    },
    async saveIfAbsentAsync(key, value, expiresAtMs) {
      const rows = await db.insert(C).values({ key: `asn:${sha(key)}`, value, expiresAt: new Date(expiresAtMs) }).onConflictDoNothing().returning({ key: C.key });
      return rows.length === 1;
    },
  };
}

async function samlFor(c: typeof S.$inferSelect, cache: CacheProvider, opts: { inResponseTo?: ValidateInResponseTo } = {}) {
  const sp = spInfo(c.orgId);
  const keys = await spKeys(c);
  return new SAML({
    // Our key signs requests (when on) and decrypts assertions the IdP encrypts to us.
    ...(c.signRequests ? { privateKey: keys.privateKey } : {}),
    decryptionPvk: keys.privateKey,
    logoutUrl: c.idpSloUrl ?? undefined,
    logoutCallbackUrl: sp.sloUrl,
    entryPoint: c.idpSsoUrl,
    issuer: sp.entityId,
    callbackUrl: sp.acsUrl,
    audience: sp.entityId,
    idpIssuer: c.idpEntityId,
    idpCert: c.idpCerts,
    // The assertion carries the identity, so it must be signed; many IdPs don't sign the outer Response.
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    validateInResponseTo: opts.inResponseTo ?? ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: SSO_REQUEST_TTL_MS,
    rejectReplayedAssertions: true,
    acceptedClockSkewMs: CLOCK_SKEW_MS,
    maxAssertionAgeMs: SSO_REQUEST_TTL_MS,
    identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
    disableRequestedAuthnContext: true, // let the IdP pick (password + MFA, passkeys, ...)
    signatureAlgorithm: "sha256",
    digestAlgorithm: "sha256",
    cacheProvider: cache,
  });
}

/** Service provider metadata XML for the organization (to upload to the IdP). */
export async function spMetadata(orgId: string) {
  const sp = spInfo(orgId);
  const c = await getDb().query.ssoConfigs.findFirst({ where: eq(S.orgId, orgId) });
  const keys = c ? await spKeys(c) : null;
  const saml = new SAML({
    issuer: sp.entityId, callbackUrl: sp.acsUrl, idpCert: "unused", identifierFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress", wantAssertionsSigned: true,
    ...(keys ? { logoutCallbackUrl: sp.sloUrl, decryptionPvk: keys.privateKey, ...(c!.signRequests ? { privateKey: keys.privateKey } : {}) } : {}),
  });
  // Our certificate: for signing (AuthnRequestsSigned) and for encrypting assertions to us.
  return saml.generateServiceProviderMetadata(keys?.cert ?? null, keys && c!.signRequests ? keys.cert : null);
}

/** Only same-site paths, so a sign-in link can't send people elsewhere (shared with the sign-in page). */
import { safeReturnTo } from "../../lib/safe-return";
export { safeReturnTo };

// ---------------------------------------------------------------- sign-in
async function configForEmail(email: string) {
  const domain = email.trim().toLowerCase().split("@")[1];
  if (!domain) throw new AppError("invalid_input", "Enter your email address", { ssoError: "email_required" });
  const db = getDb();
  const found = await db.query.domains.findFirst({ where: eq(schema.domains.name, domain) });
  // Only a domain the organization has proven it owns (DNS check) sends its people to that organization's identity
  // provider: anyone can add a domain name first. A development server (private address) skips the check.
  const d = found && (found.verifiedAt || isPrivateOrigin(env().APP_ORIGIN)) ? found : undefined;
  const c = d ? await db.query.ssoConfigs.findFirst({ where: eq(S.orgId, d.orgId) }) : undefined;
  if (!c?.enabled) throw new AppError("not_found", "Single sign-on isn't set up for this email address. Sign in with your password.", { ssoError: "not_configured" });
  return c;
}

/** Starts SP-initiated sign-in. The caller sets `binding` as a cookie and redirects to `url`. */
export async function startSso(email: string, returnTo?: string | null) {
  const c = await configForEmail(email);
  const binding = randomToken(32);
  const saml = await samlFor(c, cacheProvider({ orgId: c.orgId, binding: sha(binding), returnTo: safeReturnTo(returnTo) }));
  const url = new URL(await saml.getAuthorizeUrlAsync("", undefined, {}));
  // Okta, Entra ID and Google prefill the username with this.
  url.searchParams.set("login_hint", email.trim().toLowerCase());
  return { url: url.toString(), binding, orgId: c.orgId };
}

const first = (v: unknown): string | undefined => (Array.isArray(v) ? first(v[0]) : typeof v === "string" ? v.trim() : undefined);
const EMAIL_RE = /^[^\s@]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/i;

function identityOf(c: typeof S.$inferSelect, p: Profile) {
  const raw = c.emailAttribute ? first(p[c.emailAttribute]) : p.nameID;
  const email = raw?.toLowerCase();
  if (!email || !EMAIL_RE.test(email)) {
    throw new AppError("forbidden", c.emailAttribute ? `The identity provider didn't send an email address in "${c.emailAttribute}"` : "The identity provider didn't send an email address as the NameID");
  }
  const name = (c.nameAttribute ? first(p[c.nameAttribute]) : undefined) ?? first(p["http://schemas.microsoft.com/identity/claims/displayname"]) ?? first(p.displayName);
  return { email, name: name?.slice(0, 100) || undefined };
}

export type SsoResult = { token: string; mfaPending: boolean; returnTo: string };

/** Sign-in failure reasons (login_events) → the short code the sign-in page is sent (`/login?sso_error=<code>`). */
const SSO_ERROR_CODES: Record<string, string> = {
  no_binding: "expired", invalid_response: "response_invalid", no_profile: "response_invalid", no_email: "no_email",
  foreign_domain: "foreign_domain", other_org: "other_org", no_account: "no_account", address_taken: "address_taken",
  suspended: "suspended", ip_blocked: "ip_blocked",
};

/**
 * Validates the IdP's POSTed response and signs the person in.
 * Throws AppError with a message that is safe to show; details go to the admin's "last error".
 */
export async function completeSso(orgId: string, samlResponse: string, binding: string | undefined, client: ClientInfo, relayState?: string | null): Promise<SsoResult> {
  const db = getDb();
  const c = z.string().uuid().safeParse(orgId).success ? await db.query.ssoConfigs.findFirst({ where: eq(S.orgId, orgId) }) : undefined;
  if (!c?.enabled) throw new AppError("forbidden", "Single sign-on isn't turned on for this organization", { ssoError: "sso_off" });
  let email: string | null = null;
  let userId: string | null = null;
  const fail = async (reason: string, message: string, adminDetail?: string, error?: AppError): Promise<never> => {
    await db.insert(schema.loginEvents).values({ userId, email: email ?? "(sso)", success: false, reason: `sso_${reason}`, ip: client.ip, userAgent: client.userAgent?.slice(0, 500) ?? null });
    await db.update(S).set({ lastError: (adminDetail ?? message).slice(0, 500), lastErrorAt: new Date() }).where(eq(S.id, c.id));
    // The sign-in page shows its own (translated) text for the short code in `details.ssoError` (sso/routes.ts).
    const ssoError = SSO_ERROR_CODES[reason] ?? "generic";
    throw error ? new AppError(error.code, error.message, { ...(error.details as object | undefined), ssoError }) : new AppError("forbidden", message, { ssoError });
  };
  // No browser cookie: either an IdP-initiated sign-in (only when the organization allows it) or an expired one.
  const idpInitiated = !binding;
  if (idpInitiated && !c.allowIdpInitiated) return fail("no_binding", "Your sign-in took too long or was started in another browser. Try again.", "A response arrived without the browser cookie set when sign-in started (expired, another browser, or an IdP-initiated sign-in, which is turned off).");

  let returnTo = idpInitiated ? safeReturnTo(relayState) : "/mail";
  let profile: Profile | null;
  try {
    // IdP-initiated: no request to match (InResponseTo is checked only if present, and then it must be ours);
    // the signature, audience, recipient, age and one-time use of the assertion are still enforced.
    const saml = await samlFor(c, cacheProvider({ orgId, binding: idpInitiated ? "idp-initiated" : sha(binding!), onConsume: (m) => { returnTo = safeReturnTo(m.returnTo); } }),
      { inResponseTo: idpInitiated ? ValidateInResponseTo.ifPresent : ValidateInResponseTo.always });
    profile = (await saml.validatePostResponseAsync({ SAMLResponse: samlResponse })).profile;
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    return fail("invalid_response", "Single sign-on failed: the identity provider's response couldn't be verified. Try again, or contact your administrator.", `Response rejected: ${msg}`);
  }
  if (!profile) return fail("no_profile", "The identity provider didn't sign you in.");

  let identity: { email: string; name?: string };
  try { identity = identityOf(c, profile); } catch (e) { return fail("no_email", (e as Error).message); }
  email = identity.email;

  // The address must be on this organization's own domains. name@alias-domain is name@its target domain.
  let domain = await db.query.domains.findFirst({ where: and(eq(schema.domains.name, email.split("@")[1]!), eq(schema.domains.orgId, orgId)) });
  if (domain?.aliasOfDomainId) {
    const target = await db.query.domains.findFirst({ where: and(eq(schema.domains.id, domain.aliasOfDomainId), eq(schema.domains.orgId, orgId)) });
    domain = target;
    if (target) email = `${email.split("@")[0]}@${target.name}`.toLowerCase();
  }
  if (!domain) return fail("foreign_domain", "This email address isn't on one of your organization's domains.", `The identity provider asserted ${email}, which isn't on one of the organization's domains`);

  let user = await db.query.users.findFirst({ where: eq(schema.users.email, email) });
  let member = user ? await db.query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.id) }) : undefined;
  if (user && member?.orgId === orgId) userId = user.id;
  if (user && member?.orgId !== orgId) return fail("other_org", "This account can't sign in with your organization's single sign-on.", `${email} belongs to a different organization`);
  if (!user) {
    if (!c.createUsers) return fail("no_account", "You don't have an account yet. Ask your administrator to add you.", `${email} has no account (creating accounts on first sign-in is off)`);
    const taken = (await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, email) })) ?? (await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, email) }))
      ?? (await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.address, email) }));
    if (taken) return fail("address_taken", "This address is used by a shared mailbox, alias or group, so it can't be a person's account.", `${email} is already used by a mailbox, alias or group`);
    const org = (await db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) }))!;
    const displayName = identity.name ?? email;
    user = await db.transaction(async (tx) => {
      const [u] = await tx.insert(schema.users).values({ email, passwordHash: SSO_PASSWORD_HASH, displayName, emailVerifiedAt: new Date() }).returning();
      await tx.insert(schema.orgMembers).values({ orgId, userId: u!.id, role: "user" });
      await createMailbox(tx, { orgId, domainId: domain.id, address: email!, displayName, quotaBytes: org.defaultQuotaBytes, ownerUserId: u!.id });
      await audit({ orgId, actorUserId: u!.id, action: "user.sso_provision", targetType: "user", targetId: u!.id, meta: { email } }, tx);
      return u!;
    });
    member = await db.query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.id) });
  }
  userId = user.id;
  if (user.status !== "active" || member?.status !== "active") return fail("suspended", "This account is suspended. Contact your administrator.", `${email} is suspended`);
  const security = await securityForOrg(orgId);
  if (!ipAllowed(security.ipRestriction, client.ip)) { const err = ipBlockedError(client.ip); return fail("ip_blocked", err.message, `${email} signed in from a blocked IP address`, err); }

  // Relaymail two-factor still applies on top of the IdP when the person turned it on.
  const mfaPending = await hasSecondFactor(user);
  const { token, session } = await createSession(user.id, client, mfaPending);
  // Remembered for single logout (the IdP names the session by NameID and SessionIndex).
  await db.update(schema.sessions).set({ samlOrgId: orgId, samlNameId: profile.nameID ?? null, samlNameIdFormat: profile.nameIDFormat ?? null, samlSessionIndex: profile.sessionIndex ?? null }).where(eq(schema.sessions.id, session.id));
  await db.insert(schema.loginEvents).values({ userId: user.id, email, success: true, reason: mfaPending ? "sso_mfa_pending" : idpInitiated ? "sso_idp_initiated" : "sso", ip: client.ip, userAgent: client.userAgent?.slice(0, 500) ?? null });
  await db.update(S).set({ lastLoginAt: new Date() }).where(eq(S.id, c.id));
  return { token, mfaPending, returnTo };
}

// ---------------------------------------------------------------- single logout
/**
 * Signing out of a single sign-on session: the identity provider's logout URL (a LogoutRequest naming
 * the person and their IdP session), when the organization has single logout set up; otherwise null.
 * The caller ends the Relaymail session itself either way.
 */
export async function samlLogoutUrl(sessionToken: string | undefined): Promise<string | null> {
  if (!sessionToken) return null;
  const db = getDb();
  const s = await db.query.sessions.findFirst({ where: eq(schema.sessions.tokenHash, hashToken(sessionToken)) });
  if (!s?.samlOrgId || !s.samlNameId) return null;
  const c = await db.query.ssoConfigs.findFirst({ where: eq(S.orgId, s.samlOrgId) });
  if (!c?.enabled || !c.idpSloUrl) return null;
  const saml = await samlFor(c, cacheProvider({ orgId: c.orgId, binding: "logout" }));
  return saml.getLogoutUrlAsync({ issuer: c.idpEntityId, nameID: s.samlNameId, nameIDFormat: s.samlNameIdFormat ?? "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress", sessionIndex: s.samlSessionIndex ?? undefined } as Profile, "", {});
}

/**
 * The single logout endpoint (HTTP-Redirect or POST):
 * - a LogoutRequest from the identity provider ends this organization's sessions for that person
 *   (that IdP session only, when it names one) and answers with a signed LogoutResponse;
 * - a LogoutResponse to our own request just finishes our sign-out.
 * Returns where to send the browser.
 */
export async function handleSlo(orgId: string, input: { query?: string; form?: Record<string, string> }): Promise<{ redirect: string; ended: number }> {
  const db = getDb();
  const c = z.string().uuid().safeParse(orgId).success ? await db.query.ssoConfigs.findFirst({ where: eq(S.orgId, orgId) }) : undefined;
  if (!c?.enabled) throw new AppError("forbidden", "Single sign-on isn't turned on for this organization", { ssoError: "sso_off" });
  const saml = await samlFor(c, cacheProvider({ orgId, binding: "logout" }), { inResponseTo: ValidateInResponseTo.ifPresent });
  let result: { profile: Profile | null; loggedOut: boolean; relayState?: string };
  try {
    if (input.query !== undefined) result = await saml.validateRedirectAsync(input.query);
    else if (input.form?.SAMLRequest) result = await saml.validatePostRequestAsync({ SAMLRequest: input.form.SAMLRequest });
    else if (input.form?.SAMLResponse) result = await saml.validatePostResponseAsync({ SAMLResponse: input.form.SAMLResponse });
    else throw new Error("No SAMLRequest or SAMLResponse");
  } catch (e) {
    await db.update(S).set({ lastError: `Logout message rejected: ${(e as Error).message}`.slice(0, 500), lastErrorAt: new Date() }).where(eq(S.id, c.id));
    throw new AppError("forbidden", "The identity provider's logout message couldn't be verified");
  }
  const appLogin = `${env().APP_ORIGIN.replace(/\/$/, "")}/login`;
  // A LogoutResponse to our request: we already ended the session before going to the IdP.
  if (!result.profile) return { redirect: appLogin, ended: 0 };
  // A LogoutRequest from the IdP: end the matching sessions in this organization.
  const p = result.profile;
  const ended = await db.update(schema.sessions).set({ revokedAt: new Date() })
    .where(and(eq(schema.sessions.samlOrgId, orgId), eq(schema.sessions.samlNameId, p.nameID), isNull(schema.sessions.revokedAt),
      p.sessionIndex ? eq(schema.sessions.samlSessionIndex, p.sessionIndex) : undefined))
    .returning({ id: schema.sessions.id });
  await audit({ orgId, action: "sso.single_logout", targetType: "org", targetId: orgId, meta: { nameId: p.nameID, sessions: ended.length } });
  return { redirect: await saml.getLogoutResponseUrlAsync(p, result.relayState ?? "", {}, true), ended: ended.length };
}

/** Maintenance: drop expired requests and assertion IDs. */
export async function purgeSamlCache() {
  await getDb().delete(C).where(lt(C.expiresAt, new Date()));
}
