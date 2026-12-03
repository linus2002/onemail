import "./helpers";
import { existsSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import * as lf from "@/server/mail/large-files";
import { getDb, schema } from "@/server/db";

let ctx: MailboxContext, uid: string;
const tokenOf = (url: string) => url.split("/large/")[1]!;
const fileOnDisk = (id: string) => path.join(process.env.STORAGE_LOCAL_DIR!, "large", id);
const readAll = async (s: ReadableStream) => Buffer.from(await new Response(s).arrayBuffer());

async function send(content: Buffer, opts: Record<string, unknown> = {}) {
  const created = await lf.createLargeFile(ctx, uid, { filename: "video.mp4", sizeBytes: content.length, ...opts });
  for (let off = 0; off < content.length; off += 1000) await lf.appendLargeChunk(ctx, created.id, off, content.subarray(off, off + 1000));
  await lf.finishLargeFile(ctx, uid, created.id);
  return created;
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Lf", domain: "lf.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  uid = r.user.id;
  ctx = await requireMailbox(uid, (await listAccessibleMailboxes(uid))[0]!.id, "send");
});

describe("large attachments as download links", () => {
  it("uploads in chunks, then anyone with the link downloads the exact file", async () => {
    const content = Buffer.from(Array.from({ length: 4321 }, (_, i) => i % 251));
    const f = await send(content);
    expect(f.url).toMatch(/\/large\/[A-Za-z0-9_-]{40,}$/);
    const info = await lf.linkInfo(tokenOf(f.url));
    expect(info?.sender.address).toBe("ann@lf.test");
    const d = await lf.startDownload(tokenOf(f.url));
    expect(Buffer.compare(await readAll(d!.body), content)).toBe(0);
    const [row] = await lf.listLargeFiles(ctx);
    expect(row).toMatchObject({ status: "ready", downloadCount: 1 });
    // The token is only stored hashed.
    const stored = await getDb().query.largeFiles.findFirst({ where: eq(schema.largeFiles.id, f.id) });
    expect(stored!.tokenHash).not.toContain(tokenOf(f.url));
  });

  it("resumes an interrupted upload and refuses an incomplete one", async () => {
    const created = await lf.createLargeFile(ctx, uid, { filename: "big.zip", sizeBytes: 3000 });
    await lf.appendLargeChunk(ctx, created.id, 0, Buffer.alloc(1000, 1));
    expect(await lf.appendLargeChunk(ctx, created.id, 0, Buffer.alloc(1000, 1))).toEqual({ receivedBytes: 1000 });
    await expect(lf.finishLargeFile(ctx, uid, created.id)).rejects.toThrow(/isn't complete/);
    expect(await lf.linkInfo(tokenOf(created.url))).toBeNull(); // not downloadable while uploading
  });

  it("stops at the download limit and after expiry; unknown or malformed tokens find nothing", async () => {
    const f = await send(Buffer.from("x".repeat(2000)), { maxDownloads: 1 });
    expect(await lf.startDownload(tokenOf(f.url))).not.toBeNull();
    expect(await lf.startDownload(tokenOf(f.url))).toBeNull();
    const g = await send(Buffer.from("y".repeat(2000)));
    await getDb().update(schema.largeFiles).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.largeFiles.id, g.id));
    expect(await lf.linkInfo(tokenOf(g.url))).toBeNull();
    expect(await lf.linkInfo("not-a-real-token-but-long-enough-xx")).toBeNull();
    expect(await lf.linkInfo("../../etc/passwd")).toBeNull();
    expect(await lf.cleanupLargeFiles()).toBeGreaterThanOrEqual(1);
    expect(existsSync(fileOnDisk(g.id))).toBe(false);
  });

  it("revoking deletes the file and ends the link", async () => {
    const f = await send(Buffer.from("z".repeat(1500)));
    expect(existsSync(fileOnDisk(f.id))).toBe(true);
    await lf.revokeLargeFile(ctx, uid, f.id);
    expect(existsSync(fileOnDisk(f.id))).toBe(false);
    expect(await lf.startDownload(tokenOf(f.url))).toBeNull();
  });

  it("applies the mail policy's blocked file types and the size limits", async () => {
    const { adminContext } = await import("@/server/admin/admin");
    const { ensureDefaultPolicy, updatePolicy } = await import("@/server/admin/policies");
    const defaultPolicy = await ensureDefaultPolicy(ctx.orgId);
    await updatePolicy(await adminContext(uid), (defaultPolicy as { id: string }).id, { rules: { blockedExtensions: ["exe"] } });
    await expect(lf.createLargeFile(ctx, uid, { filename: "setup.exe", sizeBytes: 5000 })).rejects.toThrow(/does not allow sending this type of file/);
    await expect(lf.createLargeFile(ctx, uid, { filename: "huge.iso", sizeBytes: lf.MAX_LARGE_FILE + 1 })).rejects.toThrow(/up to 2 GB/);
  });
});
