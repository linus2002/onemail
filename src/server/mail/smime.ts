/**
 * S/MIME (RFC 8551): signed and encrypted mail, with the person's certificate held by Relaymail
 * (like hosted S/MIME in other business mail services).
 *
 * Certificates
 *  - Someone imports their certificate and private key (.p12 / .pfx) in Settings → S/MIME. The key is
 *    stored encrypted (APP_ENCRYPTION_KEY) and is used for signing their mail and decrypting mail sent
 *    to them. The certificate must be for one of their own addresses.
 *  - Recipients' certificates: colleagues' come from their imports; outside people's are collected
 *    automatically from correctly signed mail they send (smime_public_certs, per organization).
 *
 * Sending (buildMime → protectOutgoing): "Sign" wraps the message in multipart/signed (detached
 * SHA-256 signature); "Encrypt" wraps it (signed first, when both) in application/pkcs7-mime for every
 * recipient and the sender, so the Sent copy stays readable. Sending encrypted fails up front when a
 * recipient has no certificate.
 *
 * Receiving (ingestRaw → unwrapIncoming): encrypted mail is decrypted with the recipients' keys for
 * display and search (the original stays as received for mail apps and "View original"); signatures
 * are checked: valid / tampered, whether the certificate chains to a trusted authority (the system's
 * roots plus SMIME_EXTRA_CA_FILE), and whether it belongs to the From address. The result is kept on the
 * message (messages.smime) and shown in the reader.
 */
import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";
import { createPrivateKey, randomBytes, X509Certificate, type KeyObject } from "node:crypto";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { decryptSecret, encryptSecret } from "../security/crypto";
import { CmsError, checkCrl, crlUrls, decryptEnveloped, encryptEnveloped, readPkcs12, signDetached, verifySignedData } from "./smime-cms";
import { mailboxAddressSet } from "./domain-alias";
import { isInternalAddress } from "../migration/source";
import { assertIntegration, integrationAllowed } from "../auth/security-policy";

// ---------------------------------------------------------------- certificate details

/** Email addresses a certificate is for (subjectAltName rfc822Name, else the subject's emailAddress). */
export function certEmails(cert: X509Certificate): string[] {
  const san = (cert.subjectAltName ?? "").split(/,\s*/).filter((s) => s.startsWith("email:")).map((s) => s.slice(6).trim().toLowerCase());
  if (san.length) return [...new Set(san)];
  const m = /(?:^|\n)emailAddress=([^\n]+)/i.exec(cert.subject);
  return m ? [m[1]!.trim().toLowerCase()] : [];
}
const commonName = (dn: string) => /(?:^|\n)CN=([^\n]+)/.exec(dn)?.[1]?.trim() ?? dn.split("\n")[0] ?? "";
export const certSummary = (c: X509Certificate) => ({
  emails: certEmails(c), name: commonName(c.subject), issuer: commonName(c.issuer), notBefore: new Date(c.validFrom), notAfter: new Date(c.validTo),
  fingerprint: c.fingerprint256.replace(/:/g, "").toLowerCase(), serial: c.serialNumber,
});
const pemOf = (c: X509Certificate) => c.toString();
const usableFor = (c: X509Certificate, use: "sign" | "encrypt") => {
  // Key usage, when present, must allow the operation; extended key usage, when present, must include email protection.
  const eku = c.keyUsage; // Node reports *extended* key usage OIDs here
  if (eku && eku.length && !eku.includes("1.3.6.1.5.5.7.3.4") && !eku.includes("2.5.29.37.0")) return false;
  return use === "sign" || c.publicKey.asymmetricKeyType === "rsa" || c.publicKey.asymmetricKeyType === "ec";
};

// ---------------------------------------------------------------- trust

let roots: X509Certificate[] | null = null;
/** Trust anchors: the system's (Node's Mozilla list) and an optional PEM bundle in SMIME_EXTRA_CA_FILE. */
function trustRoots(): X509Certificate[] {
  if (roots) return roots;
  const pems = [...rootCertificates];
  const extra = process.env.SMIME_EXTRA_CA_FILE;
  if (extra) { try { pems.push(...(readFileSync(extra, "utf8").match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [])); } catch (e) { console.warn(`[smime] couldn't read SMIME_EXTRA_CA_FILE: ${(e as Error).message}`); } }
  roots = pems.flatMap((p) => { try { return [new X509Certificate(p)]; } catch { return []; } });
  return roots;
}
/** Tests: trust these too. */
export function setExtraTrustRoots(pems: string[]) { roots = [...trustRoots(), ...pems.map((p) => new X509Certificate(p))]; }

/**
 * The chain from a certificate (through the given intermediates) to a trust anchor, valid at `at`:
 * [cert, …, anchor], or null when it doesn't reach one. `extraAnchors`: the organization's own trusted CAs.
 */
export function trustedChain(cert: X509Certificate, intermediates: X509Certificate[], at: Date, extraAnchors: X509Certificate[] = []): X509Certificate[] | null {
  const anchors = [...trustRoots(), ...extraAnchors];
  const validAt = (c: X509Certificate) => new Date(c.validFrom) <= at && at <= new Date(c.validTo);
  const chain = [cert];
  let cur = cert;
  for (let depth = 0; depth < 6; depth++) {
    if (!validAt(cur)) return null;
    if (anchors.some((a) => a.fingerprint256 === cur.fingerprint256)) return chain;
    const anchor = anchors.find((a) => cur.checkIssued(a) && cur.verify(a.publicKey));
    if (anchor) return validAt(anchor) ? [...chain, anchor] : null;
    const next = intermediates.find((i) => i.fingerprint256 !== cur.fingerprint256 && cur.checkIssued(i) && cur.verify(i.publicKey) && i.ca);
    if (!next) return null;
    chain.push(next);
    cur = next;
  }
  return null;
}
export const chainsToTrusted = (cert: X509Certificate, intermediates: X509Certificate[], at: Date, extra: X509Certificate[] = []) => trustedChain(cert, intermediates, at, extra) !== null;

// ---------------------------------------------------------------- organizations' own trusted authorities

async function orgAnchors(orgIds: string[]): Promise<X509Certificate[]> {
  if (!orgIds.length) return [];
  const rows = await getDb().select({ certPem: schema.smimeTrustedCas.certPem }).from(schema.smimeTrustedCas).where(inArray(schema.smimeTrustedCas.orgId, orgIds));
  return rows.flatMap((r) => { try { return [new X509Certificate(r.certPem)]; } catch { return []; } });
}

export async function listTrustedCas(orgId: string) {
  const t = schema.smimeTrustedCas;
  return getDb().select({ id: t.id, name: t.name, fingerprint: t.fingerprint, notAfter: t.notAfter, createdAt: t.createdAt }).from(t).where(eq(t.orgId, orgId)).orderBy(t.name);
}

/** Admin: trust a certificate authority (PEM) for S/MIME in the organization. Only CA certificates. */
export async function addTrustedCa(ctx: { orgId: string; userId: string }, pem: string) {
  const m = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  let c: X509Certificate;
  try { c = new X509Certificate(m ? m[0] : pem.trim()); } catch { throw new AppError("invalid_input", "That isn't a certificate (paste the PEM text, -----BEGIN CERTIFICATE----- …)"); }
  if (!c.ca) throw new AppError("invalid_input", "That certificate isn't a certificate authority");
  if (new Date(c.validTo) < new Date()) throw new AppError("invalid_input", "That certificate has expired");
  const s = certSummary(c);
  const [row] = await getDb().insert(schema.smimeTrustedCas).values({ orgId: ctx.orgId, name: s.name || c.subject.split("\n")[0]!, fingerprint: s.fingerprint, certPem: c.toString(), notAfter: s.notAfter, addedBy: ctx.userId })
    .onConflictDoNothing().returning();
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.smime.trust_add", targetType: "certificate", targetId: s.fingerprint, meta: { name: s.name } });
  return row ?? null;
}

export async function removeTrustedCa(ctx: { orgId: string; userId: string }, id: string) {
  const [row] = await getDb().delete(schema.smimeTrustedCas).where(and(eq(schema.smimeTrustedCas.id, id), eq(schema.smimeTrustedCas.orgId, ctx.orgId))).returning();
  if (!row) throw notFound("Trusted authority");
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.smime.trust_remove", targetType: "certificate", targetId: row.fingerprint, meta: { name: row.name } });
}

// ---------------------------------------------------------------- revocation

export type CrlFetcher = (url: string) => Promise<Buffer>;
/** Downloads a CRL: public addresses only (checked when connecting), no redirects, 10 MB, 15 seconds. */
const httpFetchCrl: CrlFetcher = async (url) => {
  const u = new URL(url);
  const { lookup } = await import("node:dns/promises");
  const addrs = await lookup(u.hostname, { all: true });
  if (!addrs.length || addrs.some((a) => isInternalAddress(a.address))) throw new Error("The revocation list is on an internal address");
  const res = await fetch(u, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (res.status !== 200) throw new Error(`answered ${res.status}`);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > 10 * 1024 * 1024) throw new Error("too large");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 10 * 1024 * 1024) throw new Error("too large");
  return buf;
};
let fetchCrl: CrlFetcher = httpFetchCrl;
/** Tests: replace the CRL download (null restores it). */
export function setCrlFetcher(f: CrlFetcher | null) { fetchCrl = f ?? httpFetchCrl; crlCache.clear(); }
const crlCache = new Map<string, { der: Buffer; until: number }>();

/** Whether a certificate is revoked, from its authority's CRL: "good", "revoked" or "unknown" (no CRL, or it couldn't be checked). */
export async function revocationStatus(cert: X509Certificate, issuer: X509Certificate): Promise<"good" | "revoked" | "unknown"> {
  for (const url of crlUrls(cert).slice(0, 3)) {
    try {
      let hit = crlCache.get(url);
      if (!hit || hit.until < Date.now()) {
        const der = await fetchCrl(url);
        hit = { der, until: Date.now() + 6 * 3600_000 };
        crlCache.set(url, hit);
        if (crlCache.size > 200) crlCache.delete(crlCache.keys().next().value!);
      }
      const r = checkCrl(hit.der, cert, issuer);
      if (r.ok) return r.revoked ? "revoked" : "good";
    } catch (e) {
      console.warn(`[smime] revocation list ${url}: ${(e as Error).message}`);
    }
  }
  return "unknown";
}

// ---------------------------------------------------------------- the person's own certificates

async function ownAddresses(userId: string): Promise<Set<string>> {
  const db = getDb();
  const own = await db.select({ mb: schema.mailboxes }).from(schema.mailboxAccess).innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner")));
  const out = new Set<string>();
  for (const { mb } of own) for (const a of await mailboxAddressSet(mb)) out.add(a.toLowerCase());
  const sendAs = await db.select({ address: schema.sendAsAddresses.address }).from(schema.sendAsAddresses)
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.mailboxId, schema.sendAsAddresses.mailboxId), eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner")))
    .where(sql`${schema.sendAsAddresses.verifiedAt} is not null`).catch(() => []);
  for (const s of sendAs) out.add(s.address.toLowerCase());
  return out;
}

export async function importCertificate(userId: string, file: Buffer, password: string) {
  await assertIntegration(userId, "smime");
  let p12;
  try { p12 = readPkcs12(file, password); } catch (e) { throw new AppError("invalid_input", e instanceof CmsError ? e.message : "Couldn't read this file"); }
  const s = certSummary(p12.cert);
  if (!s.emails.length) throw new AppError("invalid_input", "This certificate isn't for an email address, so it can't be used for S/MIME");
  const mine = await ownAddresses(userId);
  // Every address on it must be the person's own: otherwise mail encrypted for a colleague would be sent to this key.
  const foreign = s.emails.filter((e) => !mine.has(e));
  if (foreign.length) throw new AppError("invalid_input", `This certificate is also for ${foreign.join(", ")}, which ${foreign.length === 1 ? "isn't one of your addresses" : "aren't your addresses"}`);
  if (s.notAfter < new Date()) throw new AppError("invalid_input", `This certificate expired on ${s.notAfter.toISOString().slice(0, 10)}`);
  if (!usableFor(p12.cert, "sign")) throw new AppError("invalid_input", "This certificate isn't allowed for email protection");
  const db = getDb();
  const member = await db.query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) });
  const keyPem = p12.key.export({ format: "pem", type: "pkcs8" }).toString();
  const [row] = await db.insert(schema.smimeCertificates).values({
    userId, emails: s.emails, name: s.name, issuer: s.issuer, serial: s.serial, fingerprint: s.fingerprint, notBefore: s.notBefore, notAfter: s.notAfter,
    certPem: pemOf(p12.cert), chainPem: p12.chain.map(pemOf).join(""), keyEnc: encryptSecret(keyPem),
  }).onConflictDoUpdate({ target: [schema.smimeCertificates.userId, schema.smimeCertificates.fingerprint], set: { keyEnc: encryptSecret(keyPem), chainPem: p12.chain.map(pemOf).join("") } }).returning();
  await audit({ orgId: member?.orgId, actorUserId: userId, action: "user.smime_import", targetType: "user", targetId: userId, meta: { emails: s.emails, issuer: s.issuer, notAfter: s.notAfter } });
  return view(row!);
}

const view = (r: typeof schema.smimeCertificates.$inferSelect) => ({ id: r.id, emails: r.emails, name: r.name, issuer: r.issuer, notBefore: r.notBefore, notAfter: r.notAfter, fingerprint: r.fingerprint, createdAt: r.createdAt });

export async function listCertificates(userId: string) {
  return (await getDb().select().from(schema.smimeCertificates).where(eq(schema.smimeCertificates.userId, userId)).orderBy(desc(schema.smimeCertificates.notAfter))).map(view);
}

export async function removeCertificate(userId: string, id: string) {
  const [row] = await getDb().delete(schema.smimeCertificates).where(and(eq(schema.smimeCertificates.id, id), eq(schema.smimeCertificates.userId, userId))).returning();
  if (!row) throw notFound("Certificate");
  const member = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) });
  await audit({ orgId: member?.orgId, actorUserId: userId, action: "user.smime_remove", targetType: "user", targetId: userId, meta: { emails: row.emails } });
}

/** The certificate (with key) that signs mail from this address for these people (newest valid first). */
async function signingCert(userIds: string[], from: string) {
  const allowed: string[] = [];
  for (const id of userIds) if (await integrationAllowed(id, "smime")) allowed.push(id);
  userIds = allowed;
  if (!userIds.length) return null;
  const rows = await getDb().select().from(schema.smimeCertificates)
    .where(and(inArray(schema.smimeCertificates.userId, userIds), gt(schema.smimeCertificates.notAfter, new Date()), sql`${schema.smimeCertificates.emails} ? ${from.toLowerCase()}`))
    .orderBy(desc(schema.smimeCertificates.notAfter)).limit(1);
  const r = rows[0];
  if (!r) return null;
  const chain = (r.chainPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((p) => new X509Certificate(p));
  return { cert: new X509Certificate(r.certPem), key: createPrivateKey(decryptSecret(r.keyEnc)), chain };
}

/** Every key these people hold (expired ones too: old mail still needs them). */
async function decryptionKeys(userIds: string[]): Promise<{ cert: X509Certificate; key: KeyObject }[]> {
  if (!userIds.length) return [];
  const rows = await getDb().select().from(schema.smimeCertificates).where(inArray(schema.smimeCertificates.userId, userIds));
  return rows.map((r) => ({ cert: new X509Certificate(r.certPem), key: createPrivateKey(decryptSecret(r.keyEnc)) }));
}

/** A recipient's certificate for encrypting: a colleague's imported one, else one collected from their signed mail. */
export async function recipientCertificate(orgId: string, address: string): Promise<X509Certificate | null> {
  const a = address.toLowerCase();
  const db = getDb();
  const own = await db.select({ certPem: schema.smimeCertificates.certPem }).from(schema.smimeCertificates)
    .innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.smimeCertificates.userId))
    .where(and(eq(schema.orgMembers.orgId, orgId), gt(schema.smimeCertificates.notAfter, new Date()), sql`${schema.smimeCertificates.emails} ? ${a}`))
    .orderBy(desc(schema.smimeCertificates.notAfter)).limit(1);
  const pem = own[0]?.certPem ?? (await db.select({ certPem: schema.smimePublicCerts.certPem }).from(schema.smimePublicCerts)
    .where(and(eq(schema.smimePublicCerts.orgId, orgId), eq(schema.smimePublicCerts.email, a), eq(schema.smimePublicCerts.trusted, true), gt(schema.smimePublicCerts.notAfter, new Date())))
    .orderBy(desc(schema.smimePublicCerts.notAfter)).limit(1))[0]?.certPem;
  if (!pem) return null;
  const c = new X509Certificate(pem);
  return usableFor(c, "encrypt") ? c : null;
}

/** What the composer offers: whether this From address can sign, and which recipients can't receive encrypted mail. */
export async function sendReadiness(userIds: string[], orgId: string, from: string, recipients: string[]) {
  const signer = await signingCert(userIds, from);
  const missing: string[] = [];
  for (const r of [...new Set(recipients.map((x) => x.toLowerCase()))]) if (!(await recipientCertificate(orgId, r))) missing.push(r);
  return { canSign: Boolean(signer), canEncrypt: Boolean(signer) && missing.length === 0, missing };
}

/** Certificates collected from signed mail (Settings → S/MIME, "People's certificates"). */
export async function listPublicCertificates(orgId: string) {
  const p = schema.smimePublicCerts;
  return getDb().select({ id: p.id, email: p.email, name: p.name, issuer: p.issuer, notAfter: p.notAfter, trusted: p.trusted, lastSeenAt: p.lastSeenAt })
    .from(p).where(eq(p.orgId, orgId)).orderBy(p.email).limit(1000);
}

// ---------------------------------------------------------------- MIME helpers

/** Splits RFC 5322 bytes into the header block and the body (latin1, so bytes survive). */
function splitMessage(raw: Buffer): { head: string; body: string } {
  const s = raw.toString("latin1");
  const m = /\r?\n\r?\n/.exec(s);
  if (!m) return { head: s, body: "" };
  return { head: s.slice(0, m.index), body: s.slice(m.index + m[0].length) };
}
type Header = { name: string; text: string };
function headers(head: string): Header[] {
  const out: Header[] = [];
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && out.length) out[out.length - 1]!.text += `\r\n${line}`;
    else if (line) out.push({ name: line.slice(0, line.indexOf(":")).trim().toLowerCase(), text: line });
  }
  return out;
}
const value = (hs: Header[], name: string) => {
  const h = hs.find((x) => x.name === name);
  return h ? h.text.slice(h.text.indexOf(":") + 1).replace(/\r\n[ \t]+/g, " ").trim() : "";
};
const param = (v: string, name: string) => new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]*))`, "i").exec(v)?.slice(1).find((x) => x !== undefined) ?? "";
const CONTENT_HEADERS = new Set(["content-type", "content-transfer-encoding", "content-disposition", "content-id", "content-description", "content-language"]);
const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
const b64lines = (b: Buffer) => b.toString("base64").replace(/.{1,76}/g, "$&\r\n");

/** The message's content part (its Content-* headers and body) as a MIME entity, and the other headers. */
function contentEntity(raw: Buffer): { outer: Header[]; entity: string } {
  const { head, body } = splitMessage(raw);
  const hs = headers(head);
  const content = hs.filter((h) => CONTENT_HEADERS.has(h.name));
  return { outer: hs.filter((h) => !CONTENT_HEADERS.has(h.name)), entity: `${crlf(content.map((h) => h.text).join("\r\n"))}\r\n\r\n${crlf(body)}` };
}
const assemble = (outer: Header[], entity: string) => Buffer.from(`${outer.map((h) => h.text).join("\r\n")}\r\n${entity}`, "latin1");

// ---------------------------------------------------------------- sending

export type SmimeRequest = { sign: boolean; encrypt: boolean };

/**
 * Signs and/or encrypts a built message. `userIds`: whose certificates may sign (the person sending,
 * then the mailbox owner). Throws AppError when it can't be done (no certificate, recipient without one).
 */
export async function protectOutgoing(raw: Buffer, req: SmimeRequest, ctx: { userIds: string[]; orgId: string; from: string; recipients: string[] }): Promise<Buffer> {
  if (!req.sign && !req.encrypt) return raw;
  const signer = await signingCert(ctx.userIds, ctx.from);
  if (!signer) throw new AppError("invalid_input", `You have no valid S/MIME certificate for ${ctx.from}. Import one in Settings → S/MIME.`);
  let { outer, entity } = contentEntity(raw);
  if (req.sign) {
    const boundary = `----=_smime_${randomBytes(12).toString("hex")}`;
    const p7s = signDetached(Buffer.from(entity, "latin1"), signer);
    entity = [
      `Content-Type: multipart/signed; protocol="application/pkcs7-signature"; micalg=sha-256;\r\n boundary="${boundary}"`, "",
      "This is a cryptographically signed message in MIME format.", "",
      `--${boundary}`, entity, `--${boundary}`,
      `Content-Type: application/pkcs7-signature; name="smime.p7s"`, "Content-Transfer-Encoding: base64", `Content-Disposition: attachment; filename="smime.p7s"`,
      "Content-Description: S/MIME Cryptographic Signature", "", b64lines(p7s) + `--${boundary}--`, "",
    ].join("\r\n");
  }
  if (req.encrypt) {
    const certs: X509Certificate[] = [];
    const missing: string[] = [];
    for (const r of [...new Set(ctx.recipients.map((x) => x.toLowerCase()))]) {
      const c = await recipientCertificate(ctx.orgId, r);
      if (c) certs.push(c); else missing.push(r);
    }
    if (missing.length) throw new AppError("invalid_input", `Can't encrypt: no certificate for ${missing.join(", ")}. They need to send you a signed message first.`);
    let p7m: Buffer;
    try { p7m = encryptEnveloped(Buffer.from(entity, "latin1"), [...certs, signer.cert]); } catch (e) { throw new AppError("invalid_input", (e as Error).message); }
    entity = [
      `Content-Type: application/pkcs7-mime; smime-type=enveloped-data; name="smime.p7m"`, "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="smime.p7m"`, "Content-Description: S/MIME Encrypted Message", "", b64lines(p7m),
    ].join("\r\n");
  }
  if (!outer.some((h) => h.name === "mime-version")) outer = [...outer, { name: "mime-version", text: "MIME-Version: 1.0" }];
  return assemble(outer, entity);
}

// ---------------------------------------------------------------- receiving

export type SmimeStatus = {
  encrypted?: { decrypted: boolean; reason?: string };
  signed?: { valid: boolean; trusted: boolean; reason?: string; revocation?: "good" | "revoked" | "unknown"; signer: { name: string; emails: string[]; issuer: string; notAfter: string; fingerprint: string } | null; fromMatches: boolean };
};

/** Quick check on the top-level Content-Type, so ordinary mail skips all of this. */
export function looksLikeSmime(raw: Buffer): boolean {
  const head = splitMessage(raw.subarray(0, 64 * 1024)).head;
  const ct = value(headers(head), "content-type").toLowerCase();
  return /^(application\/(x-)?pkcs7-mime|multipart\/signed)/.test(ct) && (ct.startsWith("application") || /pkcs7-signature/.test(ct));
}

function decodeBody(body: string, cte: string): Buffer {
  return /base64/i.test(cte) ? Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64") : Buffer.from(body, "latin1");
}

/**
 * Opens S/MIME mail for display: decrypts with these people's keys, checks signatures. Returns the bytes
 * to parse (headers of the original, content of the inner message) and the status; null when it isn't S/MIME.
 * Certificates of correctly signed mail are collected for these organizations.
 */
export async function unwrapIncoming(raw: Buffer, opts: { userIds: string[]; orgIds: string[] }): Promise<{ parseRaw: Buffer; status: SmimeStatus } | null> {
  if (!looksLikeSmime(raw)) return null;
  const status: SmimeStatus = {};
  let { outer, entity } = contentEntity(raw);
  // The From address, to match against the signer's certificate.
  const fromHeader = value(outer, "from");
  const from = (/<([^<>\s]+@[^<>\s]+)>/.exec(fromHeader) ?? /([^\s<>",;:]+@[^\s<>",;:]+)/.exec(fromHeader))?.[1]?.toLowerCase() ?? null;
  const ctx = { ...opts, from };
  for (let layer = 0; layer < 3; layer++) {
    const { head, body } = splitMessage(Buffer.from(entity, "latin1"));
    const hs = headers(head);
    const ct = value(hs, "content-type");
    const type = ct.split(";")[0]!.trim().toLowerCase();
    if (type === "application/pkcs7-mime" || type === "application/x-pkcs7-mime") {
      const p7 = decodeBody(body, value(hs, "content-transfer-encoding"));
      const smimeType = param(ct, "smime-type").toLowerCase();
      if (smimeType === "signed-data") {
        const v = verifySignedData(p7, null);
        status.signed = await signedStatus(v, ctx);
        if (!v.content) break;
        entity = crlf(v.content.toString("latin1"));
        continue;
      }
      // enveloped-data (or no smime-type, as some programs send)
      try {
        entity = crlf(decryptEnveloped(p7, await decryptionKeys(ctx.userIds)).toString("latin1"));
        status.encrypted = { decrypted: true };
        continue;
      } catch (e) {
        status.encrypted = { decrypted: false, reason: e instanceof CmsError ? e.message : "The message couldn't be decrypted" };
        break;
      }
    }
    if (type === "multipart/signed") {
      const boundary = param(ct, "boundary");
      const parts = body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:--)?[ \\t]*\\r?\\n?`));
      // parts[0] is the preamble; parts[1] the signed content (exact bytes); parts[2] the signature.
      const signedPart = parts[1], sigPart = parts[2];
      if (signedPart === undefined || sigPart === undefined) break;
      const sig = splitMessage(Buffer.from(sigPart, "latin1"));
      const v = verifySignedData(decodeBody(sig.body, value(headers(sig.head), "content-transfer-encoding")), Buffer.from(crlf(signedPart), "latin1"));
      status.signed = await signedStatus(v, ctx);
      entity = crlf(signedPart);
      continue;
    }
    break;
  }
  return { parseRaw: assemble(outer.filter((h) => h.name !== "mime-version").concat({ name: "mime-version", text: "MIME-Version: 1.0" }), entity), status };
}

async function signedStatus(v: ReturnType<typeof verifySignedData>, ctx: { orgIds: string[]; from: string | null }): Promise<NonNullable<SmimeStatus["signed"]>> {
  const signer = v.signer ? certSummary(v.signer) : null;
  // Checked as of now (when the mail arrives): the signing time is chosen by the signer, so a backdated
  // signature can't make an expired or replaced certificate look valid.
  const at = new Date();
  const fromMatches = Boolean(signer && ctx.from && signer.emails.includes(ctx.from.toLowerCase()));
  const chain = v.valid && v.signer ? trustedChain(v.signer, v.certificates, at, await orgAnchors(ctx.orgIds)) : null;
  // Revocation is checked only for certificates from a trusted authority (its CRL address can then be trusted too).
  const revocation = chain && chain.length > 1 ? await revocationStatus(chain[0]!, chain[1]!) : undefined;
  const trusted = Boolean(chain) && revocation !== "revoked";
  let reason = v.reason;
  if (revocation === "revoked") reason = "The signer's certificate was revoked by its authority";
  // Remember the sender's certificate, so replies can be encrypted to them. Only one from a trusted
  // authority: anyone can sign a forged From with a self-made certificate and catch mail meant for that person.
  if (v.valid && v.signer && fromMatches && trusted && usableFor(v.signer, "encrypt") && new Date(v.signer.validTo) > new Date()) {
    const s = certSummary(v.signer);
    for (const orgId of ctx.orgIds) {
      await getDb().insert(schema.smimePublicCerts).values({ orgId, email: ctx.from!.toLowerCase(), name: s.name, issuer: s.issuer, fingerprint: s.fingerprint, notAfter: s.notAfter, certPem: pemOf(v.signer), trusted })
        .onConflictDoUpdate({ target: [schema.smimePublicCerts.orgId, schema.smimePublicCerts.email, schema.smimePublicCerts.fingerprint], set: { lastSeenAt: new Date(), trusted } })
        .catch((e: unknown) => console.warn("[smime] couldn't save a sender's certificate", e));
    }
  }
  return { valid: v.valid, trusted, reason, fromMatches, revocation, signer: signer ? { name: signer.name, emails: signer.emails, issuer: signer.issuer, notAfter: signer.notAfter.toISOString(), fingerprint: signer.fingerprint } : null };
}
