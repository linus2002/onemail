/**
 * Import mail from files (Settings → Import mail): .mbox exports (Thunderbird, Apple Mail, Gmail Takeout,
 * mutt, …) and single .eml messages.
 *
 * The browser splits an .mbox into messages and uploads them in batches (at most MAX_BATCH_BYTES and
 * MAX_BATCH_MESSAGES per request), so a multi-gigabyte file never has to sit in server memory, and an
 * interrupted import can simply be started again: ingest skips a Message-ID already in the folder.
 * Each message goes through the normal ingest path (parsing, sanitizing, malware scan, quota), into the
 * chosen folder, without spam scoring, filters or autoresponders, keeping the message's own date and,
 * where the export recorded it, read / flagged / answered state.
 */
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import type { MailboxContext } from "../auth/authz";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { publish } from "../platform/realtime";
import { templateFolderIds } from "../org/provisioning";
import { ingestRaw, type ImportMeta } from "./ingest";

export const MAX_BATCH_BYTES = 20 * 1024 * 1024;
export const MAX_BATCH_MESSAGES = 200;
export const MAX_MESSAGE_BYTES = 50 * 1024 * 1024;
const IMPORTABLE_KINDS = new Set(["inbox", "sent", "archive", "custom"]);

export type ImportItemResult = "imported" | "duplicate" | "skipped";
export interface ImportBatchResult { imported: number; duplicates: number; skipped: number; overQuota: boolean; errors: string[] }

/** The header block (up to the first blank line), unfolded, as lower-case name → value. */
function headerMap(raw: Buffer): Map<string, string> {
  const head = raw.subarray(0, Math.min(raw.length, 256 * 1024)).toString("latin1");
  const end = head.search(/\r?\n\r?\n/);
  const block = (end < 0 ? head : head.slice(0, end)).replace(/\r?\n[ \t]+/g, " ");
  const out = new Map<string, string>();
  for (const line of block.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); if (!out.has(k)) out.set(k, line.slice(i + 1).trim()); }
  }
  return out;
}

/**
 * What an export recorded about the message (pure; unit-tested):
 *  - Status / X-Status (mbox, Thunderbird, mutt): R = read, F = flagged, A = answered
 *  - X-Mozilla-Status (Thunderbird): hex flags 0x1 read, 0x2 replied, 0x4 flagged
 *  - X-Gmail-Labels (Gmail Takeout): Unread, Starred, Sent
 * Without any of these, imported mail counts as read: it's old mail being moved, not new mail.
 */
export function importMetaFor(raw: Buffer, folderKind: string): ImportMeta {
  const h = headerMap(raw);
  const status = `${h.get("status") ?? ""}${h.get("x-status") ?? ""}`;
  const moz = h.has("x-mozilla-status") ? parseInt(h.get("x-mozilla-status")!, 16) : NaN;
  const labels = (h.get("x-gmail-labels") ?? "").split(",").map((l) => l.trim().toLowerCase());
  let isRead = true, flagged = false, answered = false;
  if (h.has("status") || h.has("x-status")) { isRead = status.includes("R"); flagged = status.includes("F"); answered = status.includes("A"); }
  if (!Number.isNaN(moz)) { isRead = Boolean(moz & 0x1); answered ||= Boolean(moz & 0x2); flagged ||= Boolean(moz & 0x4); }
  if (h.has("x-gmail-labels")) { isRead = !labels.includes("unread"); flagged ||= labels.includes("starred"); }
  const date = h.get("date") ? new Date(h.get("date")!) : null;
  const sent = folderKind === "sent" || labels.includes("sent");
  return {
    receivedAt: date && !Number.isNaN(date.getTime()) && date.getTime() < Date.now() + 86400_000 ? date : undefined,
    isRead, flagged, answered, direction: sent ? "outbound" : "inbound", silent: true,
  };
}

/** Folders mail can be imported into. */
export async function importTarget(mailboxId: string, folderId: string) {
  const folders = await getDb().select({ id: schema.folders.id, kind: schema.folders.kind, parentId: schema.folders.parentId, name: schema.folders.name })
    .from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId));
  const f = folders.find((x) => x.id === folderId);
  if (!f) throw notFound("Folder");
  if (!IMPORTABLE_KINDS.has(f.kind) || templateFolderIds(folders).has(f.id)) throw new AppError("invalid_input", "Mail can be imported into the Inbox, Sent, Archive or your own folders");
  return f;
}

export async function importBatch(ctx: MailboxContext, userId: string, folderId: string, messages: Buffer[], opts: { final?: boolean; fileName?: string } = {}): Promise<ImportBatchResult> {
  if (messages.length > MAX_BATCH_MESSAGES) throw new AppError("invalid_input", `At most ${MAX_BATCH_MESSAGES} messages per upload`);
  const total = messages.reduce((n, m) => n + m.length, 0);
  if (total > Math.max(MAX_BATCH_BYTES, MAX_MESSAGE_BYTES)) throw new AppError("invalid_input", "This upload is too large");
  const folder = await importTarget(ctx.mailboxId, folderId);
  const res: ImportBatchResult = { imported: 0, duplicates: 0, skipped: 0, overQuota: false, errors: [] };
  for (const raw of messages) {
    if (res.overQuota) { res.skipped++; continue; }
    if (raw.length > MAX_MESSAGE_BYTES) { res.skipped++; res.errors.push(`A message of ${Math.round(raw.length / 1048576)} MB is larger than the 50 MB limit`); continue; }
    // A message must at least have a header block with From, Date, Subject or Message-ID.
    const h = headerMap(raw);
    if (!["from", "date", "subject", "message-id"].some((k) => h.has(k))) { res.skipped++; if (res.errors.length < 20) res.errors.push("Something that isn't an email message was skipped"); continue; }
    try {
      const [r] = await ingestRaw(raw, { mailFrom: "", rcptTo: [] }, { importToFolderId: folder.id, importMailboxId: ctx.mailboxId, importMeta: importMetaFor(raw, folder.kind) });
      if (r?.status === "delivered") res.imported++;
      else if (r?.status === "duplicate") res.duplicates++;
      else if (r?.status === "over_quota") { res.overQuota = true; res.skipped++; res.errors.push("The mailbox is full, so the import stopped. Free up space or ask for a larger quota, then import again: messages already imported are skipped."); }
      else { res.skipped++; if (res.errors.length < 20) res.errors.push(r?.reason ?? "A message could not be imported"); }
    } catch (e) {
      res.skipped++;
      if (res.errors.length < 20) res.errors.push((e as Error).message || "A message could not be imported");
    }
  }
  if (res.imported) await publish({ type: "mail.changed", mailboxId: ctx.mailboxId }).catch(() => undefined);
  if (opts.final) {
    await audit({ orgId: ctx.orgId, actorUserId: userId, action: "user.mail_import", targetType: "mailbox", targetId: ctx.mailboxId, meta: { folder: folder.name, file: opts.fileName?.slice(0, 200) } });
  }
  return res;
}
