/**
 * The attachments browser: every file in a mailbox (not messages), with its message's sender, date and subject.
 * Filter by kind of file (src/lib/file-kinds.ts), search by file name or sender, sort by date, size or name,
 * paged with a keyset cursor. Inline images (pictures in a message's body) aren't files and are left out, and so
 * are Drafts, Outbox and templates; Spam and Trash are left out unless asked for (each with its subfolders). The caller has checked access
 * (requireMailbox read).
 */
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../db";
import { FILE_KINDS, fileKindSql, type FileKind } from "../../lib/file-kinds";
import { queryBool } from "./mailbox-service";
import { AppError } from "../platform/errors";

export const attachmentFilesQuery = z.object({
  kind: z.enum(FILE_KINDS).optional(),
  q: z.string().max(200).optional(),
  sort: z.enum(["date_desc", "date_asc", "size_desc", "size_asc", "name_asc", "name_desc"]).default("date_desc"),
  /** Spam and Trash too. */
  all: queryBool.default(false),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(60),
});
export type AttachmentFilesQuery = z.infer<typeof attachmentFilesQuery>;

export interface AttachmentFile {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  kind: FileKind;
  /** "infected": blocked, like in the reader (no preview or download). */
  scanStatus: string;
  messageId: string;
  conversationId: string | null;
  folderId: string;
  subject: string;
  fromAddress: string | null;
  fromName: string | null;
  receivedAt: string;
}

const KIND_SQL = sql.raw(fileKindSql("a.filename", "a.content_type"));

function encodeCursor(v: string | number, id: string) { return Buffer.from(JSON.stringify([v, id])).toString("base64url"); }
/** The cursor's sort value and id, checked against the sort it was made for (a bad cursor is the caller's mistake, not a 500). */
function decodeCursor(c: string, by: "date" | "size" | "name"): [string | number, string] {
  let v: unknown = null;
  try { v = JSON.parse(Buffer.from(c, "base64url").toString()); } catch { /* checked below */ }
  if (Array.isArray(v) && v.length === 2 && typeof v[1] === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v[1])) {
    const [key, id] = v as [unknown, string];
    if (by === "size" && typeof key === "number" && Number.isSafeInteger(key) && key >= 0) return [key, id];
    if (by === "name" && typeof key === "string" && key.length <= 1000) return [key, id];
    // Postgres' text form of a timestamptz ("2026-12-01 10:00:00.123+00") or ISO 8601.
    if (by === "date" && typeof key === "string" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}(:?\d{2})?)?$/.test(key) && !Number.isNaN(Date.parse(key.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00")))) return [key, id];
  }
  throw new AppError("invalid_input", "This list's position marker isn't valid. Load the list again.");
}

/** Folders whose files aren't listed: Drafts, Outbox, templates, and Spam and Trash unless asked for, with their subfolders. */
function hiddenFolders(folders: { id: string; kind: string; parent_id: string | null }[], all: boolean): string[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const hiddenKinds = all ? ["drafts", "outbox", "templates"] : ["drafts", "outbox", "templates", "spam", "trash"];
  return folders.filter((f) => {
    let cur: typeof f | undefined = f;
    for (let depth = 0; cur && depth < 50; depth++) {
      if (hiddenKinds.includes(cur.kind)) return true;
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
    return false;
  }).map((f) => f.id);
}

export async function listAttachmentFiles(mailboxId: string, q: AttachmentFilesQuery): Promise<{ items: AttachmentFile[]; nextCursor: string | null }> {
  const db = getDb();
  const folderRows = (await db.execute<{ id: string; kind: string; parent_id: string | null }>(sql`select id, kind, parent_id from folders where mailbox_id = ${mailboxId}`)).rows;
  const hidden = hiddenFolders(folderRows, q.all);

  const where: SQL[] = [sql`a.mailbox_id = ${mailboxId}`, sql`a.is_inline = false`, sql`m.mailbox_id = ${mailboxId}`];
  if (hidden.length) where.push(sql`m.folder_id not in (${sql.join(hidden.map((id) => sql`${id}::uuid`), sql`, `)})`);
  if (q.kind) where.push(sql`${KIND_SQL} = ${q.kind}`);
  const term = q.q?.trim();
  if (term) {
    // % and _ typed in the search box are literal characters, not wildcards.
    const like = `%${term.replace(/[%_\\]/g, (ch) => `\\${ch}`)}%`;
    where.push(sql`(a.filename ilike ${like} or m.from_address::text ilike ${like} or coalesce(m.from_name, '') ilike ${like})`);
  }

  const [by, dir] = q.sort.split("_") as ["date" | "size" | "name", "asc" | "desc"];
  const col = by === "size" ? sql`a.size_bytes` : by === "name" ? sql`lower(a.filename)` : sql`m.received_at`;
  const cursor = q.cursor ? decodeCursor(q.cursor, by) : null;
  if (cursor) {
    const v = by === "size" ? sql`${Number(cursor[0])}::int` : by === "name" ? sql`${String(cursor[0])}::text` : sql`${String(cursor[0])}::timestamptz`;
    where.push(dir === "asc" ? sql`(${col}, a.id) > (${v}, ${cursor[1]}::uuid)` : sql`(${col}, a.id) < (${v}, ${cursor[1]}::uuid)`);
  }
  const order = dir === "asc" ? sql`asc` : sql`desc`;

  const { rows } = await db.execute<Record<string, unknown>>(sql`
    select a.id, a.filename, a.content_type, a.size_bytes, a.scan_status, ${KIND_SQL} as kind,
      m.id as message_id, m.conversation_id, m.folder_id, m.subject, m.from_address, m.from_name, m.received_at, m.received_at::text as date_key, lower(a.filename) as name_key
    from attachments a join messages m on m.id = a.message_id
    where ${sql.join(where, sql` and `)}
    order by ${col} ${order}, a.id ${order}
    limit ${q.limit + 1}`);
  const page = rows.slice(0, q.limit);
  const items: AttachmentFile[] = page.map((r) => ({
    id: r.id as string, filename: r.filename as string, contentType: r.content_type as string, sizeBytes: Number(r.size_bytes),
    kind: r.kind as FileKind, scanStatus: r.scan_status as string, messageId: r.message_id as string,
    conversationId: (r.conversation_id as string | null) ?? null, folderId: r.folder_id as string, subject: r.subject as string,
    fromAddress: (r.from_address as string | null) ?? null, fromName: (r.from_name as string | null) ?? null,
    receivedAt: new Date(r.received_at as string).toISOString(),
  }));
  const last = page[page.length - 1];
  const nextCursor = rows.length > q.limit && last
    ? encodeCursor(by === "size" ? Number(last.size_bytes) : by === "name" ? (last.name_key as string) : (last.date_key as string), last.id as string)
    : null;
  return { items, nextCursor };
}
