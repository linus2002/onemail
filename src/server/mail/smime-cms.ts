/**
 * Cryptographic Message Syntax for S/MIME (RFC 5652, RFC 8551) and PKCS #12 import (RFC 7292),
 * on asn1js (DER) and Node's crypto. Pure functions: no database, no MIME.
 *
 *  - sign: detached SignedData, SHA-256, signed attributes (content type, signing time, digest), the
 *    signer's certificate and chain included. RSA (PKCS #1 v1.5) or ECDSA keys.
 *  - verify: detached or encapsulated SignedData; SHA-1/224/256/384/512, RSA (PKCS #1 v1.5, PSS)
 *    and ECDSA signatures; returns the signer's certificate and the certificates the message carried.
 *  - encrypt: EnvelopedData, AES-256-CBC content, RSA key transport (PKCS #1 v1.5, which every
 *    mail program reads) for each recipient.
 *  - decrypt: EnvelopedData with RSA PKCS #1 v1.5 or OAEP key transport; AES-CBC or 3DES content.
 *  - PKCS #12: certificates and the private key from a .p12 / .pfx file with its password: PBES2
 *    (PBKDF2 + AES / 3DES, what current Windows, macOS and OpenSSL write) and the older
 *    pbeWithSHAAnd3-KeyTripleDES-CBC. RC2 / RC4 encrypted files are refused with an explanation.
 */
import * as asn1 from "asn1js";
import { createCipheriv, createDecipheriv, createECDH, createHash, createHmac, createPrivateKey, createPublicKey, pbkdf2Sync, privateDecrypt, publicEncrypt, randomBytes, sign, verify, constants, X509Certificate, type KeyObject } from "node:crypto";

export const OID = {
  data: "1.2.840.113549.1.7.1", signedData: "1.2.840.113549.1.7.2", envelopedData: "1.2.840.113549.1.7.3", encryptedData: "1.2.840.113549.1.7.6",
  contentType: "1.2.840.113549.1.9.3", messageDigest: "1.2.840.113549.1.9.4", signingTime: "1.2.840.113549.1.9.5", smimeCapabilities: "1.2.840.113549.1.9.15",
  rsaEncryption: "1.2.840.113549.1.1.1", rsaOaep: "1.2.840.113549.1.1.7", rsaPss: "1.2.840.113549.1.1.10", mgf1: "1.2.840.113549.1.1.8",
  ecPublicKey: "1.2.840.10045.2.1",
  aes128cbc: "2.16.840.1.101.3.4.1.2", aes192cbc: "2.16.840.1.101.3.4.1.22", aes256cbc: "2.16.840.1.101.3.4.1.42", desEde3Cbc: "1.2.840.113549.3.7",
  pbes2: "1.2.840.113549.1.5.13", pbkdf2: "1.2.840.113549.1.5.12",
  pkcs12TripleDes: "1.2.840.113549.1.12.1.3", keyBag: "1.2.840.113549.1.12.10.1.1", shroudedKeyBag: "1.2.840.113549.1.12.10.1.2", certBag: "1.2.840.113549.1.12.10.1.3",
  x509Certificate: "1.2.840.113549.1.9.22.1",
} as const;

const HASH_BY_OID: Record<string, string> = {
  "1.3.14.3.2.26": "sha1", "2.16.840.1.101.3.4.2.4": "sha224", "2.16.840.1.101.3.4.2.1": "sha256", "2.16.840.1.101.3.4.2.2": "sha384", "2.16.840.1.101.3.4.2.3": "sha512",
  // Signature algorithms that name their hash.
  "1.2.840.113549.1.1.5": "sha1", "1.2.840.113549.1.1.14": "sha224", "1.2.840.113549.1.1.11": "sha256", "1.2.840.113549.1.1.12": "sha384", "1.2.840.113549.1.1.13": "sha512",
  "1.2.840.10045.4.1": "sha1", "1.2.840.10045.4.3.1": "sha224", "1.2.840.10045.4.3.2": "sha256", "1.2.840.10045.4.3.3": "sha384", "1.2.840.10045.4.3.4": "sha512",
  "1.2.840.113549.2.7": "sha1", "1.2.840.113549.2.9": "sha256", "1.2.840.113549.2.10": "sha384", "1.2.840.113549.2.11": "sha512",
};
const SHA256 = "2.16.840.1.101.3.4.2.1";

export class CmsError extends Error {}

// ---------------------------------------------------------------- DER helpers

type Node = asn1.AsnType;
const toBuf = (ab: ArrayBuffer) => Buffer.from(ab);
const ab = (b: Buffer | Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
export const der = (n: Node) => toBuf((n as asn1.BaseBlock).toBER(false));

export function parseDer(buf: Buffer | Uint8Array): Node {
  const r = asn1.fromBER(ab(buf));
  if (r.offset === -1) throw new CmsError("Malformed ASN.1 data");
  return r.result;
}
const kids = (n: Node | undefined): Node[] => {
  const v = (n as { valueBlock?: { value?: unknown } } | undefined)?.valueBlock?.value;
  return Array.isArray(v) ? (v as Node[]) : [];
};
const tagOf = (n: Node | undefined) => (n as asn1.BaseBlock | undefined)?.idBlock;
const isCtx = (n: Node | undefined, num: number) => tagOf(n)?.tagClass === 3 && tagOf(n)?.tagNumber === num;
const oidOf = (n: Node | undefined) => (n instanceof asn1.ObjectIdentifier ? n.valueBlock.toString() : "");
/** The original encoding of a parsed node (exact bytes, for signatures and certificates). */
const encodingOf = (n: Node) => Buffer.from((n as asn1.BaseBlock).valueBeforeDecodeView);
/** Content octets of a primitive, or of a constructed OCTET STRING (BER) concatenated. */
function octets(n: Node | undefined): Buffer {
  if (!n) return Buffer.alloc(0);
  const b = n as asn1.BaseBlock & { valueBlock: { valueHexView?: Uint8Array; value?: Node[]; isConstructed?: boolean } };
  if (b.idBlock.isConstructed) return Buffer.concat(kids(n).map(octets));
  return Buffer.from(b.valueBlock.valueHexView ?? new Uint8Array());
}
// Encoding works on bytes, so existing DER (certificates, names) is embedded exactly as it was signed.
const tlv = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
const raw = (buf: Buffer) => buf;
const seq = (...value: Buffer[]) => tlv(0x30, Buffer.concat(value));
const set = (...value: Buffer[]) => tlv(0x31, Buffer.concat(value));
const oid = (v: string) => toBuf(new asn1.ObjectIdentifier({ value: v }).toBER(false));
const octet = (b: Buffer) => tlv(0x04, b);
const int = (n: number) => toBuf(new asn1.Integer({ value: n }).toBER(false));
const nul = () => Buffer.from([0x05, 0x00]);
const algId = (o: string, params?: Buffer) => seq(oid(o), ...(params ? [params] : []));
/** [num] EXPLICIT (or IMPLICIT SET OF, which encodes the same way): constructed context tag around the values. */
const explicit = (num: number, ...value: Buffer[]) => tlv(0xa0 + num, Buffer.concat(value));
const implicitOctets = (num: number, b: Buffer) => tlv(0x80 + num, b);

/** DER SET OF: elements sorted by their encodings (X.690 §11.6). */
function derSetOf(elements: Buffer[]): Buffer {
  const body = Buffer.concat([...elements].sort(Buffer.compare));
  return Buffer.concat([Buffer.from([0x31]), derLength(body.length), body]);
}
function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

// ---------------------------------------------------------------- certificates

/** Issuer (as DER) and serial number (as DER INTEGER) of a certificate, for IssuerAndSerialNumber. */
function issuerAndSerial(certDer: Buffer): { issuer: Buffer; serial: Buffer } {
  const tbs = kids(kids(parseDer(certDer))[0]);
  const i = isCtx(tbs[0], 0) ? 1 : 0; // [0] version is optional
  return { serial: encodingOf(tbs[i]!), issuer: encodingOf(tbs[i + 2]!) };
}
/** Subject key identifier extension (2.5.29.14), if any. */
function subjectKeyId(cert: X509Certificate): Buffer | null {
  const tbs = kids(kids(parseDer(cert.raw))[0]);
  const exts = tbs.find((n) => isCtx(n, 3));
  for (const ext of kids(kids(exts)[0])) {
    const [id, ...rest] = kids(ext);
    if (oidOf(id) === "2.5.29.14") return octets(parseDer(octets(rest[rest.length - 1])));
  }
  return null;
}
/** Whether a SignerIdentifier / RecipientIdentifier names this certificate. */
function identifies(id: Node, cert: X509Certificate): boolean {
  if (isCtx(id, 0)) { const ski = subjectKeyId(cert); return Boolean(ski && ski.equals(octets(id))); }
  const [issuer, serial] = kids(id);
  if (!issuer || !serial) return false;
  const mine = issuerAndSerial(cert.raw);
  return encodingOf(issuer).equals(mine.issuer) && encodingOf(serial).equals(mine.serial);
}
const isRsa = (k: KeyObject) => k.asymmetricKeyType === "rsa" || k.asymmetricKeyType === "rsa-pss";

// ---------------------------------------------------------------- signing

export type Signer = { cert: X509Certificate; key: KeyObject; chain: X509Certificate[] };

/** A detached signature (SignedData DER) over `content`. */
export function signDetached(content: Buffer, s: Signer, now = new Date()): Buffer {
  const digest = createHash("sha256").update(content).digest();
  const attr = (type: string, value: Buffer) => seq(oid(type), set(value));
  const time = toBuf((now.getUTCFullYear() < 2050 ? new asn1.UTCTime({ valueDate: now }) : new asn1.GeneralizedTime({ valueDate: now })).toBER(false));
  // Capabilities: AES-256, AES-128, 3DES (what we can read back), so replies come encrypted the same way.
  const caps = seq(algId(OID.aes256cbc), algId(OID.aes128cbc), algId(OID.desEde3Cbc));
  const attrs = [attr(OID.contentType, oid(OID.data)), attr(OID.signingTime, time), attr(OID.messageDigest, octet(digest)), attr(OID.smimeCapabilities, caps)];
  const signedAttrs = derSetOf(attrs);
  const rsa = isRsa(s.key);
  const signature = sign("sha256", signedAttrs, rsa ? { key: s.key, padding: constants.RSA_PKCS1_PADDING } : s.key);
  const { issuer, serial } = issuerAndSerial(s.cert.raw);
  const signerInfo = seq(
    int(1), seq(raw(issuer), raw(serial)), algId(SHA256, nul()),
    raw(Buffer.concat([Buffer.from([0xa0]), signedAttrs.subarray(1)])), // [0] IMPLICIT SET OF Attribute
    rsa ? algId(OID.rsaEncryption, nul()) : algId("1.2.840.10045.4.3.2"),
    octet(signature),
  );
  const signed = seq(
    int(1), set(algId(SHA256, nul())), seq(oid(OID.data)),
    explicit(0, ...[s.cert, ...s.chain].map((c) => raw(c.raw))),
    set(signerInfo),
  );
  return seq(oid(OID.signedData), explicit(0, signed));
}

export type VerifyResult = { valid: boolean; reason?: string; signer: X509Certificate | null; certificates: X509Certificate[]; signingTime: Date | null; content: Buffer | null };

/**
 * Verifies SignedData. Detached (content given) or encapsulated (content inside: returned in `content`).
 * Checks the message digest and the signature; trust in the certificate is the caller's business.
 */
export function verifySignedData(p7: Buffer, detached: Buffer | null): VerifyResult {
  const fail = (reason: string, rest: Partial<VerifyResult> = {}): VerifyResult => ({ valid: false, reason, signer: null, certificates: [], signingTime: null, content: null, ...rest });
  let root: Node;
  try { root = parseDer(p7); } catch { return fail("The signature isn't valid CMS data"); }
  const [type, wrapped] = kids(root);
  if (oidOf(type) !== OID.signedData || !isCtx(wrapped, 0)) return fail("This isn't a signature (SignedData)");
  const sd = kids(kids(wrapped)[0]);
  let i = 2; // version, digestAlgorithms, encapContentInfo
  const encap = kids(sd[i]);
  const eContent = isCtx(encap[1], 0) ? octets(kids(encap[1])[0]) : null;
  i++;
  const certificates: X509Certificate[] = [];
  if (isCtx(sd[i], 0)) {
    for (const c of kids(sd[i])) { try { if (tagOf(c)?.tagClass === 1) certificates.push(new X509Certificate(encodingOf(c))); } catch { /* not an X.509 certificate */ } }
    i++;
  }
  if (isCtx(sd[i], 1)) i++; // crls
  const signerInfos = kids(sd[i]);
  if (!signerInfos.length) return fail("The message has no signer", { certificates });
  const content = detached ?? eContent;
  if (!content) return fail("The signed content is missing", { certificates });
  // The first signer whose certificate is in the message (mail has one signer in practice).
  for (const si of signerInfos) {
    const f = kids(si);
    const sid = f[1]!, digestAlg = HASH_BY_OID[oidOf(kids(f[2])[0])];
    let j = 3;
    const signedAttrs = isCtx(f[j], 0) ? f[j++] : null;
    const sigAlg = kids(f[j++]);
    const signature = octets(f[j]);
    const cert = certificates.find((c) => identifies(sid, c));
    if (!cert) continue;
    if (!digestAlg) return fail("The signature uses a hash algorithm Relaymail doesn't support", { certificates, signer: cert });
    let signingTime: Date | null = null;
    let data = content;
    if (signedAttrs) {
      let digestOk = false;
      for (const a of kids(signedAttrs)) {
        const [t, values] = kids(a);
        const v = kids(values)[0];
        if (oidOf(t) === OID.messageDigest) digestOk = octets(v).equals(createHash(digestAlg).update(content).digest());
        if (oidOf(t) === OID.signingTime && v) signingTime = (v as unknown as asn1.UTCTime).toDate?.() ?? null;
      }
      if (!digestOk) return fail("The message was changed after it was signed", { certificates, signer: cert, signingTime });
      const enc = encodingOf(signedAttrs);
      data = Buffer.concat([Buffer.from([0x31]), enc.subarray(1)]); // signed as a SET, carried as [0]
    }
    const alg = oidOf(sigAlg[0]);
    const hash = HASH_BY_OID[alg] ?? digestAlg;
    const key = cert.publicKey;
    let ok = false;
    try {
      if (alg === OID.rsaPss) {
        const params = kids(sigAlg[1]);
        const pssHash = HASH_BY_OID[oidOf(kids(kids(params.find((p) => isCtx(p, 0)))[0])[0])] ?? "sha1";
        const saltField = params.find((p) => isCtx(p, 2));
        const saltLength = saltField ? Number((kids(saltField)[0] as asn1.Integer).valueBlock.valueDec) : 20;
        ok = verify(pssHash, data, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength }, signature);
      } else if (isRsa(key)) ok = verify(hash, data, { key, padding: constants.RSA_PKCS1_PADDING }, signature);
      else ok = verify(hash, data, key, signature);
    } catch { ok = false; }
    if (!ok) return fail("The signature doesn't match the message", { certificates, signer: cert, signingTime });
    return { valid: true, signer: cert, certificates, signingTime, content };
  }
  return fail("The signer's certificate isn't in the message", { certificates });
}

// ---------------------------------------------------------------- ECDH key agreement (RFC 5753)

/** dhSinglePass-stdDH-*kdf-scheme OIDs and their hashes (ANSI X9.63 KDF). */
const ECDH_KDF: Record<string, string> = {
  "1.3.133.16.840.63.0.2": "sha1", "1.3.132.1.11.0": "sha224", "1.3.132.1.11.1": "sha256", "1.3.132.1.11.2": "sha384", "1.3.132.1.11.3": "sha512",
};
const ECDH_SHA256 = "1.3.132.1.11.1";
const WRAP: Record<string, { cipher: string; bytes: number }> = {
  "2.16.840.1.101.3.4.1.5": { cipher: "id-aes128-wrap", bytes: 16 }, "2.16.840.1.101.3.4.1.25": { cipher: "id-aes192-wrap", bytes: 24 }, "2.16.840.1.101.3.4.1.45": { cipher: "id-aes256-wrap", bytes: 32 },
};
const AES256_WRAP = "2.16.840.1.101.3.4.1.45";
const WRAP_IV = Buffer.from("A6A6A6A6A6A6A6A6", "hex");
const CURVES: Record<string, string> = { "P-256": "prime256v1", "P-384": "secp384r1", "P-521": "secp521r1" };

/** The uncompressed point and curve name of an EC key (public, or the public half of a private one). */
function ecPoint(key: KeyObject): { point: Buffer; curve: string } {
  const jwk = key.export({ format: "jwk" }) as { crv?: string; x?: string; y?: string };
  const curve = CURVES[jwk.crv ?? ""];
  if (!curve || !jwk.x || !jwk.y) throw new CmsError("Unsupported elliptic curve");
  return { point: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]), curve };
}

/** ANSI X9.63 KDF with the ECC-CMS-SharedInfo of RFC 5753 §7.2. */
function x963Kdf(hash: string, z: Buffer, wrapOid: string, keyBytes: number, ukm: Buffer | null): Buffer {
  const sharedInfo = seq(algId(wrapOid), ...(ukm ? [explicit(0, octet(ukm))] : []), explicit(2, octet(Buffer.from([0, 0, (keyBytes * 8) >> 8, (keyBytes * 8) & 0xff]))));
  const out: Buffer[] = [];
  for (let counter = 1; Buffer.concat(out).length < keyBytes; counter++) {
    const c = Buffer.alloc(4); c.writeUInt32BE(counter);
    out.push(createHash(hash).update(z).update(c).update(sharedInfo).digest());
  }
  return Buffer.concat(out).subarray(0, keyBytes);
}

/** A KeyAgreeRecipientInfo ([1] IMPLICIT) for an EC certificate: ephemeral-static ECDH, SHA-256 KDF, AES-256 key wrap. */
function kariFor(cert: X509Certificate, cek: Buffer): Buffer {
  const { point: recipientPoint, curve } = ecPoint(cert.publicKey);
  const eph = createECDH(curve);
  eph.generateKeys();
  const kek = x963Kdf("sha256", eph.computeSecret(recipientPoint), AES256_WRAP, 32, null);
  const w = createCipheriv("id-aes256-wrap", kek, WRAP_IV);
  const wrapped = Buffer.concat([w.update(cek), w.final()]);
  const { issuer, serial } = issuerAndSerial(cert.raw);
  const originatorKey = tlv(0xa1, Buffer.concat([algId(OID.ecPublicKey), tlv(0x03, Buffer.concat([Buffer.from([0]), eph.getPublicKey()]))])); // [1] OriginatorPublicKey
  return tlv(0xa1, Buffer.concat([
    int(3), explicit(0, originatorKey), algId(ECDH_SHA256, algId(AES256_WRAP)),
    seq(seq(seq(raw(issuer), raw(serial)), octet(wrapped))),
  ]));
}

/** The content key from a KeyAgreeRecipientInfo, when it has an entry for this EC certificate. */
function kariDecrypt(kari: Node, mine: { cert: X509Certificate; key: KeyObject }[]): Buffer | null {
  const f = kids(kari);
  let i = 1;
  const originator = kids(f[i++])[0]; // [0] EXPLICIT OriginatorIdentifierOrKey
  const ukm = isCtx(f[i], 1) ? octets(kids(f[i++])[0]) : null;
  const kea = kids(f[i++]);
  const reks = kids(f[i]);
  const hash = ECDH_KDF[oidOf(kea[0])];
  const wrapOid = oidOf(kids(kea[1])[0]);
  const wrap = WRAP[wrapOid];
  if (!hash || !wrap || !isCtx(originator, 1)) throw new CmsError("The message uses a key agreement Relaymail doesn't support");
  // An uncompressed point (04 | x | y) has an odd length; drop a leading unused-bits byte if the parser kept it.
  let ephPoint = octets(kids(originator)[1]);
  if (ephPoint.length % 2 === 0 && ephPoint[0] === 0) ephPoint = ephPoint.subarray(1);
  for (const rek of reks) {
    const [rid, encKey] = kids(rek);
    const k = mine.find((m) => m.key.asymmetricKeyType === "ec" && identifies(rid!, m.cert));
    if (!k) continue;
    const { curve } = ecPoint(k.cert.publicKey);
    const ecdh = createECDH(curve);
    ecdh.setPrivateKey(Buffer.from((k.key.export({ format: "jwk" }) as { d: string }).d, "base64url"));
    const kek = x963Kdf(hash, ecdh.computeSecret(Buffer.from(ephPoint)), wrapOid, wrap.bytes, ukm);
    try {
      const d = createDecipheriv(wrap.cipher, kek, WRAP_IV);
      return Buffer.concat([d.update(octets(encKey)), d.final()]);
    } catch { throw new CmsError("The message key couldn't be decrypted with your certificate"); }
  }
  return null;
}

// ---------------------------------------------------------------- encryption

/** EnvelopedData for these recipients' certificates (RSA). AES-256-CBC, PKCS #1 v1.5 key transport. */
export function encryptEnveloped(content: Buffer, recipients: X509Certificate[]): Buffer {
  const cek = randomBytes(32), iv = randomBytes(16);
  const c = createCipheriv("aes-256-cbc", cek, iv);
  const encrypted = Buffer.concat([c.update(content), c.final()]);
  const infos = recipients.map((cert) => {
    if (cert.publicKey.asymmetricKeyType === "ec") return kariFor(cert, cek);
    if (!isRsa(cert.publicKey)) throw new CmsError(`${cert.subject.replace(/\n/g, ", ")} has a certificate type (${cert.publicKey.asymmetricKeyType}) Relaymail can't encrypt to`);
    const { issuer, serial } = issuerAndSerial(cert.raw);
    const key = publicEncrypt({ key: cert.publicKey, padding: constants.RSA_PKCS1_PADDING }, cek);
    return seq(int(0), seq(raw(issuer), raw(serial)), algId(OID.rsaEncryption, nul()), octet(key));
  });
  const anyKari = recipients.some((c) => c.publicKey.asymmetricKeyType === "ec");
  const enveloped = seq(int(anyKari ? 2 : 0), set(...infos), seq(oid(OID.data), algId(OID.aes256cbc, octet(iv)), implicitOctets(0, encrypted)));
  return seq(oid(OID.envelopedData), explicit(0, enveloped));
}

const CONTENT_CIPHER: Record<string, string> = { [OID.aes128cbc]: "aes-128-cbc", [OID.aes192cbc]: "aes-192-cbc", [OID.aes256cbc]: "aes-256-cbc", [OID.desEde3Cbc]: "des-ede3-cbc" };

/** Recipients an EnvelopedData is for: whether each of these certificates is among them. */
export function envelopedFor(p7: Buffer, certs: X509Certificate[]): X509Certificate[] {
  try {
    const [type, wrapped] = kids(parseDer(p7));
    if (oidOf(type) !== OID.envelopedData) return [];
    const ed = kids(kids(wrapped)[0]);
    const infos = kids(isCtx(ed[1], 0) ? ed[2] : ed[1]);
    const rids = infos.flatMap((ri) => isCtx(ri, 1) ? kids(kids(ri).at(-1)).map((rek) => kids(rek)[0]!) : tagOf(ri)?.tagClass === 1 ? [kids(ri)[1]!] : []);
    return certs.filter((c) => rids.some((rid) => identifies(rid, c)));
  } catch { return []; }
}

function decryptContent(eci: Node[], cek: Buffer): Buffer {
  const [, contentAlg, encrypted] = eci;
  const calg = kids(contentAlg);
  const cipher = CONTENT_CIPHER[oidOf(calg[0])];
  if (!cipher) throw new CmsError("The message uses an encryption algorithm Relaymail doesn't support");
  try {
    const d = createDecipheriv(cipher, cek, octets(calg[1]));
    return Buffer.concat([d.update(octets(encrypted)), d.final()]);
  } catch { throw new CmsError("The message couldn't be decrypted"); }
}

/** Decrypts EnvelopedData with the first key whose certificate it was encrypted for. */
export function decryptEnveloped(p7: Buffer, keys: { cert: X509Certificate; key: KeyObject }[]): Buffer {
  const [type, wrapped] = kids(parseDer(p7));
  if (oidOf(type) !== OID.envelopedData) throw new CmsError("This isn't an encrypted message (EnvelopedData)");
  const ed = kids(kids(wrapped)[0]);
  const hasOriginator = isCtx(ed[1], 0);
  const infos = kids(hasOriginator ? ed[2] : ed[1]);
  const eci = kids(hasOriginator ? ed[3] : ed[2]);
  for (const ri of infos) {
    let cek: Buffer;
    if (isCtx(ri, 1)) {
      const k = kariDecrypt(ri, keys);
      if (!k) continue;
      cek = k;
      return decryptContent(eci, cek);
    }
    if (tagOf(ri)?.tagClass !== 1) continue; // otherwise only KeyTransRecipientInfo (a SEQUENCE)
    const [, rid, keyAlg, encKey] = kids(ri);
    const mine = keys.find((k) => identifies(rid!, k.cert));
    if (!mine) continue;
    const alg = kids(keyAlg);
    try {
      if (oidOf(alg[0]) === OID.rsaOaep) {
        const params = kids(alg[1]);
        const hashParam = params.find((p) => isCtx(p, 0));
        const oaepHash = hashParam ? HASH_BY_OID[oidOf(kids(kids(hashParam)[0])[0])] ?? "sha1" : "sha1";
        cek = privateDecrypt({ key: mine.key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash }, octets(encKey));
      } else cek = privateDecrypt({ key: mine.key, padding: constants.RSA_PKCS1_PADDING }, octets(encKey));
    } catch { throw new CmsError("The message key couldn't be decrypted with your certificate"); }
    return decryptContent(eci, cek);
  }
  throw new CmsError("The message wasn't encrypted for any of your certificates");
}

// ---------------------------------------------------------------- PKCS #12

/** RFC 7292 appendix B.2 key derivation (for the older PBE algorithms and the MAC). */
function pkcs12Kdf(hash: string, password: Buffer, salt: Buffer, id: number, iterations: number, size: number): Buffer {
  const u = createHash(hash).digest().length, v = hash === "sha384" || hash === "sha512" ? 128 : 64;
  const fill = (b: Buffer) => { if (!b.length) return Buffer.alloc(0); const n = v * Math.ceil(b.length / v); const out = Buffer.alloc(n); for (let i = 0; i < n; i++) out[i] = b[i % b.length]!; return out; };
  const D = Buffer.alloc(v, id);
  let I = Buffer.concat([fill(salt), fill(password)]);
  const out: Buffer[] = [];
  for (let n = 0; n * u < size; n++) {
    let A = createHash(hash).update(D).update(I).digest();
    for (let k = 1; k < iterations; k++) A = createHash(hash).update(A).digest();
    out.push(A);
    const B = fill(A);
    I = Buffer.from(I);
    for (let j = 0; j < I.length; j += v) {
      let carry = 1;
      for (let k = v - 1; k >= 0; k--) { const s = I[j + k]! + B[k]! + carry; I[j + k] = s & 0xff; carry = s >> 8; }
    }
  }
  return Buffer.concat(out).subarray(0, size);
}
/** The password as PKCS #12 expects it for the older algorithms: UTF-16BE with a terminating zero. */
const bmpPassword = (p: string) => { const b = Buffer.alloc((p.length + 1) * 2); for (let i = 0; i < p.length; i++) b.writeUInt16BE(p.charCodeAt(i), i * 2); return b; };

/** Decrypts PBE-encrypted data (an EncryptedContentInfo's algorithm and bytes). */
function pbeDecrypt(alg: Node, data: Buffer, password: string): Buffer {
  const [id, params] = kids(alg);
  const o = oidOf(id);
  if (o === OID.pbes2) {
    const [kdf, scheme] = kids(params);
    const [kdfId, kdfParams] = kids(kdf);
    if (oidOf(kdfId) !== OID.pbkdf2) throw new CmsError("The file uses a key derivation Relaymail doesn't support");
    const p = kids(kdfParams);
    const salt = octets(p[0]), iterations = Number((p[1] as asn1.Integer).valueBlock.valueDec);
    const prfNode = p.find((x) => tagOf(x)?.tagNumber === 16 && tagOf(x)?.tagClass === 1);
    const prf = prfNode ? HASH_BY_OID[oidOf(kids(prfNode)[0])] ?? "sha1" : "sha1";
    const [encId, iv] = kids(scheme);
    const cipher = CONTENT_CIPHER[oidOf(encId)];
    if (!cipher) throw new CmsError("The file uses an encryption algorithm Relaymail doesn't support");
    const keyLen = cipher.startsWith("aes-128") ? 16 : cipher.startsWith("aes-192") || cipher.startsWith("des") ? 24 : 32;
    const key = pbkdf2Sync(Buffer.from(password, "utf8"), salt, iterations, keyLen, prf);
    const d = createDecipheriv(cipher, key, octets(iv));
    return Buffer.concat([d.update(data), d.final()]);
  }
  if (o === OID.pkcs12TripleDes) {
    const [salt, iter] = kids(params);
    const iterations = Number((iter as asn1.Integer).valueBlock.valueDec);
    const pw = bmpPassword(password);
    const key = pkcs12Kdf("sha1", pw, octets(salt), 1, iterations, 24), iv = pkcs12Kdf("sha1", pw, octets(salt), 2, iterations, 8);
    const d = createDecipheriv("des-ede3-cbc", key, iv);
    return Buffer.concat([d.update(data), d.final()]);
  }
  throw new CmsError("This file is protected with an old encryption method (RC2 or RC4). Export it again choosing AES (or TripleDES) encryption.");
}

export type Pkcs12 = { key: KeyObject; cert: X509Certificate; chain: X509Certificate[] };

/** Reads a .p12 / .pfx file: the private key, its certificate, and the other certificates (the chain). */
export function readPkcs12(file: Buffer, password: string): Pkcs12 {
  let pfx: Node[];
  try { pfx = kids(parseDer(file)); } catch { throw new CmsError("This isn't a .p12 / .pfx file"); }
  const [, authSafe, macData] = pfx;
  const [ctype, ctx] = kids(authSafe);
  if (oidOf(ctype) !== OID.data) throw new CmsError("This .p12 file uses public-key integrity, which Relaymail doesn't support");
  const safeBytes = octets(kids(ctx)[0]);
  // Integrity (password) check, when the file has the classic HMAC.
  if (macData) {
    const [digestInfo, macSalt, iter] = kids(macData);
    const [macAlg, digest] = kids(digestInfo);
    const hash = HASH_BY_OID[oidOf(kids(macAlg)[0])];
    if (hash) {
      const iterations = iter ? Number((iter as asn1.Integer).valueBlock.valueDec) : 1;
      const len = createHash(hash).digest().length;
      const tries = [bmpPassword(password), ...(password ? [] : [Buffer.alloc(0)])];
      const ok = tries.some((pw) => createHmac(hash, pkcs12Kdf(hash, pw, octets(macSalt), 3, iterations, len)).update(safeBytes).digest().equals(octets(digest)));
      if (!ok) throw new CmsError("Wrong password for this file");
    }
  }
  const certs: X509Certificate[] = [];
  const keys: KeyObject[] = [];
  const readBags = (contents: Buffer) => {
    for (const bag of kids(parseDer(contents))) {
      const [id, value] = kids(bag);
      const v = kids(value)[0]!;
      const o = oidOf(id);
      if (o === OID.certBag) {
        const [certType, certValue] = kids(v);
        if (oidOf(certType) === OID.x509Certificate) certs.push(new X509Certificate(octets(kids(certValue)[0])));
      } else if (o === OID.keyBag) keys.push(createPrivateKey({ key: encodingOf(v), format: "der", type: "pkcs8" }));
      else if (o === OID.shroudedKeyBag) {
        const [alg, enc] = kids(v);
        keys.push(createPrivateKey({ key: pbeDecrypt(alg!, octets(enc), password), format: "der", type: "pkcs8" }));
      }
    }
  };
  try {
    for (const ci of kids(parseDer(safeBytes))) {
      const [t, content] = kids(ci);
      if (oidOf(t) === OID.data) readBags(octets(kids(content)[0]));
      else if (oidOf(t) === OID.encryptedData) {
        const [, eci] = kids(kids(content)[0]);
        const [, alg, data] = kids(eci);
        readBags(pbeDecrypt(alg!, octets(data), password));
      }
    }
  } catch (e) {
    if (e instanceof CmsError) throw e;
    throw new CmsError("Couldn't read this file: the password may be wrong");
  }
  if (!keys.length) throw new CmsError("The file has no private key. Export the certificate together with its private key.");
  // The certificate that goes with the key.
  const pub = createPublicKey(keys[0]!).export({ format: "der", type: "spki" });
  const cert = certs.find((c) => Buffer.from(c.publicKey.export({ format: "der", type: "spki" })).equals(Buffer.from(pub)));
  if (!cert) throw new CmsError("The file has no certificate for its private key");
  return { key: keys[0]!, cert, chain: certs.filter((c) => c !== cert) };
}

// ---------------------------------------------------------------- revocation (CRL, RFC 5280 §5)

/** The http(s) addresses in a certificate's CRL distribution points extension (2.5.29.31). */
export function crlUrls(cert: X509Certificate): string[] {
  const tbs = kids(kids(parseDer(cert.raw))[0]);
  const exts = tbs.find((n) => isCtx(n, 3));
  for (const ext of kids(kids(exts)[0])) {
    const [id, ...rest] = kids(ext);
    if (oidOf(id) !== "2.5.29.31") continue;
    const urls: string[] = [];
    const walk = (n: Node) => {
      // GeneralName uniformResourceIdentifier is [6] IA5String (primitive, context class).
      if (isCtx(n, 6) && !tagOf(n)?.isConstructed) urls.push(octets(n).toString("latin1"));
      for (const c of kids(n)) walk(c);
    };
    walk(parseDer(octets(rest[rest.length - 1])));
    return urls.filter((u) => /^https?:\/\//i.test(u));
  }
  return [];
}

export type CrlCheck = { ok: true; revoked: boolean; nextUpdate: Date | null } | { ok: false; reason: string };

/** Checks a CRL: issued (and signed) by `issuer`, and whether it lists `cert`'s serial number. */
export function checkCrl(crlDer: Buffer, cert: X509Certificate, issuer: X509Certificate, now = new Date()): CrlCheck {
  let f: Node[];
  try { f = kids(parseDer(crlDer)); } catch { return { ok: false, reason: "The revocation list isn't valid" }; }
  const [tbs, sigAlg, sigValue] = f;
  if (!tbs || !sigAlg || !sigValue) return { ok: false, reason: "The revocation list isn't valid" };
  const t = kids(tbs);
  let i = t[0] instanceof asn1.Integer ? 1 : 0; // version
  i++; // signature algorithm
  const crlIssuer = t[i++]!;
  const time = (n: Node | undefined) => (n instanceof asn1.UTCTime || n instanceof asn1.GeneralizedTime ? n.toDate() : null);
  time(t[i++]); // thisUpdate
  const nextUpdate = time(t[i]);
  if (nextUpdate) i++;
  const revoked = t[i] && tagOf(t[i])?.tagClass === 1 ? kids(t[i]) : [];
  if (!encodingOf(crlIssuer).equals(issuerAndSerial(cert.raw).issuer)) return { ok: false, reason: "The revocation list is from another authority" };
  const alg = oidOf(kids(sigAlg)[0]);
  const hash = HASH_BY_OID[alg];
  if (!hash) return { ok: false, reason: "The revocation list uses an unsupported signature" };
  let valid = false;
  try {
    const sig = octets(sigValue);
    valid = isRsa(issuer.publicKey) ? verify(hash, encodingOf(tbs), { key: issuer.publicKey, padding: constants.RSA_PKCS1_PADDING }, sig) : verify(hash, encodingOf(tbs), issuer.publicKey, sig);
  } catch { valid = false; }
  if (!valid) return { ok: false, reason: "The revocation list's signature doesn't match its authority" };
  if (nextUpdate && nextUpdate.getTime() + 7 * 86400_000 < now.getTime()) return { ok: false, reason: "The revocation list is out of date" };
  const serial = encodingOf(kids(kids(parseDer(cert.raw))[0])[isCtx(kids(kids(parseDer(cert.raw))[0])[0], 0) ? 1 : 0]!);
  return { ok: true, revoked: revoked.some((r) => encodingOf(kids(r)[0]!).equals(serial)), nextUpdate };
}
