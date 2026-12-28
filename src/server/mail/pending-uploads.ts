/**
 * Uploaded files that aren't in a message yet: attachment rows with no message (the composer's uploads, JMAP
 * uploads, copies made for forwarding or from a template). They don't count against the mailbox's storage until
 * a draft or a sent message takes them, so:
 *
 * - a mailbox may hold at most MAX_PENDING_UPLOAD_BYTES of them, and never more than its free space
 *   (assertUploadRoom, before a new upload is stored);
 * - ones left behind for a day (a composer closed without saving) are deleted by maintenance (pruneUnattachedUploads).
 *   Files kept for an unfinished mail merge stay, and so do files on calendar events (apps/event-attachments.ts).
 */
import { sql } from "drizzle-orm";
import { getDb } from "../db";
import { AppError } from "../platform/errors";
import { releaseBlobs } from "../platform/blob-gc";

export const MAX_PENDING_UPLOAD_BYTES = 1024 * 1024 * 1024;
export const UPLOAD_ROOM_MESSAGE = "There isn't room for this file: attachments you uploaded but haven't sent yet use up this mailbox's free space. Send or delete drafts with attachments, or free up space.";

/** Refuses an upload of `size` bytes when the mailbox's unsent uploads would pass min(1 GB, free space). */
export async function assertUploadRoom(mailboxId: string, size: number) {
  const { rows } = await getDb().execute<{ quota: string; used: string; pending: string }>(sql`
    select mb.quota_bytes as quota, mb.used_bytes as used,
      coalesce((select sum(a.size_bytes) from attachments a where a.mailbox_id = mb.id and a.message_id is null), 0) as pending
    from mailboxes mb where mb.id = ${mailboxId}`);
  const r = rows[0];
  if (!r) return;
  const free = Math.max(0, Number(r.quota) - Number(r.used));
  if (Number(r.pending) + size > Math.min(MAX_PENDING_UPLOAD_BYTES, free)) throw new AppError("quota_exceeded", UPLOAD_ROOM_MESSAGE);
}

/** Maintenance: uploads not in any message after `hours` (default a day) are deleted, with their stored files when unused. */
export async function pruneUnattachedUploads(hours = 24): Promise<number> {
  const { rows } = await getDb().execute<{ blob_key: string }>(sql`
    delete from attachments a
    where a.message_id is null and a.created_at < now() - make_interval(hours => ${hours})
      and not exists (select 1 from mail_merges mm where mm.status not in ('done', 'cancelled') and mm.attachment_ids ? a.id::text)
      and not exists (select 1 from event_attachments ea where ea.attachment_id = a.id)
    returning a.blob_key`);
  await releaseBlobs(rows.map((r) => r.blob_key));
  return rows.length;
}
