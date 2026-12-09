/**
 * OpenPGP (RFC 9580 keys, PGP/MIME RFC 3156), next to S/MIME (smime.ts).
 *
 * Keys: people generate a key (Curve25519) or import their own (armored, unlocked with its passphrase) in
 * Settings → Encryption; every address on it must be theirs. The private key is kept encrypted with the
 * server's key, like S/MIME keys. Others' public keys come from the Autocrypt header of mail they send
 * (only when it passed DMARC, so a forged From can't plant a key), from importing, and from the Web Key
 * Directory of their domain. Relaymail publishes its own users' keys in a Web Key Directory too.
 *
 * Sending: PGP/MIME signed (multipart/signed) and/or encrypted (multipart/encrypted) to every recipient
 * and the sender. Every outgoing mail of someone with a key carries an Autocrypt header.
 * Receiving: PGP/MIME and inline PGP are decrypted with the recipient's keys and signatures checked.
 */
import { createHash, randomBytes } from "node:crypto";
import * as openpgp from "openpgp";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { decryptSecret, encryptSecret } from "../security/crypto";
import { assemble, contentEntity, crlf, decodeBody, headers, ownAddresses, param, splitMessage, value, type Header } from "./smime";

const K = schema.pgpKeys, PK = schema.pgpPublicKeys;
const lower = (s: string) => s.trim().toLowerCase();
const emailsOf = (key: openpgp.Key) => [...new Set(key.users.map((u) => u.userID?.email).filter((e): e is string => Boolean(e)).map(lower))];

// ---------------------------------------------------------------- own keys

async function keepPrivateKey(userId: string, priv: openpgp.PrivateKey) {
  const pub = priv.toPublic();
  const expires = await priv.getExpirationTime();
  const [row] = await getDb().insert(K).values({
    userId, fingerprint: priv.getFingerprint().toUpperCase(), emails: emailsOf(priv), publicArmored: pub.armor(),
    privateEnc: encryptSecret(priv.armor()), expiresAt: expires instanceof Date ? expires : null,
  }).onConflictDoNothing().returning();
  if (!row) throw new AppError("conflict", "You already have this key");
  wkdCache.clear();
  return summary(row);
}

const summary = (r: typeof K.$inferSelect) => ({ id: r.id, fingerprint: r.fingerprint, emails: r.emails, createdAt: r.createdAt, expiresAt: r.expiresAt });

export async function listKeys(userId: string) {
  return (await getDb().select().from(K).where(eq(K.userId, userId)).orderBy(desc(K.createdAt))).map(summary);
}

/**
 * A new Curve25519 key for the person's addresses (no passphrase: the server keeps it encrypted). When they already
 * have a usable key for one of them, only with `replace` (the new key then takes over; the old one stays, so mail
 * encrypted to it can still be opened).
 */
export async function generateKeyFor(userId: string, name: string, emails: string[], opts: { replace?: boolean } = {}) {
  const mine = await ownAddresses(userId);
  const want = emails.map(lower).filter((e) => mine.has(e));
  if (!want.length) throw new AppError("invalid_input", "Choose at least one of your own addresses");
  if (!opts.replace) {
    const now = new Date();
    const have = (await getDb().select({ emails: K.emails, expiresAt: K.expiresAt }).from(K).where(eq(K.userId, userId)))
      .filter((r) => !r.expiresAt || r.expiresAt > now).flatMap((r) => r.emails).filter((e) => want.includes(e));
    if (have.length) throw new AppError("conflict", `You already have a key for ${[...new Set(have)].join(", ")}`);
  }
  const { privateKey } = await openpgp.generateKey({ type: "curve25519", userIDs: want.map((email) => ({ name, email })), format: "object" });
  return keepPrivateKey(userId, privateKey);
}

/** Imports an armored private key, unlocked with its passphrase. Every address on it must be the person's own. */
export async function importKey(userId: string, armored: string, passphrase: string) {
  let priv: openpgp.PrivateKey;
  try { priv = await openpgp.readPrivateKey({ armoredKey: armored }); } catch { throw new AppError("invalid_input", "That isn't an OpenPGP private key"); }
  if (!priv.isDecrypted()) {
    try { priv = await openpgp.decryptKey({ privateKey: priv, passphrase }); } catch { throw new AppError("invalid_input", "Wrong passphrase"); }
  }
  const emails = emailsOf(priv);
  const mine = await ownAddresses(userId);
  const foreign = emails.filter((e) => !mine.has(e));
  if (!emails.length) throw new AppError("invalid_input", "This key has no email address");
  if (foreign.length) throw new AppError("invalid_input", `This key is also for ${foreign.join(", ")}, which isn't one of your addresses`);
  return keepPrivateKey(userId, priv);
}

export async function deleteKey(userId: string, id: string) {
  const [row] = await getDb().delete(K).where(and(eq(K.id, id), eq(K.userId, userId))).returning();
  if (!row) throw notFound("Key");
  wkdCache.clear();
}

export async function publicKeyArmored(userId: string, id: string) {
  const row = await getDb().query.pgpKeys.findFirst({ where: and(eq(K.id, id), eq(K.userId, userId)) });
  if (!row) throw notFound("Key");
  return row.publicArmored;
}

/** The newest usable private key of these people for an address. */
async function privateKeyFor(userIds: string[], email: string): Promise<openpgp.PrivateKey | null> {
  if (!userIds.length) return null;
  const rows = await getDb().select().from(K).where(inArray(K.userId, userIds)).orderBy(desc(K.createdAt));
  for (const r of rows) {
    if (!r.emails.includes(lower(email))) continue;
    if (r.expiresAt && r.expiresAt < new Date()) continue;
    return openpgp.readPrivateKey({ armoredKey: decryptSecret(r.privateEnc) });
  }
  return null;
}
async function allPrivateKeys(userIds: string[]): Promise<openpgp.PrivateKey[]> {
  if (!userIds.length) return [];
  const rows = await getDb().select().from(K).where(inArray(K.userId, userIds));
  return Promise.all(rows.map((r) => openpgp.readPrivateKey({ armoredKey: decryptSecret(r.privateEnc) })));
}

// ---------------------------------------------------------------- others' public keys

/*
 * Where a stored public key came from (pgp_public_keys.source). A key someone imported by hand is theirs alone:
 * "import:<userId> <userId>…" lists everyone who imported it, and nobody else uses it, so one member can't swap an
 * outside contact's key for the whole organization. Keys that came over a channel proving the address (Autocrypt
 * on mail that passed DMARC, the domain's Web Key Directory) and keys an administrator imported ("import") are
 * shared with the organization.
 */
type SharedSource = "autocrypt" | "import" | "wkd";
const PERSONAL = "import:";
const isShared = (source: string) => !source.startsWith(PERSONAL);
const importersOf = (source: string) => (isShared(source) ? [] : source.slice(PERSONAL.length).split(" ").filter(Boolean));
/** Which of an address's keys a person uses (lower first; -1: not theirs to use): their own import, then proven keys, then an administrator's import. */
function rank(source: string, userId: string | null | undefined): number {
  if (!isShared(source)) return userId && importersOf(source).includes(userId) ? 0 : -1;
  return source === "import" ? 2 : 1;
}

/** Whether this person administers the organization (their imports are shared with everyone, they can remove shared keys). */
export async function isOrgAdmin(userId: string, orgId: string): Promise<boolean> {
  const m = await getDb().query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.userId, userId)), columns: { role: true, status: true } });
  return Boolean(m && m.status === "active" && (m.role === "admin" || m.role === "super_admin"));
}

/**
 * A recipient's key: a colleague's own key, else a stored one (see rank: the person's own import, then Autocrypt /
 * WKD, then an administrator's import), else one found in their Web Key Directory. `userId`: whose personal imports count.
 */
export async function recipientKey(orgId: string, email: string, opts: { wkd?: boolean; userId?: string | null } = {}): Promise<openpgp.PublicKey | null> {
  const a = lower(email);
  const db = getDb();
  const own = await db.select({ armored: K.publicArmored, emails: K.emails, expiresAt: K.expiresAt }).from(K)
    .innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, K.userId)).where(eq(schema.orgMembers.orgId, orgId)).orderBy(desc(K.createdAt));
  const mineKey = own.find((r) => r.emails.includes(a) && (!r.expiresAt || r.expiresAt > new Date()));
  if (mineKey) return openpgp.readKey({ armoredKey: mineKey.armored });
  const rows = await db.select({ armored: PK.armored, source: PK.source }).from(PK).where(and(eq(PK.orgId, orgId), eq(PK.email, a))).orderBy(desc(PK.lastSeenAt));
  let best: { armored: string } | null = null, bestRank = Infinity;
  for (const r of rows) { const k = rank(r.source, opts.userId); if (k >= 0 && k < bestRank) { best = r; bestRank = k; } }
  if (best) return openpgp.readKey({ armoredKey: best.armored });
  if (opts.wkd) {
    const found = await wkdLookup(a).catch(() => null);
    if (found) { await rememberKey(orgId, a, found, "wkd"); return found; }
  }
  return null;
}

/** Stores a key for an address: shared with the organization, or (with `importer`) for that person alone. */
async function rememberKey(orgId: string, email: string, key: openpgp.PublicKey, source: SharedSource, importer?: string) {
  if (!emailsOf(key).includes(lower(email))) return;
  const values = { orgId, email: lower(email), fingerprint: key.getFingerprint().toUpperCase(), armored: key.armor() };
  const db = getDb();
  if (importer) {
    await db.transaction(async (tx) => {
      const [row] = await tx.select({ id: PK.id, source: PK.source }).from(PK)
        .where(and(eq(PK.orgId, orgId), eq(PK.email, values.email), eq(PK.fingerprint, values.fingerprint))).for("update");
      if (!row) { await tx.insert(PK).values({ ...values, source: `${PERSONAL}${importer}` as SharedSource }).onConflictDoNothing(); return; }
      const source = isShared(row.source) ? row.source : `${PERSONAL}${[...new Set([...importersOf(row.source), importer])].join(" ")}`;
      await tx.update(PK).set({ source: source as SharedSource, lastSeenAt: new Date() }).where(eq(PK.id, row.id));
    });
    return;
  }
  // A key someone imported for themselves becomes shared once Autocrypt, WKD or an administrator vouches for it too.
  await db.insert(PK).values({ ...values, source })
    .onConflictDoUpdate({ target: [PK.orgId, PK.email, PK.fingerprint], set: { lastSeenAt: new Date(), source: sql`case when ${PK.source} like ${`${PERSONAL}%`} then excluded.source else ${PK.source} end` } });
}

/** Imports someone's public key: for the importer alone, or for the whole organization when an administrator imports it. */
export async function importPublicKey(orgId: string, armored: string, by: { userId: string; shared: boolean }) {
  let key: openpgp.PublicKey;
  try { key = await openpgp.readKey({ armoredKey: armored }); } catch { throw new AppError("invalid_input", "That isn't an OpenPGP public key"); }
  const emails = emailsOf(key);
  if (!emails.length) throw new AppError("invalid_input", "This key has no email address");
  for (const e of emails) await rememberKey(orgId, e, key.isPrivate() ? key.toPublic() : key, "import", by.shared ? undefined : by.userId);
  return { fingerprint: key.getFingerprint().toUpperCase(), emails, shared: by.shared };
}

/** The keys this person uses: their own imports and the organization's shared keys (`personal` tells which). */
export async function listPublicKeys(orgId: string, userId: string | null = null, isAdmin = false) {
  const rows = await getDb().select({ id: PK.id, email: PK.email, fingerprint: PK.fingerprint, source: PK.source, lastSeenAt: PK.lastSeenAt }).from(PK)
    .where(and(eq(PK.orgId, orgId), userId ? sql`(${PK.source} not like ${`${PERSONAL}%`} or ${PK.source} like ${`%${userId}%`})` : sql`${PK.source} not like ${`${PERSONAL}%`}`))
    .orderBy(PK.email).limit(1000);
  return rows.filter((r) => rank(r.source, userId) >= 0).map((r) => ({
    id: r.id, email: r.email, fingerprint: r.fingerprint, source: (isShared(r.source) ? r.source : "import") as SharedSource, lastSeenAt: r.lastSeenAt,
    personal: !isShared(r.source), canRemove: !isShared(r.source) || isAdmin,
  }));
}

/** Removes a key from this person's list: their own import (others who imported it keep it), or a shared key (administrators only). */
export async function removePublicKey(orgId: string, userId: string, id: string, isAdmin: boolean) {
  const db = getDb();
  const row = await db.query.pgpPublicKeys.findFirst({ where: and(eq(PK.id, id), eq(PK.orgId, orgId)) });
  if (!row || rank(row.source, userId) < 0) throw notFound("Key");
  if (!isShared(row.source)) {
    const rest = importersOf(row.source).filter((u) => u !== userId);
    if (rest.length) await db.update(PK).set({ source: `${PERSONAL}${rest.join(" ")}` as SharedSource }).where(eq(PK.id, id));
    else await db.delete(PK).where(eq(PK.id, id));
    return;
  }
  if (!isAdmin) throw new AppError("forbidden", "Only an administrator can remove a key shared with the organization");
  await db.delete(PK).where(eq(PK.id, id));
}

// ---------------------------------------------------------------- Web Key Directory (draft-koch-openpgp-webkey-service)

const ZB32 = "ybndrfg8ejkmcpqxot1uwisza345h769";
export function zbase32(buf: Buffer): string {
  let bits = "", out = "";
  for (const b of buf) bits += b.toString(2).padStart(8, "0");
  for (let i = 0; i < bits.length; i += 5) out += ZB32[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  return out;
}
export const wkdHash = (local: string) => zbase32(createHash("sha1").update(local.toLowerCase()).digest());

type Fetcher = (url: string) => Promise<Buffer | null>;
const httpFetch: Fetcher = async (url) => {
  const { safeRequest } = await import("../platform/safe-http");
  const r = await safeRequest(url, { timeoutMs: 8000, maxBytes: 256 * 1024 });
  return r.status === 200 ? r.body : null;
};
let fetchWkd: Fetcher = httpFetch;
/** Tests: replace the WKD download (null restores it). Also forgets earlier misses. */
export function setWkdFetcher(f: Fetcher | null) { fetchWkd = f ?? httpFetch; wkdMisses.clear(); }

/** Addresses whose domain had no key for them, and until when that answer is reused (a miss costs two HTTP requests). */
const wkdMisses = new Map<string, number>();
const WKD_MISS_TTL_MS = 30 * 60_000, WKD_MISS_MAX = 5000;

async function wkdLookup(email: string): Promise<openpgp.PublicKey | null> {
  const until = wkdMisses.get(email);
  if (until && until > Date.now()) return null;
  const found = await wkdFetch(email);
  if (found) wkdMisses.delete(email);
  else {
    if (wkdMisses.size >= WKD_MISS_MAX) for (const [k, t] of wkdMisses) if (t <= Date.now() || wkdMisses.size >= WKD_MISS_MAX) wkdMisses.delete(k);
    wkdMisses.set(email, Date.now() + WKD_MISS_TTL_MS);
  }
  return found;
}

async function wkdFetch(email: string): Promise<openpgp.PublicKey | null> {
  const [local, domain] = email.split("@") as [string, string];
  const h = wkdHash(local);
  const urls = [`https://openpgpkey.${domain}/.well-known/openpgpkey/${domain}/hu/${h}?l=${encodeURIComponent(local)}`, `https://${domain}/.well-known/openpgpkey/hu/${h}?l=${encodeURIComponent(local)}`];
  for (const u of urls) {
    const body = await fetchWkd(u).catch(() => null);
    if (!body?.length) continue;
    const key = await openpgp.readKey({ binaryKey: new Uint8Array(body) }).catch(() => null);
    if (key && emailsOf(key).includes(email)) return key;
  }
  return null;
}

/**
 * Per hosted domain, WKD hash → armored key (the newest usable key for that address), kept briefly so the public
 * endpoint doesn't read the key table on every request. Cleared whenever someone's own keys change.
 */
const wkdCache = new Map<string, { until: number; byHash: Map<string, { armored: string; expiresAt: Date | null }> }>();
const WKD_CACHE_TTL_MS = 60_000, WKD_CACHE_MAX_DOMAINS = 1000;
/** Requests per client address per minute on the public WKD endpoint. */
const WKD_RATE_PER_MIN = 120;
const wkdHits = new Map<string, number[]>();

function wkdRateLimit(ip: string | null | undefined) {
  const key = ip ?? "?", now = Date.now();
  const recent = (wkdHits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= WKD_RATE_PER_MIN) throw new AppError("rate_limited", "Too many key lookups. Try again in a minute.");
  recent.push(now);
  wkdHits.set(key, recent);
  if (wkdHits.size > 10_000) for (const [k, ts] of wkdHits) if (!ts.some((t) => now - t < 60_000)) wkdHits.delete(k);
}

async function wkdKeysFor(domain: string) {
  const hit = wkdCache.get(domain);
  if (hit && hit.until > Date.now()) return hit.byHash;
  // Only keys with an address on this domain (the jsonb array is searched in SQL), newest first.
  const rows = await getDb().select({ armored: K.publicArmored, emails: K.emails, expiresAt: K.expiresAt }).from(K)
    .where(sql`exists (select 1 from jsonb_array_elements_text(${K.emails}) as e where lower(split_part(e, '@', 2)) = ${domain})`)
    .orderBy(desc(K.createdAt));
  const byHash = new Map<string, { armored: string; expiresAt: Date | null }>();
  const now = new Date();
  for (const r of rows) {
    if (r.expiresAt && r.expiresAt < now) continue;
    for (const e of r.emails) {
      const [l, dom] = e.split("@");
      const h = dom === domain && l ? wkdHash(l) : null;
      if (h && !byHash.has(h)) byHash.set(h, { armored: r.armored, expiresAt: r.expiresAt });
    }
  }
  if (wkdCache.size >= WKD_CACHE_MAX_DOMAINS) wkdCache.clear();
  wkdCache.set(domain, { until: Date.now() + WKD_CACHE_TTL_MS, byHash });
  return byHash;
}

/** Our side of WKD: the binary public key for <hash> on a hosted domain, or null. `ip`: the client, for the rate limit. */
export async function wkdServe(domain: string, hash: string, ip?: string | null): Promise<Buffer | null> {
  const d = lower(domain).replace(/^openpgpkey\./, "");
  if (!/^[a-z0-9.-]+$/.test(d) || !/^[a-z0-9]{32}$/.test(hash)) return null;
  wkdRateLimit(ip);
  const r = (await wkdKeysFor(d)).get(hash);
  if (!r || (r.expiresAt && r.expiresAt < new Date())) return null;
  const key = await openpgp.readKey({ armoredKey: r.armored });
  return Buffer.from(key.write());
}

// ---------------------------------------------------------------- sending

export type PgpRequest = { sign: boolean; encrypt: boolean };

/** Whether the From address can sign, and which recipients have no key (the composer shows this before sending). */
/** At most this many recipients are looked up in their domains' Web Key Directories per check, this many at a time. */
const READINESS_WKD_MAX = 40, READINESS_CONCURRENCY = 5;

/** Runs `fn` over `items`, `limit` at a time, keeping the order of results. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]!); }
  }));
  return out;
}

/**
 * Whether the From address can sign, and which recipients have no key (the composer shows this before sending).
 * Stored keys are checked for everyone; WKD lookups (network) are capped and run a few at a time, and misses are
 * remembered for a while (wkdLookup), so a long recipient list can't tie the server up.
 */
export async function pgpReadiness(userIds: string[], orgId: string, from: string, recipients: string[]) {
  const signer = await privateKeyFor(userIds, from);
  const all = [...new Set(recipients.map(lower))];
  const known = await mapLimit(all, READINESS_CONCURRENCY, (r) => recipientKey(orgId, r, { userId: userIds[0] }).catch(() => null));
  const unknown = all.filter((_, i) => !known[i]);
  // Addresses that recently had no key in WKD aren't asked again (and don't use up the cap).
  const ask = unknown.filter((r) => !((wkdMisses.get(r) ?? 0) > Date.now())).slice(0, READINESS_WKD_MAX);
  const looked = await mapLimit(ask, READINESS_CONCURRENCY, (r) => recipientKey(orgId, r, { wkd: true, userId: userIds[0] }).catch(() => null));
  const found = new Set(ask.filter((_, i) => looked[i]));
  const missing = unknown.filter((r) => !found.has(r));
  return { canSign: Boolean(signer), missing };
}

/**
 * Signs and/or encrypts a built message as PGP/MIME. `bcc`: recipients (among `recipients`) the others mustn't learn
 * about: they get the session key under an anonymous (wildcard) key id, so the message doesn't reveal their keys.
 */
export async function protectOutgoingPgp(raw: Buffer, req: PgpRequest, ctx: { userIds: string[]; orgId: string; from: string; recipients: string[]; bcc?: string[] }): Promise<Buffer> {
  if (!req.sign && !req.encrypt) return raw;
  const signer = await privateKeyFor(ctx.userIds, ctx.from);
  if (!signer) throw new AppError("invalid_input", `You have no OpenPGP key for ${ctx.from}. Create or import one in Settings → Encryption.`);
  let { outer, entity } = contentEntity(raw);
  const boundary = () => `----=_pgp_${randomBytes(12).toString("hex")}`;
  if (req.encrypt) {
    const visible: openpgp.PublicKey[] = [], hidden: openpgp.PublicKey[] = [];
    const missing: string[] = [];
    const bcc = new Set((ctx.bcc ?? []).map(lower));
    const all = [...new Set(ctx.recipients.map(lower))];
    // Someone listed in To or Cc as well as Bcc is visible anyway.
    const listed = new Set(ctx.recipients.map(lower).filter((r) => !bcc.has(r)));
    for (const r of all) {
      const k = await recipientKey(ctx.orgId, r, { wkd: true, userId: ctx.userIds[0] });
      if (!k) missing.push(r);
      else (bcc.has(r) && !listed.has(r) ? hidden : visible).push(k);
    }
    if (missing.length) throw new AppError("invalid_input", `Can't encrypt: no OpenPGP key for ${missing.join(", ")}.`);
    const message = await openpgp.createMessage({ text: entity, format: "binary" });
    const encryptionKeys = [...visible, signer.toPublic()];
    let armored: string;
    if (!hidden.length) {
      armored = await openpgp.encrypt({ message, encryptionKeys, ...(req.sign ? { signingKeys: signer } : {}) }) as string;
    } else {
      const sessionKey = await openpgp.generateSessionKey({ encryptionKeys: [...encryptionKeys, ...hidden] });
      const enc = await openpgp.encrypt({ message, encryptionKeys, sessionKey, format: "binary", ...(req.sign ? { signingKeys: signer } : {}) }) as Uint8Array;
      const anon = await openpgp.encryptSessionKey({ ...sessionKey, encryptionKeys: hidden, wildcard: true, format: "binary" }) as Uint8Array;
      // The Bcc recipients' key packets first, then the visible ones and the encrypted data: one OpenPGP message.
      armored = openpgp.armor(openpgp.enums.armor.message, Buffer.concat([Buffer.from(anon), Buffer.from(enc)]));
    }
    const b = boundary();
    entity = [
      `Content-Type: multipart/encrypted; protocol="application/pgp-encrypted";\r\n boundary="${b}"`, "",
      "This is an OpenPGP/MIME encrypted message (RFC 3156).", "",
      `--${b}`, "Content-Type: application/pgp-encrypted", "Content-Description: PGP/MIME version identification", "", "Version: 1", "",
      `--${b}`, `Content-Type: application/octet-stream; name="encrypted.asc"`, "Content-Description: OpenPGP encrypted message", `Content-Disposition: inline; filename="encrypted.asc"`, "",
      crlf(armored), `--${b}--`, "",
    ].join("\r\n");
  } else {
    const message = await openpgp.createMessage({ text: entity, format: "binary" });
    const sig = await openpgp.sign({ message, signingKeys: signer, detached: true }) as string;
    const b = boundary();
    entity = [
      `Content-Type: multipart/signed; micalg=pgp-sha512; protocol="application/pgp-signature";\r\n boundary="${b}"`, "",
      "This is an OpenPGP/MIME signed message (RFC 3156).", "",
      `--${b}`, entity, `--${b}`,
      `Content-Type: application/pgp-signature; name="signature.asc"`, "Content-Description: OpenPGP digital signature", `Content-Disposition: attachment; filename="signature.asc"`, "",
      crlf(sig), `--${b}--`, "",
    ].join("\r\n");
  }
  if (!outer.some((h) => h.name === "mime-version")) outer = [...outer, { name: "mime-version", text: "MIME-Version: 1.0" }];
  return assemble(outer, entity);
}

/** The Autocrypt header (autocrypt.org) for the sender's key, or null when they have none. */
export async function autocryptHeader(userIds: string[], from: string): Promise<string | null> {
  const key = await privateKeyFor(userIds, from).catch(() => null);
  if (!key) return null;
  const data = Buffer.from(key.toPublic().write()).toString("base64");
  return `Autocrypt: addr=${lower(from)}; keydata=\r\n ${data.replace(/.{1,72}/g, "$&\r\n ").trimEnd()}`;
}

// ---------------------------------------------------------------- receiving

export type PgpStatus = {
  encrypted?: { decrypted: boolean; reason?: string };
  /** partial: only part of the message was signed (inline PGP with text around the signed block); only that part is shown. */
  signed?: { valid: boolean; reason?: string; fingerprint: string | null; fromMatches: boolean; known: boolean; partial?: boolean };
};

export function looksLikePgp(raw: Buffer): boolean {
  const { head, body } = splitMessage(raw.subarray(0, 256 * 1024));
  const ct = value(headers(head), "content-type").toLowerCase();
  if (/^multipart\/encrypted/.test(ct) && /pgp-encrypted/.test(ct)) return true;
  if (/^multipart\/signed/.test(ct) && /pgp-signature/.test(ct)) return true;
  return /^text\/plain/.test(ct || "text/plain") && /-----BEGIN PGP (MESSAGE|SIGNED MESSAGE)-----/.test(body);
}

const fromOf = (outer: Header[]) => {
  const f = value(outer, "from");
  return (/<([^<>\s]+@[^<>\s]+)>/.exec(f) ?? /([^\s<>",;:]+@[^\s<>",;:]+)/.exec(f))?.[1]?.toLowerCase() ?? null;
};

/** The parts of a multipart entity, split on its boundary (raw text). */
function parts(entity: string): string[] {
  const { head, body } = splitMessage(Buffer.from(entity, "latin1"));
  const b = param(value(headers(head), "content-type"), "boundary");
  if (!b) return [];
  const out: string[] = [];
  const re = new RegExp(`(?:^|\\r?\\n)--${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(--)?[ \\t]*\\r?\\n?`, "g");
  let last = -1, m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    if (last >= 0) out.push(body.slice(last, m.index));
    if (m[1]) break;
    last = m.index + m[0].length;
  }
  return out;
}

/**
 * The sender's known key (a colleague's own, one collected over Autocrypt / WKD, one an administrator imported, or
 * one the recipient imported themselves); signatures are checked against it.
 */
async function signerFor(orgId: string | null, userId: string | null, from: string | null): Promise<openpgp.PublicKey | null> {
  if (!orgId || !from) return null;
  return recipientKey(orgId, from, { userId }).catch(() => null);
}

/**
 * Opens PGP mail for display: decrypts with the recipient's keys and checks signatures against the
 * sender's known key. Returns the bytes to parse (the original headers with the inner content), a status, and
 * `consumed`: the bodies of the PGP/MIME parts used up here (version, encrypted data, detached signature), the
 * only parts that aren't attachments for the reader.
 */
export async function unwrapIncomingPgp(raw: Buffer, opts: { userIds: string[]; orgIds: string[] }): Promise<{ parseRaw: Buffer; status: PgpStatus; consumed: string[] } | null> {
  if (!looksLikePgp(raw)) return null;
  const status: PgpStatus = {};
  const consumed: string[] = [];
  const { outer, entity } = contentEntity(raw);
  const from = fromOf(outer);
  const orgId = opts.orgIds[0] ?? null;
  const reader = opts.userIds.length === 1 ? opts.userIds[0]! : null;
  let inner = entity;
  const ct = () => value(headers(splitMessage(Buffer.from(inner, "latin1")).head), "content-type").toLowerCase();
  const verifyWith = async (msg: openpgp.Message<string | Uint8Array> | null, signature: openpgp.Signature | null, data?: string) => {
    const sender = await signerFor(orgId, reader, from);
    if (!sender) {
      const fp = signature?.getSigningKeyIDs?.()[0]?.toHex().toUpperCase() ?? null;
      status.signed = { valid: false, known: false, fingerprint: fp, fromMatches: false, reason: "The sender's key isn't known here yet, so the signature can't be checked" };
      return;
    }
    try {
      const v = data !== undefined
        ? await openpgp.verify({ message: await openpgp.createMessage({ text: data, format: "binary" }), signature: signature!, verificationKeys: sender })
        : await openpgp.verify({ message: msg as openpgp.Message<string>, verificationKeys: sender });
      const s = v.signatures[0];
      const ok = s ? await s.verified.then(() => true, () => false) : false;
      status.signed = { valid: ok, known: true, fingerprint: sender.getFingerprint().toUpperCase(), fromMatches: emailsOf(sender).includes(from ?? ""), ...(ok ? {} : { reason: "The signature doesn't match the message (it may have been changed)" }) };
    } catch (e) { status.signed = { valid: false, known: true, fingerprint: null, fromMatches: false, reason: (e as Error).message }; }
  };

  try {
    if (/^multipart\/encrypted/.test(ct())) {
      const p = parts(inner);
      const encPart = p[1] ? splitMessage(Buffer.from(p[1], "latin1")).body : "";
      for (const x of p.slice(0, 2)) consumed.push(splitMessage(Buffer.from(x, "latin1")).body);
      const keys = await allPrivateKeys(opts.userIds);
      if (!keys.length) { status.encrypted = { decrypted: false, reason: "You have no OpenPGP key here to open it" }; return { parseRaw: raw, status, consumed }; }
      try {
        const message = await openpgp.readMessage({ armoredMessage: encPart.trim() });
        const sender = await signerFor(orgId, reader, from);
        const r = await openpgp.decrypt({ message, decryptionKeys: keys, format: "binary", ...(sender ? { verificationKeys: sender } : {}) });
        inner = crlf(Buffer.from(r.data as Uint8Array).toString("latin1"));
        status.encrypted = { decrypted: true };
        if (r.signatures.length) {
          const ok = await r.signatures[0]!.verified.then(() => true, () => false);
          status.signed = sender ? { valid: ok, known: true, fingerprint: sender.getFingerprint().toUpperCase(), fromMatches: emailsOf(sender).includes(from ?? ""), ...(ok ? {} : { reason: "The signature doesn't match the message" }) }
            : { valid: false, known: false, fingerprint: null, fromMatches: false, reason: "The sender's key isn't known here yet, so the signature can't be checked" };
        }
      } catch {
        status.encrypted = { decrypted: false, reason: "The message wasn't encrypted for any of your keys" };
        return { parseRaw: raw, status, consumed };
      }
    }
    if (/^multipart\/signed/.test(ct()) && /pgp-signature/.test(ct())) {
      const p = parts(inner);
      if (p.length >= 2) {
        const signed = p[0]!.replace(/\r?\n$/, "");
        const sigBody = splitMessage(Buffer.from(p[1]!, "latin1")).body;
        consumed.push(sigBody);
        const signature = await openpgp.readSignature({ armoredSignature: sigBody.trim() }).catch(() => null);
        if (signature) await verifyWith(null, signature, crlf(signed));
        inner = crlf(signed);
      }
    } else if (/-----BEGIN PGP MESSAGE-----/.test(inner) && !status.encrypted) {
      // Inline PGP: an armored message in a text body.
      const { body } = splitMessage(Buffer.from(inner, "latin1"));
      const block = /-----BEGIN PGP MESSAGE-----[\s\S]+?-----END PGP MESSAGE-----/.exec(decodeBody(body, value(headers(splitMessage(Buffer.from(inner, "latin1")).head), "content-transfer-encoding")).toString("latin1"))?.[0];
      const keys = await allPrivateKeys(opts.userIds);
      if (block && keys.length) {
        try {
          const r = await openpgp.decrypt({ message: await openpgp.readMessage({ armoredMessage: block }), decryptionKeys: keys });
          inner = `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${crlf(String(r.data))}`;
          status.encrypted = { decrypted: true };
        } catch { status.encrypted = { decrypted: false, reason: "The message wasn't encrypted for any of your keys" }; }
      } else status.encrypted = { decrypted: false, reason: "You have no OpenPGP key here to open it" };
    } else if (/-----BEGIN PGP SIGNED MESSAGE-----/.test(inner)) {
      const { head, body } = splitMessage(Buffer.from(inner, "latin1"));
      const m = /-----BEGIN PGP SIGNED MESSAGE-----[\s\S]+?-----END PGP SIGNATURE-----/.exec(body);
      const block = m?.[0];
      if (m && block) {
        const msg = await openpgp.readCleartextMessage({ cleartextMessage: block }).catch(() => null);
        if (msg) {
          const sender = await signerFor(orgId, reader, from);
          if (!sender) status.signed = { valid: false, known: false, fingerprint: null, fromMatches: false, reason: "The sender's key isn't known here yet, so the signature can't be checked" };
          else {
            const v = await openpgp.verify({ message: msg, verificationKeys: sender });
            const ok = await v.signatures[0]?.verified.then(() => true, () => false) ?? false;
            status.signed = { valid: ok, known: true, fingerprint: sender.getFingerprint().toUpperCase(), fromMatches: emailsOf(sender).includes(from ?? "") };
            if (ok) {
              // A valid badge covers only what was signed: show the signed text alone. Text before or after the
              // block (anyone on the way could have added it) is dropped, and the status says so.
              const outside = `${body.slice(0, m.index)}${body.slice(m.index + block.length)}`;
              if (outside.trim()) { status.signed.partial = true; status.signed.reason = "Only the signed part of this message is shown: it also had text that wasn't signed"; }
              const type = value(headers(head), "content-type") || "text/plain; charset=utf-8";
              inner = `Content-Type: ${type}\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${crlf(msg.getText())}\r\n`;
            }
          }
        }
      }
    }
  } catch (e) {
    console.warn("[pgp] couldn't open a message", e);
  }
  return { parseRaw: assemble(outer, inner), status, consumed };
}

/**
 * Autocrypt: remembers the key an incoming message carries in its Autocrypt header, when the header's
 * address is the From address and the message passed DMARC (so the From is genuine).
 */
export async function collectAutocrypt(raw: Buffer, orgIds: string[], dmarcPass: boolean) {
  if (!dmarcPass || !orgIds.length) return;
  const { head } = splitMessage(raw.subarray(0, 256 * 1024));
  const hs = headers(head);
  const ac = value(hs, "autocrypt");
  if (!ac) return;
  const addr = lower(param(ac, "addr"));
  const data = /keydata=([A-Za-z0-9+/=\s]+)/i.exec(ac)?.[1]?.replace(/\s+/g, "");
  if (!addr || !data || addr !== fromOf(hs)) return;
  const key = await openpgp.readKey({ binaryKey: new Uint8Array(Buffer.from(data, "base64")) }).catch(() => null);
  if (!key || !emailsOf(key).includes(addr)) return;
  for (const orgId of orgIds) await rememberKey(orgId, addr, key, "autocrypt").catch(() => undefined);
}
