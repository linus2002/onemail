/**
 * Mailbox operations: folder tree and counts, message listing (keyset
 * pagination, conversation grouping, views), message detail, bulk actions with
 * undo data, folders and tags management, and search on persisted data.
 * Callers must have authorized the mailbox via requireMailbox() first.
 */
import { orgSpam } from "./policy";
import { rewriteLinks } from "./safe-links";
import { checkReceived, type SenderCheck } from "./sender-check";
import { queueTraining } from "./spam-learning";
import { unsubscribeInfo } from "./unsubscribe";
import { reminderFor } from "./reply-reminders";
import { isMuted } from "./mute";
import { and, asc, eq, inArray, isNotNull, ne, sql, type SQL, isNull } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type Tx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { enqueue } from "../platform/jobs";
import { audit } from "../platform/audit";
import { folderByKind, templateFolderIds } from "../org/provisioning";
import { highlightTerms, MAX_SEARCH_TERMS, parseSearchQuery, type SearchHighlight, type SearchTerm } from "./search-query";
import { assertDeletable, notProtectedSql, protectionFor } from "./retention";
import { brandLogoFor } from "./bimi";
import { IMPORTANT_LIMIT, importantScore, importantSignals, importantWhere } from "./important";

const m = schema.messages;

// ---------------------------------------------------------------- folders
export async function listFolders(mailboxId: string) {
  const db = getDb();
  const folders = await db.select().from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId)).orderBy(asc(schema.folders.position), asc(schema.folders.name));
  const counts = await db.select({
    folderId: m.folderId,
    total: sql<number>`count(*)::int`,
    unread: sql<number>`count(*) filter (where ${m.isRead} = false)::int`,
  }).from(m).where(and(eq(m.mailboxId, mailboxId), eq(m.isArchived, false))).groupBy(m.folderId);
  const byId = new Map(counts.map((c) => [c.folderId, c]));
  return folders.map((f) => ({
    id: f.id, name: f.name, kind: f.kind, parentId: f.parentId, position: f.position, color: f.color,
    total: byId.get(f.id)?.total ?? 0, unread: byId.get(f.id)?.unread ?? 0,
  }));
}

/** Size on disk and message count of each folder (Settings → Folders), archived messages included. */
export async function folderSizes(mailboxId: string) {
  const rows = await getDb().select({ folderId: m.folderId, total: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${m.sizeBytes}), 0)::float8` })
    .from(m).where(eq(m.mailboxId, mailboxId)).groupBy(m.folderId);
  return rows.map((r) => ({ folderId: r.folderId, total: r.total, bytes: Math.round(r.bytes) }));
}

/**
 * folderSizes for the Settings page: it reads every message of the mailbox, so a mailbox's answer is kept for a
 * short while (and one scan runs at a time per mailbox) rather than rescanned for every open tab and live update.
 */
const SIZES_TTL_MS = 45_000;
const sizesCache = new Map<string, { at: number; value: Promise<Awaited<ReturnType<typeof folderSizes>>> }>();
export function folderSizesCached(mailboxId: string) {
  const now = Date.now();
  const hit = sizesCache.get(mailboxId);
  if (hit && now - hit.at < SIZES_TTL_MS) return hit.value;
  if (sizesCache.size > 500) for (const [k, v] of sizesCache) if (now - v.at >= SIZES_TTL_MS) sizesCache.delete(k);
  const value = folderSizes(mailboxId);
  sizesCache.set(mailboxId, { at: now, value });
  value.catch(() => { if (sizesCache.get(mailboxId)?.value === value) sizesCache.delete(mailboxId); });
  return value;
}

const folderNameSchema = z.string().trim().min(1, "Folder name is required").max(100).refine((s) => !/[/\\]/.test(s), "Folder names cannot contain slashes");

async function assertFolder(tx: Tx | ReturnType<typeof getDb>, mailboxId: string, folderId: string) {
  const f = await tx.query.folders.findFirst({ where: and(eq(schema.folders.id, folderId), eq(schema.folders.mailboxId, mailboxId)) });
  if (!f) throw notFound("Folder");
  return f;
}

export async function createFolder(mailboxId: string, name: string, parentId: string | null) {
  const db = getDb();
  const clean = folderNameSchema.parse(name);
  if (parentId) await assertFolder(db, mailboxId, parentId);
  try {
    const [f] = await db.insert(schema.folders).values({ mailboxId, name: clean, parentId, kind: "custom", position: 1000 }).returning();
    await publish({ type: "folders.changed", mailboxId });
    return f!;
  } catch (e) {
    if (String((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "23505") throw new AppError("conflict", "A folder with this name already exists here");
    throw e;
  }
}

export async function updateFolder(mailboxId: string, folderId: string, patch: { name?: string; parentId?: string | null; color?: string | null; position?: number }) {
  const db = getDb();
  const f = await assertFolder(db, mailboxId, folderId);
  if (f.kind !== "custom" && (patch.name !== undefined || patch.parentId !== undefined)) throw new AppError("invalid_input", "System folders cannot be renamed or moved");
  if (patch.parentId) {
    // Prevent cycles: walk up from the new parent.
    let cursor: string | null = patch.parentId;
    while (cursor) {
      if (cursor === folderId) throw new AppError("invalid_input", "A folder cannot be moved inside itself");
      const parent: { parentId: string | null } = await assertFolder(db, mailboxId, cursor);
      cursor = parent.parentId;
    }
  }
  await db.update(schema.folders).set({
    ...(patch.name !== undefined ? { name: folderNameSchema.parse(patch.name) } : {}),
    ...(patch.parentId !== undefined ? { parentId: patch.parentId } : {}),
    ...(patch.color !== undefined ? { color: patch.color } : {}),
    ...(patch.position !== undefined ? { position: patch.position } : {}),
  }).where(eq(schema.folders.id, folderId));
  await publish({ type: "folders.changed", mailboxId });
}

/** Deleting a custom folder moves its messages (and sub-folders' messages) to Trash. */
export async function deleteFolder(mailboxId: string, folderId: string) {
  const db = getDb();
  await db.transaction(async (tx) => {
    const f = await assertFolder(tx, mailboxId, folderId);
    if (f.kind !== "custom") throw new AppError("invalid_input", "System folders cannot be deleted");
    const all = await tx.select({ id: schema.folders.id, parentId: schema.folders.parentId }).from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId));
    const doomed = new Set([folderId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const x of all) if (x.parentId && doomed.has(x.parentId) && !doomed.has(x.id)) { doomed.add(x.id); grew = true; }
    }
    const trash = await folderByKind(tx, mailboxId, "trash");
    await tx.update(m).set({ folderId: trash.id, trashedAt: new Date(), trashedFromFolderId: null }).where(and(eq(m.mailboxId, mailboxId), inArray(m.folderId, [...doomed])));
    await tx.delete(schema.folders).where(inArray(schema.folders.id, [...doomed]));
  });
  await publish({ type: "folders.changed", mailboxId });
}

// ---------------------------------------------------------------- listing
/** A boolean from a query string: "true"/"1"/"on" are true, "false"/"0"/"off"/"" are false. */
export const queryBool = z.union([z.boolean(), z.enum(["true", "false", "1", "0", "on", "off", ""])])
  .transform((v) => v === true || v === "true" || v === "1" || v === "on");

export const listQuerySchema = z.object({
  folderId: z.string().uuid().optional(),
  view: z.enum(["folder", "unread", "flagged", "archived", "attachments", "tag", "all", "newsletters", "notifications", "important"]).default("folder"),
  flag: z.enum(["info", "important", "followup"]).optional(),
  tagId: z.string().uuid().optional(),
  q: z.string().max(500).optional(),
  // Query strings arrive as text: z.coerce.boolean() would turn "false" into true.
  conversation: queryBool.default(true),
  sort: z.enum(["date_desc", "date_asc", "size_desc", "size_asc"]).default("date_desc"),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Shared mailboxes: only mail assigned to the viewer, or not assigned to anyone; open = not handled yet. */
  assignee: z.enum(["me", "none"]).optional(),
  open: queryBool.optional(),
});
export type ListQuery = z.infer<typeof listQuerySchema>;

export interface ListItem {
  id: string;
  conversationId: string | null;
  threadCount: number;
  folderId: string;
  subject: string;
  fromAddress: string | null;
  fromName: string | null;
  toList: { name?: string; address: string }[];
  snippet: string;
  receivedAt: string;
  isRead: boolean;
  flag: string;
  priority: string;
  hasAttachments: boolean;
  sizeBytes: number;
  isArchived: boolean;
  snoozedUntil: string | null;
  tagIds: string[];
  /** Shared mailboxes: who it's assigned to, and whether it's been handled. */
  assignedUserId: string | null;
  handled: boolean;
  /** Outbox: when it is due to go. */
  scheduledSendAt?: string | null;
}

function encodeCursor(v: string | number, id: string) {
  return Buffer.from(JSON.stringify([v, id])).toString("base64url");
}
export const SEARCH_TIMEOUT_MS = 10_000;
export const SEARCH_TOO_SLOW = "The search took too long. Narrow it down: add a sender, a date or a folder.";
/** Keep the number in step with MAX_SEARCH_TERMS (a fixed text, so the interface has its translation). */
export const TOO_MANY_SEARCH_TERMS = "Use at most 10 search terms. Remove some and try again.";
/** Postgres "query_canceled" (statement_timeout), wherever the driver put the code. */
const isQueryCancelled = (e: unknown) => {
  const x = e as { code?: string; cause?: { code?: string } } | null;
  return x?.code === "57014" || x?.cause?.code === "57014";
};

/** A cursor from encodeCursor; anything else (edited by hand, cut short) is a 400, not a database error. */
function decodeCursor(c: string, bySize: boolean): [string | number, string] {
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString()) as unknown;
    if (Array.isArray(v) && v.length === 2 && typeof v[1] === "string" && z.string().uuid().safeParse(v[1]).success) {
      if (bySize ? Number.isFinite(Number(v[0])) && (typeof v[0] === "number" || typeof v[0] === "string")
        : (typeof v[0] === "string" || typeof v[0] === "number") && !Number.isNaN(new Date(v[0]).getTime())) return [v[0] as string | number, v[1]];
    }
  } catch { /* fallthrough */ }
  throw new AppError("invalid_input", "Invalid cursor");
}

/** SQL conditions for parsed search terms. mailboxId = null searches across mailboxes (eDiscovery): folders are matched per message. */
export async function searchConditions(mailboxId: string | null, terms: SearchTerm[]): Promise<SQL[]> {
  const db = getDb();
  const conds: SQL[] = [];
  /** "%value%" with LIKE wildcards in the value escaped. */
  const likeAny = (v: string) => "%" + v.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  const ilike = (col: SQL | typeof m.subject, v: string) => sql`${col} ilike ${likeAny(v)}`;
  for (const t of terms) {
    let c: SQL | undefined;
    switch (t.kind) {
      case "text": {
        // Full-text (GIN index) OR substring on subject for partial words.
        c = sql`(${m.searchVector} @@ plainto_tsquery('simple', ${t.value}) or ${ilike(m.subject, t.value)})`;
        break;
      }
      case "field":
        if (t.field === "from") c = sql`(${ilike(sql`${m.fromAddress}::text`, t.value)} or ${ilike(sql`coalesce(${m.fromName}, '')`, t.value)})`;
        else if (t.field === "to") c = ilike(sql`${m.toList}::text`, t.value);
        else if (t.field === "cc") c = ilike(sql`${m.ccList}::text`, t.value);
        // Bcc is only known for mail sent from this mailbox (received mail never carries it).
        else if (t.field === "bcc") c = ilike(sql`${m.bccList}::text`, t.value);
        else if (t.field === "subject") c = ilike(m.subject, t.value);
        else if (t.field === "attachment") c = sql`exists (select 1 from attachments a where a.message_id = ${m.id} and a.scan_status <> 'infected' and a.text_content ilike ${likeAny(t.value)})`;
        else c = sql`exists (select 1 from attachments a where a.message_id = ${m.id} and a.filename ilike ${likeAny(t.value)})`;
        break;
      case "in": {
        if (!mailboxId) {
          conds.push(sql`${m.folderId} in (select f.id from folders f where f.mailbox_id = ${m.mailboxId} and (lower(f.name) = ${t.folder} or f.kind::text = ${t.folder}))`);
          continue;
        }
        const folders = await db.select({ id: schema.folders.id, name: schema.folders.name, kind: schema.folders.kind }).from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId));
        const ids = folders.filter((f) => f.name.toLowerCase() === t.folder || f.kind === t.folder).map((f) => f.id);
        conds.push(ids.length ? inArray(m.folderId, ids) : sql`false`);
        continue;
      }
      case "tag":
        c = sql`exists (select 1 from message_tags mt join tags tg on tg.id = mt.tag_id where mt.message_id = ${m.id} and lower(tg.name) = lower(${t.tag}))`;
        break;
      case "is":
        c = t.state === "unread" ? sql`${m.isRead} = false` : t.state === "read" ? sql`${m.isRead} = true`
          : t.state === "flagged" ? sql`${m.flag} <> 'none'` : t.state === "answered" ? sql`${m.isAnswered} = true` : sql`${m.isArchived} = true`;
        break;
      case "flag": conds.push(eq(m.flag, t.flag)); continue;
      case "has_attachment": c = sql`${m.hasAttachments} = true`; break;
      case "priority": conds.push(eq(m.priority, t.priority)); continue;
      case "date": conds.push(t.op === "before" ? sql`${m.receivedAt} < ${t.date}` : sql`${m.receivedAt} >= ${t.date}`); continue;
      case "size": conds.push(t.op === "larger" ? sql`${m.sizeBytes} > ${t.bytes}` : sql`${m.sizeBytes} < ${t.bytes}`); continue;
    }
    if (c) conds.push("negate" in t && t.negate ? sql`not (${c})` : c);
  }
  return conds;
}

export async function listMessages(mailboxId: string, q: ListQuery, viewerUserId?: string): Promise<{ items: ListItem[]; nextCursor: string | null; errors?: string[]; highlight?: SearchHighlight }> {
  const db = getDb();
  const where: SQL[] = [eq(m.mailboxId, mailboxId)];
  if (q.assignee === "me") where.push(viewerUserId ? eq(m.assignedUserId, viewerUserId) : sql`false`);
  if (q.assignee === "none") where.push(isNull(m.assignedUserId));
  if (q.open) where.push(isNull(m.handledAt));
  let errors: string[] | undefined;
  let highlight: SearchHighlight | undefined;
  let importantScoreSql: SQL | null = null;
  const searching = Boolean(q.q?.trim());
  const folderList = await db.select({ id: schema.folders.id, kind: schema.folders.kind, parentId: schema.folders.parentId }).from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId));
  const templateIds = templateFolderIds(folderList);
  const excluded = folderList.filter((f) => ["spam", "trash", "drafts", "outbox"].includes(f.kind) || templateIds.has(f.id)).map((f) => f.id);

  if (q.view === "folder") {
    if (!q.folderId) throw new AppError("invalid_input", "folderId is required");
    if (!folderList.some((f) => f.id === q.folderId)) throw notFound("Folder");
    where.push(eq(m.folderId, q.folderId), eq(m.isArchived, false));
  } else {
    if (q.folderId) where.push(eq(m.folderId, q.folderId));
    else if (excluded.length && !searching) where.push(sql`${m.folderId} not in (${sql.join(excluded.map((id) => sql`${id}`), sql`, `)})`);
    if (q.view === "unread") where.push(eq(m.isRead, false), eq(m.isArchived, false));
    if (q.view === "flagged") where.push(q.flag ? eq(m.flag, q.flag) : ne(m.flag, "none"));
    if (q.view === "archived") where.push(eq(m.isArchived, true));
    if (q.view === "attachments") where.push(eq(m.hasAttachments, true));
    // Smart views (smart-views.ts): like the views above, Spam, Trash, Drafts, Outbox and templates are left out.
    if (q.view === "newsletters") where.push(eq(m.category, "newsletter"));
    if (q.view === "notifications") where.push(eq(m.category, "notification"));
    // Important (important.ts): ranked unread mail, one page by score rather than by date.
    if (q.view === "important") {
      const signals = await importantSignals(mailboxId, viewerUserId);
      importantScoreSql = importantScore(signals);
      where.push(importantWhere(signals, importantScoreSql));
    }
    if (q.view === "tag") {
      if (!q.tagId) throw new AppError("invalid_input", "tagId is required");
      where.push(sql`exists (select 1 from message_tags mt where mt.message_id = ${m.id} and mt.tag_id = ${q.tagId})`);
    }
  }
  if (searching) {
    const parsed = parseSearchQuery(q.q!);
    // Each term is another condition over the whole mailbox: a few are plenty, many are just slow.
    if (parsed.terms.length > MAX_SEARCH_TERMS) throw new AppError("invalid_input", TOO_MANY_SEARCH_TERMS);
    errors = parsed.errors.length ? parsed.errors : undefined;
    highlight = highlightTerms(parsed.terms);
    where.push(...(await searchConditions(mailboxId, parsed.terms)));
  }

  const bySize = q.sort.startsWith("size");
  const ascending = q.sort.endsWith("asc");
  // Conversation grouping and size sorting are mutually exclusive (as in the reference product).
  const grouped = q.conversation && !bySize && !searching && !importantScoreSql;
  const sortCol = bySize ? sql`size_bytes` : sql`received_at`;
  const cursor = q.cursor ? decodeCursor(q.cursor, bySize) : null;
  const cmp = ascending ? sql`>` : sql`<`;
  const cursorCond = cursor
    ? sql`and (${sortCol}, id) ${cmp} (${bySize ? Number(cursor[0]) : new Date(String(cursor[0]))}, ${cursor[1]}::uuid)`
    : sql``;
  const dir = ascending ? sql`asc` : sql`desc`;
  const whereSql = sql.join(where, sql` and `);

  // Only what a list row shows: never bodies, headers or the search vector (they can be large, and
  // conversation grouping reads every message in the folder, not just the page).
  const cols = sql.raw(`id, conversation_id, folder_id, subject, from_address, from_name, to_list, snippet, received_at, is_read, flag, priority,
    has_attachments, size_bytes, is_archived, snoozed_until, assigned_user_id, handled_at, scheduled_send_at`);
  const base = grouped
    ? sql`select distinct on (coalesce(conversation_id, id)) ${cols}, count(*) over (partition by coalesce(conversation_id, id))::int as thread_count
          from messages where ${whereSql} order by coalesce(conversation_id, id), received_at desc`
    : sql`select ${cols}, 1 as thread_count from messages where ${whereSql}`;

  const listSql = importantScoreSql
    ? sql`select ${cols}, 1 as thread_count from messages where ${whereSql} order by ${importantScoreSql} desc, received_at desc, id desc limit ${Math.min(q.limit, IMPORTANT_LIMIT)}`
    : sql`
    select * from (${base}) x where true ${cursorCond}
    order by ${sortCol} ${dir}, id ${dir}
    limit ${q.limit + 1}`;
  // A search is stopped after SEARCH_TIMEOUT_MS (a costly one can't keep a database connection busy for minutes).
  const rows = searching
    ? await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local statement_timeout = ${SEARCH_TIMEOUT_MS}`));
      return tx.execute<Record<string, unknown>>(listSql);
    }).catch((e: unknown) => { throw isQueryCancelled(e) ? new AppError("unavailable", SEARCH_TOO_SLOW) : e; })
    : await db.execute<Record<string, unknown>>(listSql);

  const page = rows.rows.slice(0, q.limit);
  const ids = page.map((r) => r.id as string);
  const tagRows = ids.length ? await db.select().from(schema.messageTags).where(inArray(schema.messageTags.messageId, ids)) : [];
  const items: ListItem[] = page.map((r) => ({
    id: r.id as string,
    conversationId: (r.conversation_id as string | null) ?? null,
    threadCount: Number(r.thread_count ?? 1),
    folderId: r.folder_id as string,
    subject: r.subject as string,
    fromAddress: r.from_address as string | null,
    fromName: r.from_name as string | null,
    toList: (r.to_list as ListItem["toList"]) ?? [],
    snippet: r.snippet as string,
    receivedAt: new Date(r.received_at as string).toISOString(),
    isRead: r.is_read as boolean,
    flag: r.flag as string,
    priority: r.priority as string,
    hasAttachments: r.has_attachments as boolean,
    sizeBytes: Number(r.size_bytes),
    isArchived: r.is_archived as boolean,
    snoozedUntil: r.snoozed_until ? new Date(r.snoozed_until as string).toISOString() : null,
    tagIds: tagRows.filter((t) => t.messageId === r.id).map((t) => t.tagId),
    assignedUserId: (r.assigned_user_id as string | null) ?? null,
    handled: Boolean(r.handled_at),
    // Outbox: when it goes (the row shows "Sends 10:02", or "Overdue" once it's late).
    scheduledSendAt: r.scheduled_send_at ? new Date(r.scheduled_send_at as string).toISOString() : null,
  }));
  const last = page[page.length - 1];
  const nextCursor = !importantScoreSql && rows.rows.length > q.limit && last
    ? encodeCursor(bySize ? Number(last.size_bytes) : new Date(last.received_at as string).toISOString(), last.id as string)
    : null;
  return { items, nextCursor, errors, highlight };
}

// ---------------------------------------------------------------- detail
export async function getMessage(mailboxId: string, messageId: string) {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, mailboxId)) });
  if (!msg) throw notFound("Message");
  const [atts, tagRows, deliveries] = await Promise.all([
    db.select({ id: schema.attachments.id, filename: schema.attachments.filename, contentType: schema.attachments.contentType, sizeBytes: schema.attachments.sizeBytes, contentId: schema.attachments.contentId, isInline: schema.attachments.isInline, scanStatus: schema.attachments.scanStatus })
      .from(schema.attachments).where(eq(schema.attachments.messageId, messageId)),
    db.select({ tagId: schema.messageTags.tagId }).from(schema.messageTags).where(eq(schema.messageTags.messageId, messageId)),
    db.select({ recipient: schema.deliveries.recipient, state: schema.deliveries.state, lastError: schema.deliveries.lastError }).from(schema.deliveries).where(eq(schema.deliveries.messageId, messageId)),
  ]);
  const { searchVector: _sv, rawBlobKey: _rb, ...rest } = msg;
  let senderCheck: SenderCheck | null = null;
  if (rest.direction === "inbound") {
    const box = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } });
    // Phishing protection (mail/sender-check.ts): External tag, impersonation warning, suspicious links marked.
    if (box) ({ senderCheck, htmlBody: rest.htmlBody } = await checkReceived(box.orgId, mailboxId, rest));
    // Safe links: received mail's links go through the click-time check (mail/safe-links.ts) when the organization has it on.
    if (box && rest.htmlBody && (await orgSpam(box.orgId)).settings.safeLinks) rest.htmlBody = rewriteLinks(rest.htmlBody, msg.id);
  }
  const [brandLogo, unsubscribe, replyReminder, muted] = await Promise.all([
    brandLogoFor(mailboxId, msg), unsubscribeInfo(mailboxId, msg), msg.direction === "outbound" ? reminderFor(msg.id) : null, isMuted(msg.conversationId),
  ]);
  return { ...rest, attachments: atts, tagIds: tagRows.map((t) => t.tagId), deliveries, brandLogo, unsubscribe, replyReminder, muted, senderCheck };
}

export async function getConversation(mailboxId: string, conversationId: string) {
  const db = getDb();
  const rows = await db.select({ id: m.id }).from(m).where(and(eq(m.mailboxId, mailboxId), eq(m.conversationId, conversationId))).orderBy(asc(m.receivedAt));
  if (!rows.length) throw notFound("Conversation");
  return Promise.all(rows.map((r) => getMessage(mailboxId, r.id)));
}

// ---------------------------------------------------------------- bulk actions
export const actionSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("mark_read") }),
  z.object({ op: z.literal("mark_unread") }),
  z.object({ op: z.literal("flag"), flag: z.enum(["none", "info", "important", "followup"]) }),
  z.object({ op: z.literal("move"), folderId: z.string().uuid() }),
  z.object({ op: z.literal("copy"), folderId: z.string().uuid() }),
  z.object({ op: z.literal("trash") }),
  z.object({ op: z.literal("restore") }),
  z.object({ op: z.literal("delete_forever") }),
  z.object({ op: z.literal("spam") }),
  z.object({ op: z.literal("not_spam") }),
  z.object({ op: z.literal("archive") }),
  z.object({ op: z.literal("unarchive") }),
  z.object({ op: z.literal("snooze"), until: z.coerce.date() }),
  z.object({ op: z.literal("unsnooze") }),
  z.object({ op: z.literal("tag_add"), tagId: z.string().uuid() }),
  z.object({ op: z.literal("tag_remove"), tagId: z.string().uuid() }),
  z.object({ op: z.literal("restore_folders"), folders: z.array(z.object({ id: z.string().uuid(), folderId: z.string().uuid() })).max(1000), /** Undoing "spam": the sender blocks it added. */ unblock: z.array(z.string().max(320)).max(1000).optional() }),
  /** Undo of "flag": each message gets back the flag it had. */
  z.object({ op: z.literal("restore_flags"), flags: z.array(z.object({ id: z.string().uuid(), flag: z.enum(["none", "info", "important", "followup"]) })).max(1000) }),
]);
export type MessageAction = z.infer<typeof actionSchema>;
type MessageFlag = "none" | "info" | "important" | "followup";

export interface ActionResult {
  affected: number;
  /** Inverse operation the client can send to undo (Ctrl+Z / Undo banner). */
  undo?: MessageAction & { ids: string[] };
}

export async function applyAction(mailboxId: string, ids: string[], action: MessageAction, actor: { userId: string }): Promise<ActionResult> {
  if (ids.length === 0) return { affected: 0 };
  if (ids.length > 1000) throw new AppError("invalid_input", "Too many messages in one request");
  const db = getDb();
  const result = await db.transaction(async (tx): Promise<ActionResult> => {
    const owned = await tx.select({ id: m.id, folderId: m.folderId, isRead: m.isRead, flag: m.flag, fromAddress: m.fromAddress, sizeBytes: m.sizeBytes, trashedFromFolderId: m.trashedFromFolderId, snoozeReturnFolderId: m.snoozeReturnFolderId, snoozedUntil: m.snoozedUntil, receivedAt: m.receivedAt })
      .from(m).where(and(eq(m.mailboxId, mailboxId), inArray(m.id, ids)));
    if (owned.length === 0) throw notFound("Messages");
    const ownedIds = owned.map((o) => o.id);
    const previous = owned.map((o) => ({ id: o.id, folderId: o.folderId }));
    const where = and(eq(m.mailboxId, mailboxId), inArray(m.id, ownedIds));
    const n = ownedIds.length;

    switch (action.op) {
      case "mark_read": await tx.update(m).set({ isRead: true }).where(where); return { affected: n, undo: { op: "mark_unread", ids: owned.filter((o) => !o.isRead).map((o) => o.id) } };
      case "mark_unread": await tx.update(m).set({ isRead: false }).where(where); return { affected: n, undo: { op: "mark_read", ids: owned.filter((o) => o.isRead).map((o) => o.id) } };
      case "flag": {
        await tx.update(m).set({ flag: action.flag }).where(where);
        const changed = owned.filter((o) => o.flag !== action.flag);
        return { affected: n, undo: changed.length ? { op: "restore_flags", flags: changed.map((o) => ({ id: o.id, flag: o.flag })), ids: changed.map((o) => o.id) } : undefined };
      }
      case "restore_flags": {
        // Group by flag: one update per flag value, only for messages of this mailbox.
        const byFlag = new Map<MessageFlag, string[]>();
        for (const f of action.flags) if (ownedIds.includes(f.id)) byFlag.set(f.flag, [...(byFlag.get(f.flag) ?? []), f.id]);
        for (const [flag, fids] of byFlag) await tx.update(m).set({ flag }).where(and(eq(m.mailboxId, mailboxId), inArray(m.id, fids)));
        return { affected: n };
      }
      case "move": {
        const target = await assertFolder(tx, mailboxId, action.folderId);
        if (target.kind === "trash") return applyTrash();
        await tx.update(m).set({ folderId: target.id, trashedAt: null, trashedFromFolderId: null }).where(where);
        return { affected: n, undo: { op: "restore_folders", folders: previous, ids: ownedIds } };
      }
      case "copy": {
        const target = await assertFolder(tx, mailboxId, action.folderId);
        // Copies take space: checked against the quota first (the mailbox row locked, so parallel copies can't
        // both pass), then copied one message at a time so a large selection isn't all held in memory.
        const sizes = await tx.select({ id: m.id, sizeBytes: m.sizeBytes }).from(m).where(where);
        const needed = sizes.reduce((s, r) => s + r.sizeBytes, 0);
        const [box] = await tx.select({ used: schema.mailboxes.usedBytes, quota: schema.mailboxes.quotaBytes }).from(schema.mailboxes).where(eq(schema.mailboxes.id, mailboxId)).for("update");
        if (box && box.used + needed > box.quota) throw new AppError("quota_exceeded", "There isn't enough space in this mailbox for the copies. Free up space or ask for more storage.");
        let added = 0;
        for (const { id: copyId } of sizes) {
          const [row] = await tx.select().from(m).where(eq(m.id, copyId));
          if (!row) continue;
          const { id: oldId, searchVector: _sv, createdAt: _c, ...copy } = row;
          const [ins] = await tx.insert(m).values({ ...copy, folderId: target.id, messageIdHeader: copy.messageIdHeader }).returning({ id: m.id });
          const atts = await tx.select().from(schema.attachments).where(eq(schema.attachments.messageId, oldId));
          if (atts.length) await tx.insert(schema.attachments).values(atts.map(({ id: _i, createdAt: _ca, ...a }) => ({ ...a, messageId: ins!.id })));
          added += row.sizeBytes;
        }
        await tx.update(schema.mailboxes).set({ usedBytes: sql`${schema.mailboxes.usedBytes} + ${added}` }).where(eq(schema.mailboxes.id, mailboxId));
        return { affected: n };
      }
      case "trash": return applyTrash();
      case "restore": {
        const inbox = await folderByKind(tx, mailboxId, "inbox");
        for (const o of owned) await tx.update(m).set({ folderId: o.trashedFromFolderId ?? inbox.id, trashedAt: null, trashedFromFolderId: null }).where(eq(m.id, o.id));
        return { affected: n };
      }
      case "delete_forever": {
        const [trash, spam] = [await folderByKind(tx, mailboxId, "trash"), await folderByKind(tx, mailboxId, "spam")];
        const deletable = owned.filter((o) => o.folderId === trash.id || o.folderId === spam.id);
        if (deletable.length !== owned.length) throw new AppError("invalid_input", "Only messages in Trash or Spam can be permanently deleted");
        assertDeletable(await protectionFor(mailboxId), owned.map((o) => o.receivedAt));
        await tx.delete(m).where(where);
        const freed = owned.reduce((s, o) => s + o.sizeBytes, 0);
        await tx.update(schema.mailboxes).set({ usedBytes: sql`greatest(0, ${schema.mailboxes.usedBytes} - ${freed})` }).where(eq(schema.mailboxes.id, mailboxId));
        await audit({ actorUserId: actor.userId, action: "mail.delete_forever", targetType: "mailbox", targetId: mailboxId, meta: { count: n } }, tx);
        return { affected: n };
      }
      case "spam": {
        const spam = await folderByKind(tx, mailboxId, "spam");
        await tx.update(m).set({ folderId: spam.id }).where(where);
        // Marking spam blocklists the sender (reference behaviour), so future mail is filtered too.
        const senders = [...new Set(owned.map((o) => o.fromAddress).filter((a): a is string => Boolean(a)))];
        // Only blocks added here are undone; a sender that was already blocked stays blocked.
        const added = senders.length ? (await tx.insert(schema.senderLists).values(senders.map((value) => ({ mailboxId, listType: "block" as const, value }))).onConflictDoNothing().returning({ value: schema.senderLists.value })).map((r) => r.value) : [];
        await queueTraining(mailboxId, ownedIds, "spam", tx); // the organization's filter learns from it
        return { affected: n, undo: { op: "restore_folders", folders: previous, ids: ownedIds, ...(added.length ? { unblock: added } : {}) } };
      }
      case "not_spam": {
        const inbox = await folderByKind(tx, mailboxId, "inbox");
        await tx.update(m).set({ folderId: inbox.id }).where(where);
        const senders = [...new Set(owned.map((o) => o.fromAddress).filter((a): a is string => Boolean(a)))];
        if (senders.length) await tx.delete(schema.senderLists).where(and(eq(schema.senderLists.mailboxId, mailboxId), eq(schema.senderLists.listType, "block"), inArray(schema.senderLists.value, senders)));
        await queueTraining(mailboxId, ownedIds, "ham", tx);
        return { affected: n, undo: { op: "restore_folders", folders: previous, ids: ownedIds } };
      }
      case "archive": await tx.update(m).set({ isArchived: true }).where(where); return { affected: n, undo: { op: "unarchive", ids: ownedIds } };
      case "unarchive": await tx.update(m).set({ isArchived: false }).where(where); return { affected: n, undo: { op: "archive", ids: ownedIds } };
      case "snooze": {
        if (action.until.getTime() <= Date.now()) throw new AppError("invalid_input", "Snooze time must be in the future");
        const snoozed = await folderByKind(tx, mailboxId, "snoozed");
        for (const o of owned) {
          await tx.update(m).set({ folderId: snoozed.id, snoozedUntil: action.until, snoozeReturnFolderId: o.folderId === snoozed.id ? o.snoozeReturnFolderId : o.folderId }).where(eq(m.id, o.id));
          await enqueue("mail.unsnooze", { mailboxId, messageId: o.id, until: action.until.toISOString() }, { tx, runAt: action.until });
        }
        return { affected: n, undo: { op: "unsnooze", ids: ownedIds } };
      }
      case "unsnooze": {
        const inbox = await folderByKind(tx, mailboxId, "inbox");
        const snoozed = await folderByKind(tx, mailboxId, "snoozed");
        // Only messages that are snoozed: anything else selected along with them stays where it is (it would
        // otherwise go to the Inbox, having no return folder).
        const isSnoozed = owned.filter((o) => o.folderId === snoozed.id || o.snoozedUntil !== null);
        for (const o of isSnoozed) await tx.update(m).set({ folderId: o.snoozeReturnFolderId ?? inbox.id, snoozedUntil: null, snoozeReturnFolderId: null, ...(o.folderId === snoozed.id ? { returnedAt: new Date() } : {}) }).where(eq(m.id, o.id));
        return { affected: isSnoozed.length };
      }
      case "tag_add": {
        const tag = await tx.query.tags.findFirst({ where: and(eq(schema.tags.id, action.tagId), eq(schema.tags.mailboxId, mailboxId)) });
        if (!tag) throw notFound("Tag");
        await tx.insert(schema.messageTags).values(ownedIds.map((messageId) => ({ messageId, tagId: tag.id }))).onConflictDoNothing();
        return { affected: n, undo: { op: "tag_remove", tagId: tag.id, ids: ownedIds } };
      }
      case "tag_remove":
        await tx.delete(schema.messageTags).where(and(eq(schema.messageTags.tagId, action.tagId), inArray(schema.messageTags.messageId, ownedIds)));
        return { affected: n, undo: { op: "tag_add", tagId: action.tagId, ids: ownedIds } };
      case "restore_folders": {
        const folders = await tx.select({ id: schema.folders.id, kind: schema.folders.kind }).from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId));
        const valid = new Set(folders.map((f) => f.id));
        const trashId = folders.find((f) => f.kind === "trash")?.id;
        // Back into Trash (undoing a move out of it): its Trash clock runs again, so it is still emptied after 30 days.
        for (const p of action.folders) {
          if (valid.has(p.folderId) && ownedIds.includes(p.id)) await tx.update(m).set({ folderId: p.folderId, trashedAt: p.folderId === trashId ? new Date() : null }).where(eq(m.id, p.id));
        }
        if (action.unblock?.length) await tx.delete(schema.senderLists).where(and(eq(schema.senderLists.mailboxId, mailboxId), eq(schema.senderLists.listType, "block"), inArray(schema.senderLists.value, action.unblock)));
        return { affected: n };
      }
    }

    async function applyTrash(): Promise<ActionResult> {
      const trash = await folderByKind(tx, mailboxId, "trash");
      for (const o of owned) {
        if (o.folderId === trash.id) continue;
        await tx.update(m).set({ folderId: trash.id, trashedAt: new Date(), trashedFromFolderId: o.folderId }).where(eq(m.id, o.id));
      }
      return { affected: n, undo: { op: "restore_folders", folders: previous, ids: ownedIds } };
    }
  });
  await publish({ type: "mail.changed", mailboxId, messageIds: ids.slice(0, 100) });
  return result;
}

/** Empty Trash or Spam (permanent). */
export async function emptyFolder(mailboxId: string, folderId: string, actor: { userId: string }) {
  const db = getDb();
  const f = await assertFolder(db, mailboxId, folderId);
  if (f.kind !== "trash" && f.kind !== "spam") throw new AppError("invalid_input", "Only Trash and Spam can be emptied");
  // Retention: legal hold blocks emptying; mail inside the minimum retention period stays behind.
  const protection = await protectionFor(mailboxId);
  if (protection.hold) throw new AppError("forbidden", "This mailbox is on legal hold, so messages cannot be permanently deleted");
  const old = protection.minimumDays ? sql`${m.receivedAt} < now() - make_interval(days => ${protection.minimumDays})` : undefined;
  await db.transaction(async (tx) => {
    // What is deleted is what is subtracted (mail arriving in Spam meanwhile isn't deleted uncounted).
    const gone = await tx.delete(m).where(and(eq(m.mailboxId, mailboxId), eq(m.folderId, folderId), old)).returning({ size: m.sizeBytes });
    const freed = gone.reduce((t, r) => t + Number(r.size ?? 0), 0);
    await tx.update(schema.mailboxes).set({ usedBytes: sql`greatest(0, ${schema.mailboxes.usedBytes} - ${freed})` }).where(eq(schema.mailboxes.id, mailboxId));
    await audit({ actorUserId: actor.userId, action: "mail.empty_folder", targetType: "folder", targetId: folderId }, tx);
  });
  await publish({ type: "mail.changed", mailboxId });
}

/** Marks a whole folder read. Returns how to undo it (marking those messages unread) when the action can take them all (at most 1,000). */
export async function markFolderRead(mailboxId: string, folderId: string): Promise<{ affected: number; undo?: { op: "mark_unread"; ids: string[] } }> {
  const db = getDb();
  await assertFolder(db, mailboxId, folderId);
  const changed = await db.update(m).set({ isRead: true }).where(and(eq(m.mailboxId, mailboxId), eq(m.folderId, folderId), eq(m.isRead, false))).returning({ id: m.id });
  await publish({ type: "mail.changed", mailboxId });
  const ids = changed.map((r) => r.id);
  return { affected: ids.length, ...(ids.length && ids.length <= 1000 ? { undo: { op: "mark_unread" as const, ids } } : {}) };
}

// ---------------------------------------------------------------- tags
export const TAG_COLORS = ["#d93025", "#e8710a", "#f9ab00", "#188038", "#1a73e8", "#9334e6", "#c5221f", "#12b5cb", "#5f6368", "#a142f4"];
const tagInput = z.object({ name: z.string().trim().min(1).max(25), color: z.string().regex(/^#[0-9a-f]{6}$/i) });

export async function listTags(mailboxId: string) {
  return getDb().select().from(schema.tags).where(eq(schema.tags.mailboxId, mailboxId)).orderBy(asc(schema.tags.position), asc(schema.tags.createdAt));
}
export async function createTag(mailboxId: string, input: { name: string; color: string }) {
  const v = tagInput.parse(input);
  try {
    const [t] = await getDb().insert(schema.tags).values({ mailboxId, ...v }).returning();
    await publish({ type: "folders.changed", mailboxId });
    return t!;
  } catch (e) {
    if (String((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "23505") throw new AppError("conflict", "A tag with this name already exists");
    throw e;
  }
}
export async function updateTag(mailboxId: string, tagId: string, input: Partial<{ name: string; color: string; position: number }>) {
  const v = tagInput.partial().extend({ position: z.number().int().optional() }).parse(input);
  const res = await getDb().update(schema.tags).set(v).where(and(eq(schema.tags.id, tagId), eq(schema.tags.mailboxId, mailboxId))).returning();
  if (!res.length) throw notFound("Tag");
  await publish({ type: "folders.changed", mailboxId });
}
export async function deleteTag(mailboxId: string, tagId: string) {
  const res = await getDb().delete(schema.tags).where(and(eq(schema.tags.id, tagId), eq(schema.tags.mailboxId, mailboxId))).returning();
  if (!res.length) throw notFound("Tag");
  await publish({ type: "folders.changed", mailboxId });
}

// ---------------------------------------------------------------- maintenance (retention engine hooks)
/** Trash auto-cleanup (~30 days in the reference product). */
export async function purgeOldTrash(olderThanDays = 30) {
  const db = getDb();
  await db.execute(sql`
    with doomed as (
      -- Mail put in Trash without a time (imported Trash folders): counted from when it was stored here.
      delete from messages where coalesce(trashed_at, created_at) < now() - make_interval(days => ${olderThanDays})
        and folder_id in (select id from folders where kind = 'trash')
        and ${notProtectedSql("messages")}
      returning mailbox_id, size_bytes)
    update mailboxes mb set used_bytes = greatest(0, mb.used_bytes - d.total)
    from (select mailbox_id, sum(size_bytes) total from doomed group by mailbox_id) d where mb.id = d.mailbox_id`);
}

export async function dueSnoozes() {
  return getDb().select({ id: m.id, mailboxId: m.mailboxId }).from(m).where(and(isNotNull(m.snoozedUntil), sql`${m.snoozedUntil} <= now()`)).limit(500);
}

