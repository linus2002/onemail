/**
 * Data layer for the IMAP server. Folder paths map onto Relaymail folders:
 *   INBOX, Sent, Drafts, Trash, Spam, Archive, custom folders ("Work/Clients")
 *   Shared/<shared mailbox>/…   for shared mailboxes the person can open
 * Outbox and Snoozed are internal and hidden. Permissions come from
 * mailbox_access (read-only members can't change anything). UIDs come from
 * the messages.imap_uid trigger; every change publishes the same realtime
 * events as the web app, so both stay in sync.
 */
import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { publish } from "../platform/realtime";
import { blobStore } from "../platform/storage";
import { folderByKind } from "../org/provisioning";
import { ingestRaw } from "../mail/ingest";
import { buildMime } from "../mail/compose-service";
import { assertDeletable, protectionFor } from "../mail/retention";
import { listAccessibleMailboxes } from "../auth/authz";
import { decodeMUtf7, encodeMUtf7 } from "./mime";

const M = schema.messages, F = schema.folders;
export const DELIM = "/";
const HIDDEN = new Set(["outbox", "snoozed"]);
const SPECIAL: Record<string, string> = { sent: "\\Sent", drafts: "\\Drafts", trash: "\\Trash", spam: "\\Junk", archive: "\\Archive" };
const NAMES: Record<string, string> = { inbox: "INBOX", sent: "Sent", drafts: "Drafts", trash: "Trash", spam: "Spam", archive: "Archive", templates: "Templates" };

export type Box = {
  path: string; mailboxId: string; folderId: string | null; kind: string | null; specialUse: string | null;
  readOnly: boolean; canSend: boolean; subscribed: boolean; hasChildren: boolean; uidValidity: number; uidNext: number;
};
export type Snap = { uid: number; id: string; seen: boolean; answered: boolean; flagged: boolean; deleted: boolean };

/** All folders the person can see, as IMAP paths (already modified-UTF-7 encoded). */
export async function listBoxes(userId: string): Promise<Box[]> {
  const db = getDb();
  const out: Box[] = [];
  for (const mb of await listAccessibleMailboxes(userId)) {
    const own = mb.permission === "owner";
    const root = own ? "" : `Shared${DELIM}${encodeMUtf7(mb.displayName.replace(/\//g, "-"))}`;
    const readOnly = mb.permission === "read";
    const canSend = mb.permission === "owner" || mb.permission === "delegate";
    if (!own) out.push(container(root, mb.id));
    const rows = (await db.select().from(F).where(eq(F.mailboxId, mb.id)).orderBy(asc(F.position), asc(F.name))).filter((f) => !HIDDEN.has(f.kind));
    const byId = new Map(rows.map((f) => [f.id, f]));
    const name = (f: (typeof rows)[number]) => (f.kind !== "custom" ? NAMES[f.kind] ?? f.name : encodeMUtf7(f.name));
    const pathOf = (f: (typeof rows)[number]): string => {
      const parts: string[] = [];
      for (let cur: (typeof rows)[number] | undefined = f, guard = 0; cur && guard < 50; cur = cur.parentId ? byId.get(cur.parentId) : undefined, guard++) parts.unshift(name(cur));
      return parts.join(DELIM);
    };
    for (const f of rows) {
      const p = pathOf(f);
      out.push({
        path: own ? p : `${root}${DELIM}${p}`, mailboxId: mb.id, folderId: f.id, kind: f.kind, specialUse: own ? SPECIAL[f.kind] ?? null : null,
        readOnly, canSend, subscribed: f.subscribed, hasChildren: rows.some((c) => c.parentId === f.id), uidValidity: f.uidValidity, uidNext: f.uidNext,
      });
    }
  }
  if (out.some((b) => b.path.startsWith(`Shared${DELIM}`))) out.push(container("Shared", ""));
  // Two shared mailboxes with the same name would collide: keep the first.
  const seen = new Set<string>();
  return out.filter((b) => (seen.has(b.path.toUpperCase()) ? false : (seen.add(b.path.toUpperCase()), true)));
}

/** A path that only groups other folders (\Noselect). */
const container = (path: string, mailboxId: string): Box => ({ path, mailboxId, folderId: null, kind: null, specialUse: null, readOnly: true, canSend: false, subscribed: true, hasChildren: true, uidValidity: 0, uidNext: 0 });

export const samePath = (a: string, b: string) => (a.toUpperCase() === "INBOX" || b.toUpperCase() === "INBOX" ? a.toUpperCase() === b.toUpperCase() : a === b);

export async function findBox(userId: string, path: string): Promise<Box | null> {
  const clean = path.replace(/\/+$/, "");
  return (await listBoxes(userId)).find((b) => samePath(b.path, clean)) ?? null;
}

/** Re-read a box's counters (UIDNEXT changes as mail arrives). */
export async function refreshBox(box: Box): Promise<Box> {
  if (!box.folderId) return box;
  const f = await getDb().query.folders.findFirst({ where: eq(F.id, box.folderId) });
  return f ? { ...box, uidNext: f.uidNext, uidValidity: f.uidValidity } : box;
}

export async function snapshot(folderId: string): Promise<Snap[]> {
  const rows = await getDb().select({ uid: M.imapUid, id: M.id, seen: M.isRead, answered: M.isAnswered, flag: M.flag, deleted: M.imapDeleted })
    .from(M).where(and(eq(M.folderId, folderId), sql`${M.imapUid} is not null`)).orderBy(asc(M.imapUid));
  return rows.map((r) => ({ uid: r.uid!, id: r.id, seen: r.seen, answered: r.answered, flagged: r.flag !== "none", deleted: r.deleted }));
}

export async function status(box: Box) {
  if (!box.folderId) throw new AppError("invalid_input", "That folder can't be selected");
  const [r] = await getDb().select({ n: sql<number>`count(*)::int`, unseen: sql<number>`count(*) filter (where not ${M.isRead})::int` }).from(M).where(eq(M.folderId, box.folderId));
  const fresh = await refreshBox(box);
  return { messages: r?.n ?? 0, unseen: r?.unseen ?? 0, uidNext: fresh.uidNext, uidValidity: fresh.uidValidity };
}

export type MsgRow = { id: string; uid: number; mailboxId: string; rawBlobKey: string | null; sizeBytes: number; receivedAt: Date; seen: boolean; answered: boolean; flagged: boolean; deleted: boolean };
export async function messageRows(folderId: string, uids: number[]): Promise<MsgRow[]> {
  if (!uids.length) return [];
  const rows = await getDb().select({ id: M.id, uid: M.imapUid, mailboxId: M.mailboxId, rawBlobKey: M.rawBlobKey, sizeBytes: M.sizeBytes, receivedAt: M.receivedAt, seen: M.isRead, answered: M.isAnswered, flag: M.flag, deleted: M.imapDeleted })
    .from(M).where(and(eq(M.folderId, folderId), inArray(M.imapUid, uids))).orderBy(asc(M.imapUid));
  return rows.map((r) => ({ ...r, uid: r.uid!, flagged: r.flag !== "none" }));
}

/** The message as RFC 5322 bytes. Drafts written in the web app have no stored copy, so one is built. */
export async function rawOf(row: { id: string; rawBlobKey: string | null }): Promise<Buffer> {
  if (row.rawBlobKey) return blobStore().get(row.rawBlobKey);
  return (await buildMime(row.id)).raw;
}

function assertWritable(box: Box) {
  if (box.readOnly) throw new AppError("forbidden", "You have read-only access to this mailbox");
  if (!box.folderId) throw new AppError("invalid_input", "That folder can't hold messages");
}

// ---------------------------------------------------------------- flags
export type FlagName = "\\Seen" | "\\Answered" | "\\Flagged" | "\\Deleted" | "\\Draft";
export async function storeFlags(box: Box, uids: number[], mode: "add" | "remove" | "set", flags: string[]) {
  assertWritable(box);
  if (!uids.length) return;
  const has = (f: string) => flags.some((x) => x.toLowerCase() === f.toLowerCase());
  const set: Partial<typeof M.$inferInsert> = {};
  const apply = (f: FlagName, col: "isRead" | "isAnswered" | "imapDeleted") => {
    if (mode === "set") (set as Record<string, unknown>)[col] = has(f);
    else if (has(f)) (set as Record<string, unknown>)[col] = mode === "add";
  };
  apply("\\Seen", "isRead"); apply("\\Answered", "isAnswered"); apply("\\Deleted", "imapDeleted");
  if (mode === "set" || has("\\Flagged")) set.flag = (mode === "remove" ? false : has("\\Flagged")) ? "important" : "none";
  const where = and(eq(M.folderId, box.folderId!), inArray(M.imapUid, uids));
  if (set.flag === "important") {
    // Adding \Flagged keeps an existing Relaymail flag colour.
    const { flag: _f, ...rest } = set;
    if (Object.keys(rest).length) await getDb().update(M).set(rest).where(where);
    await getDb().update(M).set({ flag: "important" }).where(and(where, eq(M.flag, "none")));
  } else if (Object.keys(set).length) await getDb().update(M).set(set).where(where);
  await publish({ type: "mail.changed", mailboxId: box.mailboxId });
}

// ---------------------------------------------------------------- copy / move / expunge
async function quotaCheck(mailboxId: string, extra: number) {
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  if (mb && mb.usedBytes + extra > mb.quotaBytes) throw new AppError("quota_exceeded", "The mailbox is full");
}

/** Copies keep their flags. Returns [sourceUid, newUid] pairs (for COPYUID). */
export async function copyMessages(src: Box, uids: number[], dst: Box): Promise<[number, number][]> {
  assertWritable(dst);
  if (!src.folderId || !uids.length) return [];
  const db = getDb();
  const rows = await db.select().from(M).where(and(eq(M.folderId, src.folderId), inArray(M.imapUid, uids))).orderBy(asc(M.imapUid));
  await quotaCheck(dst.mailboxId, rows.reduce((s, r) => s + r.sizeBytes, 0));
  const pairs: [number, number][] = [];
  await db.transaction(async (tx) => {
    for (const row of rows) {
      const { id: oldId, searchVector: _sv, createdAt: _c, imapUid: oldUid, ...copy } = row;
      const cross = dst.mailboxId !== row.mailboxId;
      const [ins] = await tx.insert(M).values({ ...copy, mailboxId: dst.mailboxId, folderId: dst.folderId!, conversationId: cross ? null : copy.conversationId, imapDeleted: false,
        trashedAt: dst.kind === "trash" ? new Date() : null, trashedFromFolderId: null, snoozedUntil: null, snoozeReturnFolderId: null }).returning({ id: M.id, uid: M.imapUid });
      const atts = await tx.select().from(schema.attachments).where(eq(schema.attachments.messageId, oldId));
      if (atts.length) await tx.insert(schema.attachments).values(atts.map(({ id: _i, createdAt: _ca, ...a }) => ({ ...a, messageId: ins!.id, mailboxId: dst.mailboxId })));
      pairs.push([oldUid!, ins!.uid!]);
    }
    await tx.update(schema.mailboxes).set({ usedBytes: sql`${schema.mailboxes.usedBytes} + ${rows.reduce((s, r) => s + r.sizeBytes, 0)}` }).where(eq(schema.mailboxes.id, dst.mailboxId));
  });
  await publish({ type: "mail.changed", mailboxId: dst.mailboxId });
  return pairs;
}

/** Moving inside one mailbox keeps the message (new UID via trigger); across mailboxes it's a copy plus removal. */
export async function moveMessages(src: Box, uids: number[], dst: Box, userId: string): Promise<[number, number][]> {
  assertWritable(src); assertWritable(dst);
  if (!uids.length) return [];
  if (src.mailboxId !== dst.mailboxId) {
    const pairs = await copyMessages(src, uids, dst);
    await removeMessages(src, pairs.map(([u]) => u), userId);
    return pairs;
  }
  const db = getDb();
  const rows = await db.select({ id: M.id, uid: M.imapUid, folderId: M.folderId }).from(M).where(and(eq(M.folderId, src.folderId!), inArray(M.imapUid, uids))).orderBy(asc(M.imapUid));
  const pairs: [number, number][] = [];
  await db.transaction(async (tx) => {
    for (const r of rows) {
      const trash = dst.kind === "trash";
      const [u] = await tx.update(M).set({ folderId: dst.folderId!, trashedAt: trash ? new Date() : null, trashedFromFolderId: trash ? r.folderId : null, snoozedUntil: null, snoozeReturnFolderId: null })
        .where(eq(M.id, r.id)).returning({ uid: M.imapUid });
      pairs.push([r.uid!, u!.uid!]);
    }
  });
  await publish({ type: "mail.changed", mailboxId: src.mailboxId });
  return pairs;
}

/**
 * Remove messages from a folder (EXPUNGE). In Trash/Spam this permanently
 * deletes, honouring the minimum retention period and legal holds. Elsewhere
 * the message goes to Trash, unless the app already put a copy there (as
 * Outlook does), in which case the original is removed. Returns the UIDs that
 * left the folder.
 */
export async function removeMessages(box: Box, uids: number[], userId: string): Promise<number[]> {
  assertWritable(box);
  if (!uids.length) return [];
  const db = getDb();
  const rows = await db.select({ id: M.id, uid: M.imapUid, receivedAt: M.receivedAt, sizeBytes: M.sizeBytes, messageIdHeader: M.messageIdHeader })
    .from(M).where(and(eq(M.folderId, box.folderId!), inArray(M.imapUid, uids)));
  if (!rows.length) return [];
  const protection = await protectionFor(box.mailboxId);
  const deletable = (r: (typeof rows)[number]) => { try { assertDeletable(protection, [r.receivedAt]); return true; } catch { return false; } };
  const trash = await folderByKind(db, box.mailboxId, "trash");
  const hardDelete: typeof rows = [], toTrash: typeof rows = [];
  if (box.kind === "trash" || box.kind === "spam") {
    for (const r of rows) if (deletable(r)) hardDelete.push(r);
    // Protected mail stays; clear \Deleted so the app doesn't keep trying.
    const kept = rows.filter((r) => !hardDelete.includes(r)).map((r) => r.id);
    if (kept.length) await db.update(M).set({ imapDeleted: false }).where(inArray(M.id, kept));
  } else {
    const ids = rows.map((r) => r.messageIdHeader).filter((x): x is string => Boolean(x));
    const inTrash = new Set(ids.length ? (await db.select({ h: M.messageIdHeader }).from(M).where(and(eq(M.folderId, trash.id), inArray(M.messageIdHeader, ids)))).map((r) => r.h) : []);
    for (const r of rows) (r.messageIdHeader && inTrash.has(r.messageIdHeader) && deletable(r) ? hardDelete : toTrash).push(r);
  }
  await db.transaction(async (tx) => {
    if (toTrash.length) for (const r of toTrash) await tx.update(M).set({ folderId: trash.id, trashedAt: new Date(), trashedFromFolderId: box.folderId }).where(eq(M.id, r.id));
    if (hardDelete.length) {
      await tx.delete(M).where(inArray(M.id, hardDelete.map((r) => r.id)));
      await tx.update(schema.mailboxes).set({ usedBytes: sql`greatest(0, ${schema.mailboxes.usedBytes} - ${hardDelete.reduce((s, r) => s + r.sizeBytes, 0)})` }).where(eq(schema.mailboxes.id, box.mailboxId));
      await audit({ actorUserId: userId, action: "mail.delete_forever", targetType: "mailbox", targetId: box.mailboxId, meta: { count: hardDelete.length, via: "imap" } }, tx);
    }
  });
  await publish({ type: "mail.changed", mailboxId: box.mailboxId });
  return [...toTrash, ...hardDelete].map((r) => r.uid!);
}

// ---------------------------------------------------------------- append
export async function appendMessage(box: Box, raw: Buffer, flags: string[], date: Date | null): Promise<number | null> {
  assertWritable(box);
  const has = (f: string) => flags.some((x) => x.toLowerCase() === f.toLowerCase());
  const outbound = box.kind === "sent" || box.kind === "drafts";
  const [r] = await ingestRaw(raw, { mailFrom: "", rcptTo: [] }, {
    importToFolderId: box.folderId!, importMailboxId: box.mailboxId,
    importMeta: { receivedAt: date ?? undefined, isRead: has("\\Seen") || outbound, flagged: has("\\Flagged"), answered: has("\\Answered"), direction: outbound ? "outbound" : "inbound" },
  });
  if (r?.status === "over_quota") throw new AppError("quota_exceeded", "The mailbox is full");
  if (!r?.messageId) return null;
  // A duplicate (e.g. the Sent copy our SMTP server already filed) returns the existing message.
  const row = await getDb().query.messages.findFirst({ where: and(eq(M.id, r.messageId), eq(M.folderId, box.folderId!)), columns: { imapUid: true } });
  return row?.imapUid ?? null;
}

// ---------------------------------------------------------------- folders
async function parentFor(userId: string, path: string): Promise<{ mailboxId: string; parentId: string | null; name: string; readOnly: boolean }> {
  const parts = path.replace(/\/+$/, "").split(DELIM);
  const name = decodeMUtf7(parts.pop()!);
  if (!name.trim()) throw new AppError("invalid_input", "Folder name is required");
  const boxes = await listBoxes(userId);
  if (!parts.length) {
    const own = boxes.find((b) => b.folderId && b.kind === "inbox" && !b.path.startsWith("Shared"));
    if (!own) throw new AppError("not_found", "Mailbox not found");
    return { mailboxId: own.mailboxId, parentId: null, name, readOnly: false };
  }
  const parentPath = parts.join(DELIM);
  const parent = boxes.find((b) => samePath(b.path, parentPath));
  if (!parent) throw new AppError("not_found", "The parent folder doesn't exist");
  // Shared/<name>/X → a top-level folder of that shared mailbox.
  return { mailboxId: parent.mailboxId, parentId: parent.folderId && parent.kind !== "inbox" ? parent.folderId : null, name, readOnly: parent.readOnly };
}

export async function createFolder(userId: string, path: string) {
  const p = await parentFor(userId, path);
  if (p.readOnly) throw new AppError("forbidden", "You have read-only access to this mailbox");
  const { createFolder: create } = await import("../mail/mailbox-service");
  await create(p.mailboxId, p.name, p.parentId);
}

export async function deleteFolder(userId: string, box: Box) {
  if (!box.folderId || box.kind !== "custom") throw new AppError("invalid_input", "This folder can't be deleted");
  assertWritable(box);
  const { deleteFolder: del } = await import("../mail/mailbox-service");
  await del(box.mailboxId, box.folderId); // its messages move to Trash
}

export async function renameFolder(userId: string, box: Box, newPath: string) {
  if (!box.folderId || box.kind !== "custom") throw new AppError("invalid_input", "This folder can't be renamed");
  assertWritable(box);
  const p = await parentFor(userId, newPath);
  if (p.mailboxId !== box.mailboxId) throw new AppError("invalid_input", "Folders can't be moved to another mailbox");
  const { updateFolder } = await import("../mail/mailbox-service");
  await updateFolder(box.mailboxId, box.folderId, { name: p.name, parentId: p.parentId });
}

export async function setSubscribed(box: Box, subscribed: boolean) {
  if (box.folderId) await getDb().update(F).set({ subscribed }).where(eq(F.id, box.folderId));
}

// ---------------------------------------------------------------- search
export type Crit =
  | { k: "all" } | { k: "none" } | { k: "uids"; uids: number[] }
  | { k: "flag"; flag: "seen" | "answered" | "flagged" | "deleted" | "draft"; not: boolean }
  | { k: "text"; field: "from" | "to" | "cc" | "bcc" | "subject" | "body" | "text"; value: string }
  | { k: "header"; name: string; value: string }
  | { k: "date"; which: "internal" | "sent"; op: "before" | "on" | "since"; date: Date }
  | { k: "size"; op: "larger" | "smaller"; n: number }
  | { k: "not"; c: Crit } | { k: "or"; a: Crit; b: Crit } | { k: "and"; cs: Crit[] };

const like = (v: string) => `%${v.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
function toSql(c: Crit, kind: string | null): SQL {
  switch (c.k) {
    case "all": return sql`true`;
    case "none": return sql`false`;
    case "uids": return c.uids.length ? inArray(M.imapUid, c.uids) : sql`false`;
    case "flag": {
      const base = c.flag === "seen" ? sql`${M.isRead}` : c.flag === "answered" ? sql`${M.isAnswered}` : c.flag === "flagged" ? sql`${M.flag} <> 'none'` : c.flag === "deleted" ? sql`${M.imapDeleted}` : kind === "drafts" ? sql`true` : sql`false`;
      return c.not ? sql`not (${base})` : base;
    }
    case "text": {
      const v = like(c.value);
      if (c.field === "from") return sql`(${M.fromAddress}::text ilike ${v} or coalesce(${M.fromName}, '') ilike ${v})`;
      if (c.field === "to" || c.field === "cc" || c.field === "bcc") return sql`${c.field === "to" ? M.toList : c.field === "cc" ? M.ccList : M.bccList}::text ilike ${v}`;
      if (c.field === "subject") return sql`${M.subject} ilike ${v}`;
      if (c.field === "body") return sql`coalesce(${M.textBody}, '') ilike ${v}`;
      return sql`(${M.subject} ilike ${v} or coalesce(${M.textBody}, '') ilike ${v} or ${M.fromAddress}::text ilike ${v} or ${M.toList}::text ilike ${v} or ${M.ccList}::text ilike ${v})`;
    }
    case "header": {
      if (c.name.toLowerCase() === "message-id") return sql`coalesce(${M.messageIdHeader}, '') ilike ${like(c.value.replace(/^<|>$/g, ""))}`;
      return sql`exists (select 1 from jsonb_array_elements(coalesce(${M.headers}, '[]'::jsonb)) h where lower(h->>0) = ${c.name.toLowerCase()} and h->>1 ilike ${like(c.value)})`;
    }
    case "date": {
      const col = c.which === "internal" ? sql`${M.receivedAt}` : sql`coalesce(${M.sentAt}, ${M.receivedAt})`;
      const day = c.date.toISOString().slice(0, 10);
      return c.op === "before" ? sql`${col}::date < ${day}::date` : c.op === "since" ? sql`${col}::date >= ${day}::date` : sql`${col}::date = ${day}::date`;
    }
    case "size": return c.op === "larger" ? sql`${M.sizeBytes} > ${c.n}` : sql`${M.sizeBytes} < ${c.n}`;
    case "not": return sql`not (${toSql(c.c, kind)})`;
    case "or": return sql`((${toSql(c.a, kind)}) or (${toSql(c.b, kind)}))`;
    case "and": return c.cs.length ? sql.join(c.cs.map((x) => sql`(${toSql(x, kind)})`), sql` and `) : sql`true`;
  }
}

export async function searchUids(box: Box, crit: Crit): Promise<number[]> {
  if (!box.folderId) return [];
  const rows = await getDb().select({ uid: M.imapUid }).from(M).where(and(eq(M.folderId, box.folderId), sql`${M.imapUid} is not null`, toSql(crit, box.kind))).orderBy(asc(M.imapUid));
  return rows.map((r) => r.uid!);
}

/** POP: the Inbox of the person's own mailbox. */
export async function popMessages(mailboxId: string) {
  const db = getDb();
  const inbox = await folderByKind(db, mailboxId, "inbox");
  const rows = await db.select({ id: M.id, rawBlobKey: M.rawBlobKey, sizeBytes: M.sizeBytes }).from(M).where(and(eq(M.folderId, inbox.id), isNull(M.snoozedUntil))).orderBy(asc(M.imapUid));
  return { inbox, rows };
}
