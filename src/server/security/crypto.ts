import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { isPrivateOrigin } from "../env";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number; maxmem: number }) => Promise<Buffer>;

// ---------------------------------------------------------------- passwords (scrypt, OWASP-recommended params)
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password.normalize("NFKC"), salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, keyB64] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(keyB64, "base64");
  const key = await scrypt(password.normalize("NFKC"), Buffer.from(saltB64, "base64"), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// ---------------------------------------------------------------- opaque tokens (sessions, reset links)
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Tokens are stored only as SHA-256 hashes so a DB leak does not leak live sessions. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

// ---------------------------------------------------------------- encryption at rest (AES-256-GCM)
let devKeyWarned = false;
const DEV_KEY = createHash("sha256").update("relaymail-dev-only-key").digest();
function masterKey(): Buffer {
  const raw = process.env.APP_ENCRYPTION_KEY;
  if (!raw) {
    const mode = process.env.NODE_ENV;
    // The built-in key is public (it's in the source): only development and tests may use it.
    if (mode && mode !== "development" && mode !== "test") throw new Error(`APP_ENCRYPTION_KEY missing (NODE_ENV=${mode})`);
    // NODE_ENV=development copied from .env.example onto a real server: a public APP_ORIGIN means real secrets,
    // which must never be encrypted with the public key.
    if (mode !== "test" && !process.env.VITEST && process.env.APP_ORIGIN && !isPrivateOrigin(process.env.APP_ORIGIN)) {
      throw new Error(`APP_ENCRYPTION_KEY missing: APP_ORIGIN=${process.env.APP_ORIGIN} is a public address, so the public development key can't be used. Set APP_ENCRYPTION_KEY (and NODE_ENV=production).`);
    }
    if (!mode && !process.env.VITEST && !devKeyWarned) {
      devKeyWarned = true;
      console.warn("[security] WARNING: APP_ENCRYPTION_KEY is not set and NODE_ENV is unset. Secrets are being encrypted with the PUBLIC development key. "
        + "Set NODE_ENV=production and APP_ENCRYPTION_KEY for any real deployment, or NODE_ENV=development to silence this warning.");
    }
    return DEV_KEY;
  }
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("APP_ENCRYPTION_KEY must be 32 bytes base64");
  return key;
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey(), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `v1.${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${enc.toString("base64url")}`;
}

/**
 * Encrypts bytes (backups): AES-256-GCM with a key derived from APP_ENCRYPTION_KEY for `purpose`.
 * Format: "RMB1" | iv (12) | tag (16) | ciphertext.
 */
export function sealBuffer(purpose: string, data: Buffer): Buffer {
  const key = createHmac("sha256", masterKey()).update(`seal\0${purpose}`).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([Buffer.from("RMB1"), iv, cipher.getAuthTag(), enc]);
}
export function openBuffer(purpose: string, sealed: Buffer): Buffer {
  if (sealed.subarray(0, 4).toString() !== "RMB1") throw new Error("Not a Relaymail sealed file");
  const open = (master: Buffer) => {
    const key = createHmac("sha256", master).update(`seal\0${purpose}`).digest();
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(4, 16));
    decipher.setAuthTag(sealed.subarray(16, 32));
    return Buffer.concat([decipher.update(sealed.subarray(32)), decipher.final()]);
  };
  const master = masterKey();
  try { return open(master); } catch (e) {
    if (master === DEV_KEY) throw e;
    const plain = open(DEV_KEY); // a backup made before APP_ENCRYPTION_KEY was set
    warnDevKeyData();
    return plain;
  }
}

/**
 * Keyed hash for short secrets (two-factor recovery codes): unlike a plain SHA-256, a copy of the
 * database alone is not enough to guess them offline. `purpose` keeps hashes for different uses apart.
 */
export function keyedHash(purpose: string, value: string): string {
  return createHmac("sha256", masterKey()).update(`${purpose}\0${value}`).digest("hex");
}

export function decryptSecret(payload: string): string {
  const [v, iv, tag, data] = payload.split(".");
  if (v !== "v1" || !iv || !tag || !data) throw new Error("Unsupported secret format");
  const open = (key: Buffer) => {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
  };
  const key = masterKey();
  try { return open(key); } catch (e) {
    // Stored before APP_ENCRYPTION_KEY was set (with the development key): still readable, so setting a key on an
    // existing server doesn't lose its secrets. Saved again with the real key the next time it changes.
    if (key === DEV_KEY) throw e;
    const plain = open(DEV_KEY);
    warnDevKeyData();
    return plain;
  }
}

let devDataWarned = false;
function warnDevKeyData() {
  if (devDataWarned) return;
  devDataWarned = true;
  console.warn("[security] Some secrets are still encrypted with the public development key (stored before APP_ENCRYPTION_KEY was set). "
    + "They keep working; re-save them (DKIM keys, external accounts, two-factor) to encrypt them with your key.");
}

// ---------------------------------------------------------------- TOTP (RFC 6238 / RFC 4226)
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  const clean = s.replace(/=+$/, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error("Invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function hotp(secret: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", secret).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0xf;
  const code = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(code % 10 ** digits).padStart(digits, "0");
}

export function totp(secretB32: string, at = Date.now(), step = 30): string {
  return hotp(base32Decode(secretB32), Math.floor(at / 1000 / step));
}

/** Accepts the current code and ±1 time step for clock drift. */
export function verifyTotp(secretB32: string, code: string, at = Date.now()): boolean {
  return matchTotpStep(secretB32, code, at) !== null;
}

/** The time step a code belongs to (current ±1), or null: callers that remember it can refuse a code used before. */
export function matchTotpStep(secretB32: string, code: string, at = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const key = base32Decode(secretB32);
  const counter = Math.floor(at / 1000 / 30);
  for (const delta of [-1, 0, 1]) {
    const candidate = Buffer.from(hotp(key, counter + delta));
    if (timingSafeEqual(candidate, Buffer.from(code))) return counter + delta;
  }
  return null;
}

export function totpUri(secretB32: string, account: string, issuer = "Relaymail"): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secretB32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}
