/**
 * Live updates for folders shared with someone (Settings: folder sharing). A recipient can't receive the
 * owner's mailbox events (they carry subjects and ids from every folder), so each event stream keeps a
 * watcher: when the owner's mailbox changes, it looks at each shared folder's IMAP HIGHESTMODSEQ, which
 * moves on every change inside the folder (new mail, read/flag changes, tags, mail leaving it), and
 * reports only "share X changed" when that number moved. Nothing about other folders gets through.
 */
import { and, eq, isNull } from "drizzle-orm";
import { getDb, schema } from "../db";
import { highestModseq } from "../access/imap-store";
import type { StampedEvent } from "../platform/realtime";

type Share = { shareId: string; folderId: string };

export interface ShareWatcher {
  ready: Promise<void>;
  onEvent(ev: StampedEvent): void;
  refresh(): Promise<void>;
  close(): void;
}

export function watchFolderShares(userId: string, emit: (shareId: string, modseq: number) => void, debounceMs = 300): ShareWatcher {
  let byMailbox = new Map<string, Share[]>();
  const seen = new Map<string, number>();
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  async function refresh() {
    const rows = await getDb().select({ shareId: schema.folderShares.id, folderId: schema.folderShares.folderId, mailboxId: schema.folders.mailboxId })
      .from(schema.folderShares).innerJoin(schema.folders, eq(schema.folders.id, schema.folderShares.folderId))
      .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.folders.mailboxId))
      .where(and(eq(schema.folderShares.userId, userId), isNull(schema.mailboxes.disabledAt)));
    const next = new Map<string, Share[]>();
    for (const r of rows) next.set(r.mailboxId, [...(next.get(r.mailboxId) ?? []), { shareId: r.shareId, folderId: r.folderId }]);
    // A share seen for the first time gets a baseline, so only later changes are reported.
    for (const r of rows) if (!seen.has(r.shareId)) seen.set(r.shareId, await highestModseq(r.folderId));
    for (const id of [...seen.keys()]) if (!rows.some((r) => r.shareId === id)) seen.delete(id);
    byMailbox = next;
  }

  async function flush() {
    const mailboxes = [...pending];
    pending.clear();
    for (const mb of mailboxes) {
      for (const s of byMailbox.get(mb) ?? []) {
        const h = await highestModseq(s.folderId);
        if (closed) return;
        if (seen.get(s.shareId) !== h) { seen.set(s.shareId, h); emit(s.shareId, h); }
      }
    }
  }

  return {
    ready: refresh(),
    refresh,
    onEvent(ev) {
      if (closed || !("mailboxId" in ev) || !byMailbox.has(ev.mailboxId)) return;
      pending.add(ev.mailboxId);
      clearTimeout(timer);
      timer = setTimeout(() => void flush().catch((e: unknown) => console.error("[events] shared folder check failed", e)), debounceMs);
    },
    close() { closed = true; clearTimeout(timer); },
  };
}
