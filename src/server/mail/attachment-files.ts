/**
 * The attachments browser: every file in a mailbox (not messages), with its message's sender, date and subject.
 * Filter by kind of file (src/lib/file-kinds.ts), search by file name or sender, sort by date, size or name,
 * paged with a keyset cursor. Inline images (pictures in a message's body) aren't files and are left out, and so
 * are Drafts, Outbox and templates; Spam and Trash are left out unless asked for. The caller has checked access
 * (requireMailbox read).
 */
import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../db";
import { FILE_KINDS, fileKindSql, type FileKind } from "../../lib/file-kinds";
import { queryBool } from "./mailbox-service";
import { templateFolderIds } from "../org/provisioning";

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
function decodeCursor(c: string): [string | number, string] | null {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString()) as unknown;
    if (Array.isArray(v) && v.length === 2 && (typeof v[0] === "string" || typeof v[0] === "number") && typeof v[1] === "string" && /^[0-9a-f-]{36}$/i.test(v[1])) return [v[0], v[1]];
  } catch { /* fallthrough */ }
  return null;
}

export async function listAttachmentFiles(mailboxId: string, q: AttachmentFilesQuery): Promise<{ items: AttachmentFile[]; nextCursor: string | null }> {
  const db = getDb();
  const folderRows = (await db.execute<{ id: string; kind: string; parent_id: string | null }>(sql`select id, kind, parent_id from folders where mailbox_id = ${mailboxId}`)).rows;
  const templates = templateFolderIds(folderRows.map((f) => ({ id: f.id, kind: f.kind, parentId: f.parent_id })));
  const hidden = folderRows.filter((f) => ["drafts", "outbox"].includes(f.kind) || (!q.all && ["spam", "trash"].includes(f.kind)) || templates.has(f.id)).map((f) => f.id);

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
  const cursor = q.cursor ? decodeCursor(q.cursor) : null;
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
