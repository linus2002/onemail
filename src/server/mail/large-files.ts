/**
 * Large attachments: files over the 25 MB attachment limit are uploaded in chunks and sent as a link.
 *
 * - The sender's browser uploads to STORAGE_LOCAL_DIR/large/<id> (a chunk is appended only at the
 *   current end, so a dropped connection resumes). The link token is random (32 bytes), shown once and
 *   stored as a hash; the link is /large/<token>.
 * - Anyone with the link can download until it expires (1–30 days) or reaches its download limit; the
 *   sender can revoke it. Expired and revoked files are deleted from disk by maintenance.
 * - The organization's mail policy applies: blocked file types are refused. Files within the virus
 *   scanner's size limit are scanned (infected → refused); bigger ones are marked "not scanned" and the
 *   download page says so.
 */
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { and, desc, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import type { MailboxContext } from "../auth/authz";
import { env } from "../env";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { storageDir } from "../platform/storage";
import { hashToken, randomToken } from "../security/crypto";
import { scanFile, recordDetection } from "../security/virus-scan";
import { blockedFile, policyForMailbox } from "./policy";

export const MAX_LARGE_FILE = 2 * 1024 ** 3; // 2 GB
export const MAX_ACTIVE_PER_MAILBOX = 20 * 1024 ** 3; // 20 GB of live links
export const MAX_CHUNK = 16 * 1024 * 1024;
const L = schema.largeFiles;
type Row = typeof L.$inferSelect;

const dir = () => storageDir("large"); // relative STORAGE_LOCAL_DIR is resolved against the project root, as for every service
const filePath = (id: string) => path.join(dir(), id);
const linkFor = (token: string) => `${env().APP_ORIGIN.replace(/\/$/, "")}/large/${token}`;

export const createSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  contentType: z.string().max(200).default("application/octet-stream"),
  sizeBytes: z.number().int().positive(),
  expiresInDays: z.number().int().min(1).max(30).default(14),
  maxDownloads: z.number().int().min(1).max(1000).nullable().default(null),
});

function publicRow(r: Row) {
  return {
    id: r.id, filename: r.filename, sizeBytes: r.sizeBytes, receivedBytes: r.receivedBytes, status: liveStatus(r),
    expiresAt: r.expiresAt, maxDownloads: r.maxDownloads, downloadCount: r.downloadCount, lastDownloadAt: r.lastDownloadAt,
    scanStatus: r.scanStatus, createdAt: r.createdAt,
  };
}
function liveStatus(r: Row) {
  if (r.status === "ready" && r.expiresAt < new Date()) return "expired";
  if (r.status === "ready" && r.maxDownloads !== null && r.downloadCount >= r.maxDownloads) return "used_up";
  return r.status;
}

export async function createLargeFile(ctx: MailboxContext, userId: string, raw: unknown) {
  const v = createSchema.parse(raw);
  const filename = v.filename.replace(/[\r\n"\\/]/g, "_");
  if (v.sizeBytes > MAX_LARGE_FILE) throw new AppError("invalid_input", "Files up to 2 GB can be sent as a link");
  const { rules } = await policyForMailbox(ctx.mailboxId);
  const bad = blockedFile(rules, [filename]);
  if (bad) throw new AppError("forbidden", `Your organization's mail policy does not allow sending this type of file: ${bad}`);
  const db = getDb();
  const [active] = await db.select({ n: sql<number>`coalesce(sum(${L.sizeBytes}), 0)::bigint` }).from(L)
    .where(and(eq(L.mailboxId, ctx.mailboxId), inArray(L.status, ["uploading", "ready"]), gt(L.expiresAt, new Date())));
  if (Number(active?.n ?? 0) + v.sizeBytes > MAX_ACTIVE_PER_MAILBOX) throw new AppError("quota_exceeded", "You have 20 GB of download links live already. Revoke some in Settings → Large files first.");
  const token = randomToken(32);
  const [row] = await db.insert(L).values({
    mailboxId: ctx.mailboxId, userId, filename, contentType: v.contentType || "application/octet-stream", sizeBytes: v.sizeBytes,
    tokenHash: hashToken(token), expiresAt: new Date(Date.now() + v.expiresInDays * 86400_000), maxDownloads: v.maxDownloads,
  }).returning();
  await mkdir(dir(), { recursive: true });
  await (await open(filePath(row!.id), "w")).close();
  return { ...publicRow(row!), url: linkFor(token) };
}

async function own(ctx: MailboxContext, id: string) {
  const r = await getDb().query.largeFiles.findFirst({ where: and(eq(L.id, id), eq(L.mailboxId, ctx.mailboxId)) });
  if (!r) throw notFound("File");
  return r;
}

export async function appendLargeChunk(ctx: MailboxContext, id: string, offset: number, chunk: Buffer) {
  const r = await own(ctx, id);
  if (r.status !== "uploading") throw new AppError("invalid_input", "This upload is already complete");
  if (chunk.length > MAX_CHUNK) throw new AppError("invalid_input", "Chunk too large");
  const onDisk = await stat(filePath(id)).then((s) => s.size, () => -1);
  if (onDisk < 0) throw new AppError("invalid_input", "The upload expired. Attach the file again.");
  if (offset !== onDisk) return { receivedBytes: onDisk };
  if (offset + chunk.length > r.sizeBytes) throw new AppError("invalid_input", "More data than the file size given");
  // Written at its own offset, not appended: a chunk sent twice at once (a retry racing the original) can pass
  // the check above in both requests, and appending would then store it twice; here the second write just
  // overwrites the same bytes.
  const fh = await open(filePath(id), "r+");
  try {
    for (let done = 0; done < chunk.length;) done += (await fh.write(chunk, done, chunk.length - done, offset + done)).bytesWritten;
  } finally { await fh.close(); }
  const end = offset + chunk.length;
  await getDb().update(L).set({ receivedBytes: sql`greatest(${L.receivedBytes}, ${end})`, updatedAt: new Date() }).where(eq(L.id, id));
  return { receivedBytes: end };
}

export async function finishLargeFile(ctx: MailboxContext, userId: string, id: string) {
  const r = await own(ctx, id);
  if (r.status !== "uploading") return publicRow(r);
  const size = await stat(filePath(id)).then((s) => s.size, () => -1);
  if (size !== r.sizeBytes) throw new AppError("invalid_input", `The upload isn't complete yet (${size} of ${r.sizeBytes} bytes)`);
  // Scan what the scanner can take; it reports "too_large" for the rest.
  let scanStatus = "unscanned";
  const limit = env().CLAMAV_MAX_BYTES;
  if (size <= limit) {
    const verdict = await scanFile(await readFile(filePath(id)));
    if (verdict?.status === "infected") {
      await recordDetection({ orgId: ctx.orgId, mailboxId: ctx.mailboxId, source: "upload", signature: verdict.signature, filename: r.filename });
      await removeFile(id, "revoked");
      throw new AppError("invalid_input", `This file contains a virus (${verdict.signature}) and can't be sent`);
    }
    scanStatus = verdict?.status ?? "unscanned";
  } else scanStatus = "too_large";
  const [done] = await getDb().update(L).set({ status: "ready", scanStatus, updatedAt: new Date() }).where(and(eq(L.id, id), eq(L.status, "uploading"))).returning();
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "user.large_file_create", targetType: "large_file", targetId: id, meta: { filename: r.filename, bytes: r.sizeBytes, expiresAt: r.expiresAt } });
  return publicRow(done ?? r);
}

export async function listLargeFiles(ctx: MailboxContext) {
  return (await getDb().select().from(L).where(eq(L.mailboxId, ctx.mailboxId)).orderBy(desc(L.createdAt)).limit(100)).map(publicRow);
}

export async function revokeLargeFile(ctx: MailboxContext, userId: string, id: string) {
  const r = await own(ctx, id);
  await removeFile(id, "revoked");
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "user.large_file_revoke", targetType: "large_file", targetId: id, meta: { filename: r.filename } });
}

async function removeFile(id: string, status: "revoked" | "expired") {
  await getDb().update(L).set({ status, updatedAt: new Date() }).where(and(eq(L.id, id), inArray(L.status, ["uploading", "ready"])));
  await rm(filePath(id), { force: true }).catch(() => undefined);
}

// ---------------------------------------------------------------- public link

/** The file behind a link, if it can still be downloaded (same not-found answer for every other case). */
export async function linkInfo(token: string) {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const r = await getDb().query.largeFiles.findFirst({ where: eq(L.tokenHash, hashToken(token)) });
  if (!r || liveStatus(r) !== "ready") return null;
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, r.mailboxId) });
  if (!mb || mb.disabledAt) return null;
  return { row: r, sender: { name: mb.displayName, address: mb.address } };
}

/** Counts the download (atomically, within the limit) and opens the file as a web stream. */
export async function startDownload(token: string): Promise<{ row: Row; body: ReadableStream } | null> {
  const info = await linkInfo(token);
  if (!info) return null;
  const counted = await getDb().update(L).set({ downloadCount: sql`${L.downloadCount} + 1`, lastDownloadAt: new Date() })
    .where(and(eq(L.id, info.row.id), eq(L.status, "ready"), gt(L.expiresAt, new Date()), or(sql`${L.maxDownloads} is null`, sql`${L.downloadCount} < ${L.maxDownloads}`)))
    .returning({ id: L.id });
  if (!counted.length) return null;
  const body = Readable.toWeb(createReadStream(filePath(info.row.id))) as unknown as ReadableStream;
  return { row: info.row, body };
}

// ---------------------------------------------------------------- maintenance

/** Deletes expired links' files, and uploads abandoned for 2 days. */
export async function cleanupLargeFiles(now = new Date()) {
  const db = getDb();
  const old = await db.select({ id: L.id }).from(L).where(or(
    and(eq(L.status, "ready"), lt(L.expiresAt, now)),
    and(eq(L.status, "uploading"), lt(L.updatedAt, new Date(now.getTime() - 2 * 86400_000))),
  ));
  for (const r of old) await removeFile(r.id, "expired");
  // Files whose row is gone (the mailbox or account was deleted) or no longer live: remove them too, after a day.
  const names = await readdir(dir()).catch(() => [] as string[]);
  const ids = names.filter((n) => /^[0-9a-f-]{36}$/i.test(n));
  if (ids.length) {
    const live = new Set((await db.select({ id: L.id }).from(L).where(and(inArray(L.id, ids), inArray(L.status, ["uploading", "ready"])))).map((r) => r.id));
    for (const id of ids) {
      if (live.has(id)) continue;
      const st = await stat(filePath(id)).catch(() => null);
      if (st && now.getTime() - st.mtime.getTime() > 86400_000) await rm(filePath(id), { force: true }).catch(() => undefined);
    }
  }
  return old.length;
}
