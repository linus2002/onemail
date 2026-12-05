/**
 * Blob storage engine. Content-addressed (sha256) so identical attachments and
 * raw messages delivered to many recipients are stored exactly once.
 *
 * Because one blob can back many rows (the same attachment in many mailboxes,
 * a Sent copy and its recipients' copies), a blob is only removed once no row
 * references it any more: see platform/blob-gc.ts. put() refreshes the file's
 * modification time when the content already exists, so a blob that is about
 * to be referenced again is never collected in between (the collector skips
 * recently touched files).
 */
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { randomToken, sha256Hex } from "../security/crypto";

export interface BlobStore {
  put(data: Buffer): Promise<{ key: string; size: number }>;
  get(key: string): Promise<Buffer>;
  stream(key: string): Promise<Readable>;
  exists(key: string): Promise<boolean>;
  /** Removes the blob (no error when it is already gone). Callers must make sure nothing references it. */
  delete(key: string): Promise<void>;
  /** When the blob was last written or re-put; null when missing. */
  modifiedAt?(key: string): Promise<Date | null>;
  /** Every stored blob (for the garbage collector). */
  list?(): AsyncIterable<{ key: string; modifiedAt: Date }>;
}

const KEY_RE = /^[a-f0-9]{64}$/;
const HEX2 = /^[a-f0-9]{2}$/;

export class LocalBlobStore implements BlobStore {
  constructor(private readonly root: string) {}

  private pathFor(key: string): string {
    if (!KEY_RE.test(key)) throw new Error("Invalid blob key"); // prevents path traversal
    return path.join(this.root, key.slice(0, 2), key.slice(2, 4), key);
  }

  async put(data: Buffer) {
    const key = sha256Hex(data);
    const target = this.pathFor(key);
    // Already stored: refresh its time so the garbage collector leaves it alone while the new reference is written.
    const now = new Date();
    const touched = await utimes(target, now, now).then(() => true, () => false);
    if (!touched) {
      await mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${randomToken(6)}.tmp`;
      await writeFile(tmp, data);
      try {
        await rename(tmp, target); // atomic publish
      } catch (err) {
        // A concurrent writer published the same content first (Windows refuses to rename over it).
        // Content-addressed blobs are identical by definition, so that is success.
        await unlink(tmp).catch(() => undefined);
        if (!(await this.exists(key))) throw err;
      }
    }
    return { key, size: data.length };
  }

  async get(key: string) {
    return readFile(this.pathFor(key));
  }

  async stream(key: string) {
    const p = this.pathFor(key);
    await access(p);
    return createReadStream(p);
  }

  async exists(key: string) {
    try {
      await access(this.pathFor(key));
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string) {
    await unlink(this.pathFor(key)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
  }

  async modifiedAt(key: string) {
    try {
      return (await stat(this.pathFor(key))).mtime;
    } catch {
      return null;
    }
  }

  async *list(): AsyncIterable<{ key: string; modifiedAt: Date }> {
    // Layout: <root>/ab/cd/<key>. Other folders under the root (large/, imports/) are not blobs.
    const dirs = (p: string) => readdir(p, { withFileTypes: true }).then((d) => d.filter((x) => x.isDirectory() && HEX2.test(x.name)).map((x) => x.name), () => [] as string[]);
    for (const a of await dirs(this.root)) {
      for (const b of await dirs(path.join(this.root, a))) {
        const names = await readdir(path.join(this.root, a, b)).catch(() => [] as string[]);
        for (const name of names) {
          if (!KEY_RE.test(name) || name.slice(0, 2) !== a || name.slice(2, 4) !== b) continue;
          const st = await stat(path.join(this.root, a, b, name)).catch(() => null);
          if (st?.isFile()) yield { key: name, modifiedAt: st.mtime };
        }
      }
    }
  }
}

let root: string | undefined;
/**
 * The application's root folder (where package.json is), so a relative STORAGE_LOCAL_DIR means the same
 * folder for the web app and every service, whatever folder they were started from.
 */
export function projectRoot(): string {
  if (root) return root;
  let dir = process.cwd();
  for (;;) {
    const pkg = path.join(/*turbopackIgnore: true*/ dir, "package.json");
    try {
      if (existsSync(pkg) && (JSON.parse(readFileSync(pkg, "utf8")) as { name?: string }).name === "relaymail") return (root = dir);
    } catch { /* unreadable package.json: keep looking */ }
    const up = path.dirname(dir);
    if (up === dir) return (root = process.cwd());
    dir = up;
  }
}

/** STORAGE_LOCAL_DIR (default ./storage), resolved against the project root; `sub` names a folder inside it. */
export function storageDir(...sub: string[]): string {
  return path.resolve(/*turbopackIgnore: true*/ projectRoot(), process.env.STORAGE_LOCAL_DIR ?? "./storage", ...sub);
}

let store: BlobStore | undefined;
export function blobStore(): BlobStore {
  if (!store) store = new LocalBlobStore(storageDir());
  return store;
}
export function setBlobStore(s: BlobStore) {
  store = s;
}
