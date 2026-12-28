/**
 * Outlook .pst import (Settings → Import mail).
 *
 * 1. Upload: the browser sends the file in chunks (PUT …/chunk?offset=N) to a temporary file under
 *    STORAGE_LOCAL_DIR/imports. A chunk is only appended at the current end, so a dropped connection
 *    resumes where it stopped. The web server and the worker must share that directory.
 * 2. The worker (job "mail.import_pst") reads the file with pst-extractor, walks the folder tree and
 *    rebuilds each email as a MIME message (sender, recipients, date, Message-ID, HTML or text body,
 *    attachments, forwarded messages as .eml), then ingests it into a folder of the same name under
 *    the chosen destination. It works in time slices and saves a cursor (folder index, item index),
 *    so it continues after a restart; ingest skips a Message-ID already in the folder.
 *    Mail-only: calendar, contacts, tasks, notes, Deleted Items, Junk, Drafts and Outbox are skipped.
 * 3. The temporary file is deleted when the import ends (done, failed or stopped).
 */
import { mkdir, open, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { PSTFile, type PSTFolder, type PSTMessage } from "pst-extractor";
import { getDb, schema } from "../db";
import { numEnv } from "../env";
import type { MailboxContext } from "../auth/authz";
import { AppError, notFound } from "../platform/errors";
import { enqueue, PermanentJobError, type JobHandler } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { storageDir } from "../platform/storage";
import { audit } from "../platform/audit";
import { ensureFolderPath } from "../migration/engine";
import { composeMime } from "./system-send";
import { importFailureKind, importGivenUp, importOutage, ingestRaw, isTransientIngestError, nextImportFailure } from "./ingest";
import { OUTAGE_MAX_MS, OUTAGE_RETRY_MS } from "../migration/engine";
import { importTarget } from "./mail-import";

export const PST_QUEUE = "mail.import_pst";
export const MAX_PST_BYTES = 50 * 1024 ** 3; // 50 GB
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 50 * 1024 * 1024;
let SLICE_MS = 4 * 60_000;
/** Tests: shorten the time slice. */
export function setPstSliceMs(ms: number) { SLICE_MS = ms; }

const T = schema.mailImports;
type ImportRow = typeof T.$inferSelect;
type Progress = ImportRow["progress"];

function importDir() {
  // Same folder for the web app and the worker, whatever folder each was started from.
  return storageDir("imports");
}
const tempPath = (id: string) => path.join(importDir(), `${id}.pst`);

// ---------------------------------------------------------------- upload

export async function createPstImport(ctx: MailboxContext, userId: string, input: { fileName: string; sizeBytes: number; folderId: string | null }) {
  const fileName = input.fileName.replace(/[\r\n\\/]+/g, "_").slice(0, 200) || "Outlook.pst";
  if (!/\.pst$/i.test(fileName)) throw new AppError("invalid_input", "Choose an Outlook data file (.pst)");
  if (!Number.isInteger(input.sizeBytes) || input.sizeBytes < 512) throw new AppError("invalid_input", "This file is empty or too small to be a .pst");
  if (input.sizeBytes > MAX_PST_BYTES) throw new AppError("invalid_input", "PST files up to 50 GB can be imported");
  // PST_IMPORT_MAX_BYTES: a smaller limit for this server (read live; unset: 50 GB).
  if (input.sizeBytes > numEnv("PST_IMPORT_MAX_BYTES", MAX_PST_BYTES, { min: 1 })) throw new AppError("quota_exceeded", "This .pst file is larger than this server allows for imports. Split it in Outlook, or ask your administrator.");
  const db = getDb();
  const running = await db.select({ n: sql<number>`count(*)::int` }).from(T).where(and(eq(T.mailboxId, ctx.mailboxId), inArray(T.status, ["uploading", "queued", "running"])));
  if ((running[0]?.n ?? 0) >= 2) throw new AppError("invalid_input", "Two imports are already in progress for this mailbox. Wait for one to finish.");
  await assertRoomForPst(ctx.mailboxId, input.sizeBytes);
  // Destination: a chosen folder, or a new folder named after the file.
  const folderId = input.folderId
    ? (await importTarget(ctx.mailboxId, input.folderId)).id
    : await ensureFolderPath(ctx.mailboxId, null, [fileName.replace(/\.pst$/i, "").slice(0, 100) || "Outlook import"]);
  const [row] = await db.insert(T).values({ mailboxId: ctx.mailboxId, userId, folderId, fileName, sizeBytes: input.sizeBytes }).returning();
  await mkdir(importDir(), { recursive: true });
  await (await open(tempPath(row!.id), "w")).close();
  return publicRow(row!);
}

/** Free disk space kept for everything else on the server: 2 GB or 5% of the disk, whichever is more. */
const diskHeadroom = (total: number) => Math.max(2 * 1024 ** 3, total * 0.05);

/**
 * The mail in a .pst takes about as much space as the file, so the file must fit in the mailbox's free space,
 * and its temporary copy (with the other uploads still coming in) on the server's disk.
 */
async function assertRoomForPst(mailboxId: string, sizeBytes: number) {
  const box = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { quotaBytes: true, usedBytes: true } });
  if (box && sizeBytes > Math.max(0, box.quotaBytes - box.usedBytes)) {
    throw new AppError("quota_exceeded", "This .pst file is larger than the free space in your mailbox. Free up space or ask your administrator for more storage.");
  }
  await mkdir(importDir(), { recursive: true });
  const fs = await statfs(importDir()).catch(() => null);
  if (!fs) return;
  const available = Number(fs.bavail) * Number(fs.bsize), total = Number(fs.blocks) * Number(fs.bsize);
  const [pending] = await getDb().select({ n: sql<string>`coalesce(sum(${T.sizeBytes} - ${T.receivedBytes}), 0)` }).from(T).where(eq(T.status, "uploading"));
  if (sizeBytes + Number(pending?.n ?? 0) + diskHeadroom(total) > available) {
    throw new AppError("quota_exceeded", "The server doesn't have enough free disk space for this import right now. Try again later or contact your administrator.");
  }
}

async function ownImport(ctx: MailboxContext, id: string) {
  const row = await getDb().query.mailImports.findFirst({ where: and(eq(T.id, id), eq(T.mailboxId, ctx.mailboxId)) });
  if (!row) throw notFound("Import");
  return row;
}

/** Appends a chunk at `offset`, which must be the current end; otherwise answers where the upload stands. */
export async function appendChunk(ctx: MailboxContext, id: string, offset: number, chunk: Buffer) {
  await ownImport(ctx, id);
  if (chunk.length > MAX_CHUNK_BYTES) throw new AppError("invalid_input", "Chunk too large");
  // The import's row stays locked while the file's end is read and the chunk written: two requests with the same
  // offset (a retry racing the original) can't both append, and the file never grows past the size given.
  return getDb().transaction(async (tx) => {
    const [row] = await tx.select().from(T).where(eq(T.id, id)).for("update");
    if (!row || row.status !== "uploading") throw new AppError("invalid_input", "This upload is already complete");
    const file = tempPath(id);
    const onDisk = await stat(file).then((s) => s.size, () => -1);
    if (onDisk < 0) throw new AppError("invalid_input", "The upload expired. Start it again.");
    if (offset !== onDisk) return { receivedBytes: onDisk }; // resume from here
    if (onDisk + chunk.length > row.sizeBytes) throw new AppError("invalid_input", "More data than the file size given");
    const fh = await open(file, "a");
    try { await fh.write(chunk); } finally { await fh.close(); }
    const receivedBytes = onDisk + chunk.length;
    await tx.update(T).set({ receivedBytes, updatedAt: new Date() }).where(eq(T.id, id));
    return { receivedBytes };
  });
}

export async function finishUpload(ctx: MailboxContext, userId: string, id: string) {
  const row = await ownImport(ctx, id);
  if (row.status !== "uploading") return publicRow(row);
  const onDisk = await stat(tempPath(id)).then((s) => s.size, () => -1);
  if (onDisk !== row.sizeBytes) throw new AppError("invalid_input", `The upload isn't complete yet (${onDisk} of ${row.sizeBytes} bytes)`);
  // Check it really is a PST before queuing: the file starts with "!BDN".
  const fh = await open(tempPath(id), "r");
  const magic = Buffer.alloc(4);
  try { await fh.read(magic, 0, 4, 0); } finally { await fh.close(); }
  if (magic.toString("latin1") !== "!BDN") {
    await endImport(id, "failed", "This isn't an Outlook data file (.pst)");
    throw new AppError("invalid_input", "This isn't an Outlook data file (.pst)");
  }
  const [updated] = await getDb().update(T).set({ status: "queued", updatedAt: new Date() }).where(and(eq(T.id, id), eq(T.status, "uploading"))).returning();
  await enqueue(PST_QUEUE, { importId: id }, { maxAttempts: 5, dedupeKey: `pst:${id}` });
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "user.mail_import", targetType: "mailbox", targetId: ctx.mailboxId, meta: { file: row.fileName, bytes: row.sizeBytes, kind: "pst" } });
  return publicRow(updated ?? row);
}

export async function stopImport(ctx: MailboxContext, id: string) {
  const row = await ownImport(ctx, id);
  if (["done", "failed", "stopped"].includes(row.status)) return publicRow(row);
  await endImport(id, "stopped", null);
  return publicRow((await ownImport(ctx, id)));
}

export async function listImports(ctx: MailboxContext) {
  const rows = await getDb().select().from(T).where(eq(T.mailboxId, ctx.mailboxId)).orderBy(desc(T.createdAt)).limit(10);
  return rows.map(publicRow);
}

function publicRow(r: ImportRow) {
  const { cursor: _c, ...progress } = r.progress;
  return { id: r.id, fileName: r.fileName, sizeBytes: r.sizeBytes, receivedBytes: r.receivedBytes, status: r.status, folderId: r.folderId, progress, error: r.error, createdAt: r.createdAt, finishedAt: r.finishedAt };
}

async function endImport(id: string, status: "done" | "failed" | "stopped", error: string | null) {
  await getDb().update(T).set({ status, error, finishedAt: new Date(), updatedAt: new Date() }).where(eq(T.id, id));
  await rm(tempPath(id), { force: true }).catch(() => undefined);
}

// ---------------------------------------------------------------- PST → MIME

/** Folders that aren't mail, or shouldn't be imported. */
const SKIP_FOLDERS = new Set(["deleted items", "junk e-mail", "junk email", "drafts", "outbox", "sync issues", "conversation action settings", "quick step settings",
  "rss feeds", "rss subscriptions", "calendar", "contacts", "tasks", "notes", "journal", "search root", "spam search folder 2", "conversation history", "yammer root", "files", "externalcontacts", "personmetadata", "recoverable items"]);
const MAIL_CONTAINER = (cls: string) => !cls || /^IPF\.(Note|Imap)/i.test(cls);

export interface PlannedFolder { segments: string[]; sent: boolean; folder: PSTFolder }

/** Every mail folder in the file, depth first, in a stable order (the import cursor indexes this list). */
export function planPstFolders(pst: PSTFile): PlannedFolder[] {
  const out: PlannedFolder[] = [];
  const walk = (f: PSTFolder, segments: string[]) => {
    for (const sub of f.getSubFolders()) {
      const name = (sub.displayName || "Folder").trim().slice(0, 100);
      if (SKIP_FOLDERS.has(name.toLowerCase()) || !MAIL_CONTAINER(sub.containerClass)) continue;
      const segs = [...segments, name.replace(/[\\/]/g, "-")];
      out.push({ segments: segs, sent: /^(sent items|sent|sent mail|sent messages)$/i.test(name), folder: sub });
      if (sub.hasSubfolders) walk(sub, segs);
    }
  };
  const root = pst.getRootFolder();
  // Outlook files keep everything under "Top of Outlook data file" / "Top of Personal Folders": don't recreate that level.
  const tops = root.getSubFolders().filter((f) => /^top of /i.test(f.displayName ?? ""));
  if (tops.length) for (const t of tops) walk(t, []); else walk(root, []);
  return out;
}

type Addr = { name?: string; address: string };
const smtpOf = (addr: string | undefined, type: string | undefined) => (addr && (type ?? "SMTP").toUpperCase() === "SMTP" && addr.includes("@") ? addr : undefined);
const protectedItem = (m: PSTMessage) => m as unknown as { getIntItem(id: number, d?: number): number; getStringItem(id: number): string };

function recipients(m: PSTMessage) {
  const to: Addr[] = [], cc: Addr[] = [], bcc: Addr[] = [];
  for (let i = 0; i < m.numberOfRecipients; i++) {
    const r = m.getRecipient(i);
    if (!r) continue;
    const address = (r.smtpAddress && r.smtpAddress.includes("@") ? r.smtpAddress : smtpOf(r.emailAddress, r.addrType)) ?? "";
    if (!address) continue;
    const a = { name: r.displayName || undefined, address };
    (r.recipientType === 2 ? cc : r.recipientType === 3 ? bcc : to).push(a);
  }
  return { to, cc, bcc };
}

/** In-Reply-To and References from the original transport headers, so replies still thread. */
function threadingHeaders(raw: string) {
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  const get = (n: string) => unfolded.match(new RegExp(`^${n}:\\s*(.+)$`, "im"))?.[1]?.trim();
  const out: Record<string, string> = {};
  const irt = get("In-Reply-To"), refs = get("References");
  if (irt && irt.length < 1000) out["In-Reply-To"] = irt;
  if (refs && refs.length < 8000) out.References = refs;
  return out;
}

/** Bytes still allowed in one rebuilt message (its attachments and attached emails together); `skipped`: left out for it. */
type Budget = { left: number; embedded: number; skipped: number };
/** Attached emails per message (all levels together): a crafted file can't make one item rebuild thousands. */
const MAX_EMBEDDED = 20;

function readAttachmentData(att: ReturnType<PSTMessage["getAttachment"]>, budget: Budget): Buffer | null {
  const stream = att.fileInputStream;
  if (!stream) return null;
  const size = att.filesize;
  // Checked before the buffer is allocated: the size comes from the file and can't be trusted.
  if (!Number.isFinite(size) || size < 0) return null;
  if (size > budget.left) { budget.skipped++; return null; }
  const buf = Buffer.alloc(size);
  stream.readCompletely(buf);
  return buf;
}

/** A PST email as an RFC 5322 message (pure apart from reading the file; unit-tested with a sample). */
export async function pstMessageToMime(m: PSTMessage, depth = 0, budget: Budget = { left: MAX_MESSAGE_BYTES, embedded: 0, skipped: 0 }): Promise<Buffer> {
  const senderSmtp = smtpOf(m.senderEmailAddress, m.senderAddrtype) ?? (protectedItem(m).getStringItem(0x5d01) || undefined); // PR_SENDER_SMTP_ADDRESS
  const { to, cc, bcc } = recipients(m);
  const date = m.messageDeliveryTime ?? m.clientSubmitTime ?? undefined;
  const attachments: { filename: string; content: Buffer; contentType?: string; cid?: string }[] = [];
  for (let i = 0; i < m.numberOfAttachments; i++) {
    if (budget.left <= 0) break;
    try {
      const a = m.getAttachment(i);
      if (a.attachMethod === 5) { // an attached email
        const inner = depth < 2 && budget.embedded < MAX_EMBEDDED ? a.embeddedPSTMessage : null;
        if (!inner) continue;
        budget.embedded++;
        // The attached email's own attachments count against the budget inside the call; it is then counted once, at
        // the size it really takes in this message (its encoded form), in place of those.
        const before = budget.left;
        const content = await pstMessageToMime(inner, depth + 1, budget);
        if (content.length > before) { budget.left = before; budget.skipped++; continue; }
        budget.left = before - content.length;
        attachments.push({ filename: `${(inner.subject || "message").replace(/[\\/:*?"<>|\r\n]+/g, " ").slice(0, 80)}.eml`, content, contentType: "message/rfc822" });
        continue;
      }
      const content = readAttachmentData(a, budget);
      if (!content) continue;
      budget.left -= content.length;
      attachments.push({ filename: (a.longFilename || a.filename || `attachment-${i + 1}`).slice(0, 255), content, contentType: a.mimeTag || undefined, cid: a.contentId || undefined });
    } catch { /* an unreadable attachment is left out; the message still imports */ }
  }
  const html = m.bodyHTML?.trim() ? m.bodyHTML : undefined;
  return composeMime({
    from: senderSmtp ? { name: m.senderName || "", address: senderSmtp } : (m.senderName ? `"${m.senderName.replace(/"/g, "")}" <unknown@invalid>` : undefined),
    to: to.length ? to : undefined, cc: cc.length ? cc : undefined, bcc: bcc.length ? bcc : undefined,
    subject: m.subject || "", date, messageId: m.internetMessageId || undefined,
    text: m.body || (html ? undefined : ""), html,
    attachments,
    headers: { ...threadingHeaders(m.transportMessageHeaders || ""), "X-Imported-From": "Outlook PST" },
  });
}

// ---------------------------------------------------------------- the job

async function claim(id: string) {
  // Also takes over a run whose worker died (no progress for 10 minutes).
  const rows = await getDb().update(T).set({ status: "running", updatedAt: new Date() })
    .where(and(eq(T.id, id), sql`(${T.status} = 'queued' or (${T.status} = 'running' and ${T.updatedAt} < now() - interval '10 minutes'))`)).returning();
  return rows[0] ?? null;
}

async function save(id: string, progress: Progress, status?: "queued") {
  const rows = await getDb().update(T).set({ progress, updatedAt: new Date(), ...(status ? { status } : {}) })
    .where(and(eq(T.id, id), eq(T.status, "running"))).returning({ id: T.id });
  return rows.length > 0; // false: stopped meanwhile
}

/** The message that failed on our side in earlier runs (see importFailureKind), kept with the progress. */
type FailState = { failAt?: { folder: number; child: number }; failCount?: number; failTries?: number; outageSince?: number };

export const pstImportJob: JobHandler = async (payload) => {
  const id = String(payload.importId ?? "");
  const row = await claim(id);
  if (!row) return;
  const mailbox = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, row.mailboxId) });
  if (!mailbox || mailbox.disabledAt) { await endImport(id, "failed", "The mailbox is no longer available"); return; }
  const started = Date.now();
  const progress: Progress & FailState = { ...row.progress, errors: [...row.progress.errors] };
  const cursor = progress.cursor ?? { folder: 0, child: 0 };
  const importedBefore = progress.imported + progress.duplicates + progress.skipped;
  const note = (e: string) => { if (progress.errors.length < 20 && !progress.errors.includes(e)) progress.errors.push(e); };
  let pst: PSTFile | null = null;
  try {
    try { pst = new PSTFile(tempPath(id)); } catch (e) {
      await endImport(id, "failed", `The file couldn't be read as an Outlook data file: ${(e as Error).message}`.slice(0, 500));
      throw new PermanentJobError("unreadable pst");
    }
    const plan = planPstFolders(pst);
    progress.folders = plan.length;
    let sinceSave = 0;
    for (; cursor.folder < plan.length; cursor.folder++, cursor.child = 0) {
      const p = plan[cursor.folder]!;
      const folderId = await ensureFolderPath(row.mailboxId, row.folderId, p.segments);
      if (cursor.child > 0) p.folder.moveChildCursorTo(cursor.child);
      for (let item = p.folder.getNextChild(); item; item = p.folder.getNextChild()) {
        cursor.child++;
        const m = item as PSTMessage;
        if (!/^IPM\.Note/i.test(m.messageClass ?? "")) continue; // meeting requests, contacts, …: not email
        // pst-extractor reads synchronously: let heartbeats and other jobs run between items.
        await new Promise((r) => setImmediate(r));
        const here = { folder: cursor.folder, child: cursor.child };
        const sameAsFailed = progress.failAt?.folder === here.folder && progress.failAt.child === here.child;
        if (sameAsFailed && importGivenUp({ count: progress.failCount, tries: progress.failTries })) {
          progress.skipped++; note("A message kept failing to import and was skipped");
          delete progress.failAt; delete progress.failCount; delete progress.failTries;
          continue;
        }
        let raw: Buffer;
        try {
          const budget = { left: MAX_MESSAGE_BYTES, embedded: 0, skipped: 0 };
          raw = await pstMessageToMime(m, 0, budget);
          if (budget.skipped) note(`"${(m.subject || "(no subject)").slice(0, 80)}": ${budget.skipped} attachment(s) left out (the message would be over 50 MB)`);
        } catch (e) {
          progress.skipped++;
          note(`A message could not be read: ${(e as Error).message}`.slice(0, 200));
          continue;
        }
        try {
          if (raw.length > MAX_MESSAGE_BYTES) { progress.skipped++; note("A message larger than 50 MB was skipped"); continue; }
          const flagged = protectedItem(m).getIntItem(0x1090, 0) === 2; // PR_FLAG_STATUS: flagged
          const answered = [102, 103].includes(m.lastVerbExecuted); // reply, reply all
          const [r] = await ingestRaw(raw, { mailFrom: "", rcptTo: [] }, {
            importToFolderId: folderId, importMailboxId: row.mailboxId,
            importMeta: { receivedAt: m.messageDeliveryTime ?? m.clientSubmitTime ?? undefined, isRead: m.isRead, flagged, answered, direction: p.sent ? "outbound" : "inbound", silent: true },
          });
          if (r?.status === "delivered") progress.imported++;
          else if (r?.status === "duplicate") progress.duplicates++;
          else if (r?.status === "over_quota") {
            await save(id, { ...progress, cursor });
            await endImport(id, "failed", "The mailbox is full. Free up space or ask for a larger quota, then import the file again: messages already imported are skipped.");
            return;
          } else { progress.skipped++; note(r?.reason ?? "A message could not be imported"); }
          if (sameAsFailed) { delete progress.failAt; delete progress.failCount; delete progress.failTries; }
        } catch (e) {
          // Our side failed (scanner or database unavailable, disk full): the message is tried again later instead of
          // being skipped, so an outage never loses mail. Failures are counted per message only while the rest of our
          // side works, so one message that keeps failing is eventually skipped and can't stop the import.
          if (isTransientIngestError(e)) {
            const kind = await importFailureKind(e).catch(() => null);
            if (kind) {
              const f = nextImportFailure(sameAsFailed ? { count: progress.failCount, tries: progress.failTries } : null, kind);
              Object.assign(progress, { failAt: here, failCount: f.count, failTries: f.tries });
            }
            cursor.child--; // resume with this message
            throw e;
          }
          progress.skipped++;
          note(`A message could not be imported: ${(e as Error).message}`.slice(0, 200));
        }
        if (++sinceSave >= 25) {
          sinceSave = 0;
          if (!(await save(id, { ...progress, cursor }))) return; // stopped
          await publish({ type: "mail.changed", mailboxId: row.mailboxId });
          if (Date.now() - started > SLICE_MS) {
            await save(id, { ...progress, cursor }, "queued");
            return { requeueAt: new Date() };
          }
        }
      }
    }
    if (!(await save(id, { ...progress, cursor }))) return;
    await endImport(id, "done", null);
    await publish({ type: "folders.changed", mailboxId: row.mailboxId });
    await publish({ type: "mail.changed", mailboxId: row.mailboxId });
    if (row.userId) {
      const title = `Import of ${row.fileName} finished: ${progress.imported.toLocaleString("en-US")} messages`;
      await getDb().insert(schema.notifications).values({ userId: row.userId, kind: "mail.import", title, link: null });
      await publish({ type: "notification", userId: row.userId, title });
    }
  } catch (e) {
    // Unexpected: hand the import back to the queue so the job's retry can claim it straight away.
    if (!(e instanceof PermanentJobError)) {
      // Our side is down: queued again later without spending one of the job's attempts (as migrations do), for up
      // to OUTAGE_MAX_MS from the outage's first failure.
      const progressed = progress.imported + progress.duplicates + progress.skipped !== importedBefore;
      const outageSince = typeof progress.outageSince === "number" && !progressed ? progress.outageSince : Date.now();
      const outage = Date.now() - outageSince < OUTAGE_MAX_MS && await importOutage(e).catch(() => false);
      const saved = await getDb().update(T).set({ status: "queued", progress: { ...progress, cursor, ...(outage ? { outageSince } : { outageSince: undefined }) }, updatedAt: new Date() })
        .where(and(eq(T.id, id), eq(T.status, "running"))).returning({ id: T.id }).catch(() => []);
      // The same job again later (requeueAt keeps its dedupe key; a new enqueue would collide with this running row).
      if (outage && saved.length) return { requeueAt: new Date(Date.now() + OUTAGE_RETRY_MS) };
    }
    throw e;
  } finally {
    try { pst?.close(); } catch { /* already closed */ }
  }
};

/** A job that ran out of retries leaves the import failed, not "running" forever (called from maintenance). */
export async function failStuckImports() {
  const stuck = await getDb().select({ id: T.id }).from(T)
    .where(sql`(${T.status} in ('queued', 'running') and ${T.updatedAt} < now() - interval '1 day') or (${T.status} = 'uploading' and ${T.updatedAt} < now() - interval '2 days')`);
  for (const r of stuck) await endImport(r.id, "failed", "The import stopped responding. Start it again: messages already imported are skipped.");
}
