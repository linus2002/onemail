/**
 * Blob storage engine. Content-addressed (sha256) so identical attachments and
 * raw messages delivered to many recipients are stored exactly once.
 */
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { randomToken, sha256Hex } from "../security/crypto";

export interface BlobStore {
  put(data: Buffer): Promise<{ key: string; size: number }>;
  get(key: string): Promise<Buffer>;
  stream(key: string): Promise<Readable>;
  exists(key: string): Promise<boolean>;
}

const KEY_RE = /^[a-f0-9]{64}$/;

export class LocalBlobStore implements BlobStore {
  constructor(private readonly root: string) {}

  private pathFor(key: string): string {
    if (!KEY_RE.test(key)) throw new Error("Invalid blob key"); // prevents path traversal
    return path.join(this.root, key.slice(0, 2), key.slice(2, 4), key);
  }

  async put(data: Buffer) {
    const key = sha256Hex(data);
    const target = this.pathFor(key);
    if (!(await this.exists(key))) {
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
}

let store: BlobStore | undefined;
export function blobStore(): BlobStore {
  if (!store) store = new LocalBlobStore(path.resolve(/*turbopackIgnore: true*/ process.env.STORAGE_LOCAL_DIR ?? "./storage"));
  return store;
}
export function setBlobStore(s: BlobStore) {
  store = s;
}
