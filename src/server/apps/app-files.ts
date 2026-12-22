/**
 * Files attached to notes, tasks and Streams posts. Stored like mail attachments (content-addressed blobs,
 * virus-scanned on upload). A note's files are its owner's; a task's files can be added and
 * opened by its owner and its assignee; a post's files are added by its author and opened by the
 * members of its group. Deleting the note or task deletes its files (the
 * blobs stay as long as anything else references the same content).
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { assertDownloadable, scanUpload } from "../security/virus-scan";
import { taskFor } from "./task-sharing";
import { noteFor } from "./note-sharing";

export type FileOwner = "note" | "task" | "post";
export const MAX_APP_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_FILES_PER_ITEM = 20;

/** Throws not-found unless this user may see the note or task (and, to change files, edit it). */
async function assertAccess(userId: string, kind: FileOwner, ownerId: string, write = false): Promise<void> {
  if (kind === "task") { await taskFor(userId, ownerId); return; }
  if (kind === "post") {
    const post = await getDb().query.streamPosts.findFirst({ where: eq(schema.streamPosts.id, ownerId) });
    const member = post && await getDb().query.streamMembers.findFirst({ where: and(eq(schema.streamMembers.groupId, post.groupId), eq(schema.streamMembers.userId, userId)) });
    if (!post || !member) throw notFound("Post");
    if (write && post.authorId !== userId) throw new AppError("forbidden", "Only the post's author can change its files");
    return;
  }
  const { role } = await noteFor(userId, ownerId);
  if (write && role === "viewer") throw new AppError("forbidden", "You can view this note but not change it");
}

const columns = { id: schema.appFiles.id, filename: schema.appFiles.filename, contentType: schema.appFiles.contentType, sizeBytes: schema.appFiles.sizeBytes, createdAt: schema.appFiles.createdAt };

export async function listFiles(userId: string, kind: FileOwner, ownerId: string) {
  await assertAccess(userId, kind, ownerId);
  return getDb().select(columns).from(schema.appFiles)
    .where(and(eq(schema.appFiles.ownerKind, kind), eq(schema.appFiles.ownerId, ownerId))).orderBy(asc(schema.appFiles.createdAt));
}

export async function addFile(user: { userId: string }, kind: FileOwner, ownerId: string, file: { name: string; type: string; data: Buffer }) {
  await assertAccess(user.userId, kind, ownerId, true);
  if (!file.data.length) throw new AppError("invalid_input", "The file is empty");
  if (file.data.length > MAX_APP_FILE_BYTES) throw new AppError("quota_exceeded", `Files are limited to ${MAX_APP_FILE_BYTES / 1024 / 1024} MB`);
  const [{ n }] = await getDb().select({ n: sql<number>`count(*)::int` }).from(schema.appFiles)
    .where(and(eq(schema.appFiles.ownerKind, kind), eq(schema.appFiles.ownerId, ownerId))) as [{ n: number }];
  if (n >= MAX_FILES_PER_ITEM) throw new AppError("invalid_input", `A ${kind} can have at most ${MAX_FILES_PER_ITEM} files`);
  const filename = (file.name || "file").replace(/[\r\n"\\/]/g, "_").slice(0, 255);
  const scanStatus = await scanUpload(file.data, filename); // throws for a virus or an unreachable scanner, before storing
  const { key } = await blobStore().put(file.data);
  const [row] = await getDb().insert(schema.appFiles).values({
    ownerKind: kind, ownerId, uploadedBy: user.userId, filename, contentType: file.type || "application/octet-stream",
    sizeBytes: file.data.length, blobKey: key, scanStatus,
  }).returning(columns);
  return row!;
}

async function fileRow(userId: string, kind: FileOwner, ownerId: string, fileId: string, write = false) {
  await assertAccess(userId, kind, ownerId, write);
  const f = await getDb().query.appFiles.findFirst({ where: and(eq(schema.appFiles.id, fileId), eq(schema.appFiles.ownerKind, kind), eq(schema.appFiles.ownerId, ownerId)) });
  if (!f) throw notFound("File");
  return f;
}

export async function downloadFile(userId: string, kind: FileOwner, ownerId: string, fileId: string, forceDownload: boolean) {
  return serveAppFile(await fileRow(userId, kind, ownerId, fileId), forceDownload);
}

/** The stored file as a response (after the caller checked access); chat files use it too. */
export async function serveAppFile(f: { filename: string; contentType: string; blobKey: string; scanStatus: string }, forceDownload: boolean) {
  assertDownloadable(f);
  const data = await blobStore().get(f.blobKey);
  // Only plain images render inline; everything else downloads, and nothing active is ever served inline.
  const inline = !forceDownload && /^image\/(png|jpe?g|gif|webp)$/i.test(f.contentType);
  return new NextResponse(new Uint8Array(data), { headers: {
    "Content-Type": inline ? f.contentType : "application/octet-stream",
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.filename)}`,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Cache-Control": "private, max-age=3600",
  } });
}

export async function deleteFile(userId: string, kind: FileOwner, ownerId: string, fileId: string) {
  const f = await fileRow(userId, kind, ownerId, fileId, true);
  await getDb().delete(schema.appFiles).where(eq(schema.appFiles.id, f.id));
}

/** Files of several posts at once (the Streams feed). */
export async function filesOfPosts(postIds: string[]) {
  if (!postIds.length) return [];
  return getDb().select({ ...columns, ownerId: schema.appFiles.ownerId, scanStatus: schema.appFiles.scanStatus }).from(schema.appFiles)
    .where(and(eq(schema.appFiles.ownerKind, "post"), sql`${schema.appFiles.ownerId} in (${sql.join(postIds.map((id) => sql`${id}`), sql`, `)})`)).orderBy(asc(schema.appFiles.createdAt));
}

/** Called when a note, task or post is deleted. */
export async function deleteFilesOf(kind: FileOwner, ownerIds: string[]) {
  for (const id of ownerIds) await getDb().delete(schema.appFiles).where(and(eq(schema.appFiles.ownerKind, kind), eq(schema.appFiles.ownerId, id)));
}
