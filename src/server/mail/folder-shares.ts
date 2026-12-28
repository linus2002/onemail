/**
 * Folder sharing: the owner of a mailbox shows one of its folders to colleagues in the same organization.
 *
 * Permissions (each includes the ones before it):
 *  - read:   list the folder, open messages, download attachments
 *  - write:  mark read / unread, flag
 *  - delete: move messages to the owner's Trash
 *
 * Access through a share is deliberately narrow, and every route here is deny-by-default:
 *  - only that one folder (not its subfolders), resolved from the share id, never from a mailbox id sent by the client
 *  - nothing else of the mailbox: no tags, assignment, delivery status, other folders, search outside the folder,
 *    sending, drafts or settings. Tag ids and assignment are stripped from what recipients see.
 *  - a disabled mailbox, or a recipient who left the organization, loses access at once.
 * Only the mailbox owner ("admin" capability) shares, changes or removes shares; a recipient can remove a
 * share from their own list.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import type { MailboxContext } from "../auth/authz";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { audit } from "../platform/audit";
import { templateFolderIds } from "../org/provisioning";
import { applyAction, getMessage, listMessages, listQuerySchema, type ActionResult } from "./mailbox-service";
import { withoutOperators } from "./search-query";

export type FolderSharePermission = "read" | "write" | "delete";
export const permissionSchema = z.enum(["read", "write", "delete"]);
export const MAX_FOLDER_SHARES = 50;
const RANK: Record<FolderSharePermission, number> = { read: 0, write: 1, delete: 2 };
const SHAREABLE_KINDS = new Set(["inbox", "sent", "archive", "custom"]);

async function shareableFolder(mailboxId: string, folderId: string) {
  const folders = await getDb().select({ id: schema.folders.id, kind: schema.folders.kind, parentId: schema.folders.parentId, name: schema.folders.name })
    .from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId));
  const f = folders.find((x) => x.id === folderId);
  if (!f) throw notFound("Folder");
  if (!SHAREABLE_KINDS.has(f.kind) || templateFolderIds(folders).has(f.id)) {
    throw new AppError("invalid_input", "Drafts, templates, outbox, snoozed, spam and trash can't be shared");
  }
  return f;
}

async function activeOrgOf(userId: string) {
  return (await getDb().query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.userId, userId), eq(schema.orgMembers.status, "active")) }))?.orgId ?? null;
}

// ---------------------------------------------------------------- owner side

export async function listFolderShares(ctx: MailboxContext, folderId: string) {
  await shareableFolder(ctx.mailboxId, folderId);
  return getDb().select({
    id: schema.folderShares.id, userId: schema.folderShares.userId, permission: schema.folderShares.permission,
    name: schema.users.displayName, email: schema.users.email, createdAt: schema.folderShares.createdAt,
  }).from(schema.folderShares).innerJoin(schema.users, eq(schema.users.id, schema.folderShares.userId))
    .where(eq(schema.folderShares.folderId, folderId)).orderBy(schema.users.displayName);
}

export const shareInputSchema = z.object({ email: z.string().trim().min(3).max(320), permission: permissionSchema.default("read") });

export async function shareFolder(ctx: MailboxContext, actorId: string, folderId: string, input: unknown) {
  const { email, permission } = shareInputSchema.parse(input);
  const folder = await shareableFolder(ctx.mailboxId, folderId);
  const db = getDb();
  const u = await db.query.users.findFirst({ where: eq(schema.users.email, email.toLowerCase()) });
  if (!u || u.status !== "active" || (await activeOrgOf(u.id)) !== ctx.orgId) {
    throw new AppError("invalid_input", "Folders can be shared with people in your organization");
  }
  if (u.id === actorId) throw new AppError("invalid_input", "This is your own folder");
  const hasMailbox = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, ctx.mailboxId), eq(schema.mailboxAccess.userId, u.id)) });
  if (hasMailbox) throw new AppError("invalid_input", `${u.displayName} can already open this whole mailbox`);
  const existing = await db.query.folderShares.findFirst({ where: and(eq(schema.folderShares.folderId, folderId), eq(schema.folderShares.userId, u.id)) });
  if (!existing) {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.folderShares).where(eq(schema.folderShares.folderId, folderId)) as [{ n: number }];
    if (n >= MAX_FOLDER_SHARES) throw new AppError("invalid_input", `A folder can be shared with at most ${MAX_FOLDER_SHARES} people`);
  }
  const [row] = await db.insert(schema.folderShares).values({ folderId, userId: u.id, permission, sharedBy: actorId })
    .onConflictDoUpdate({ target: [schema.folderShares.folderId, schema.folderShares.userId], set: { permission } })
    .returning();
  await audit({ orgId: ctx.orgId, actorUserId: actorId, action: existing ? "user.folder_share_update" : "user.folder_share_add", targetType: "folder", targetId: folderId, meta: { folder: folder.name, with: u.email, permission } });
  if (!existing) {
    const owner = await db.query.users.findFirst({ where: eq(schema.users.id, actorId) });
    const title = `${owner?.displayName ?? "Someone"} shared the folder “${folder.name}” with you`;
    await db.insert(schema.notifications).values({ userId: u.id, kind: "folder.shared", title, link: `folder-share:${row!.id}` });
    await publish({ type: "notification", userId: u.id, title });
  }
  return { id: row!.id, userId: u.id, name: u.displayName, email: u.email, permission };
}

export async function updateFolderShare(ctx: MailboxContext, actorId: string, shareId: string, permission: FolderSharePermission) {
  const s = await ownedShare(ctx, shareId);
  await getDb().update(schema.folderShares).set({ permission }).where(eq(schema.folderShares.id, s.id));
  await audit({ orgId: ctx.orgId, actorUserId: actorId, action: "user.folder_share_update", targetType: "folder", targetId: s.folderId, meta: { userId: s.userId, permission } });
}

export async function removeFolderShare(ctx: MailboxContext, actorId: string, shareId: string) {
  const s = await ownedShare(ctx, shareId);
  await getDb().delete(schema.folderShares).where(eq(schema.folderShares.id, s.id));
  await audit({ orgId: ctx.orgId, actorUserId: actorId, action: "user.folder_share_remove", targetType: "folder", targetId: s.folderId, meta: { userId: s.userId } });
}

async function ownedShare(ctx: MailboxContext, shareId: string) {
  const rows = await getDb().select({ id: schema.folderShares.id, folderId: schema.folderShares.folderId, userId: schema.folderShares.userId })
    .from(schema.folderShares).innerJoin(schema.folders, eq(schema.folders.id, schema.folderShares.folderId))
    .where(and(eq(schema.folderShares.id, shareId), eq(schema.folders.mailboxId, ctx.mailboxId))).limit(1);
  if (!rows[0]) throw notFound("Share");
  return rows[0];
}

/** Folder ids of this mailbox that are shared with someone (the folder pane marks them). */
export async function sharedFolderIds(mailboxId: string): Promise<string[]> {
  const rows = await getDb().selectDistinct({ id: schema.folderShares.folderId }).from(schema.folderShares)
    .innerJoin(schema.folders, eq(schema.folders.id, schema.folderShares.folderId)).where(eq(schema.folders.mailboxId, mailboxId));
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------- recipient side

export interface SharedFolderContext { shareId: string; mailboxId: string; folderId: string; orgId: string; permission: FolderSharePermission }

/** The share, if it belongs to this user and is still usable; otherwise not-found (same answer either way). */
export async function requireFolderShare(userId: string, shareId: string, need: FolderSharePermission = "read"): Promise<SharedFolderContext> {
  const rows = await getDb().select({
    id: schema.folderShares.id, folderId: schema.folderShares.folderId, permission: schema.folderShares.permission,
    mailboxId: schema.mailboxes.id, orgId: schema.mailboxes.orgId, disabledAt: schema.mailboxes.disabledAt,
  }).from(schema.folderShares)
    .innerJoin(schema.folders, eq(schema.folders.id, schema.folderShares.folderId))
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.folders.mailboxId))
    .where(and(eq(schema.folderShares.id, shareId), eq(schema.folderShares.userId, userId))).limit(1);
  const r = rows[0];
  if (!r || r.disabledAt || (await activeOrgOf(userId)) !== r.orgId) throw notFound("Shared folder");
  const permission = permissionSchema.parse(r.permission);
  if (RANK[permission] < RANK[need]) throw new AppError("forbidden", "This folder is shared with you with fewer permissions");
  return { shareId: r.id, mailboxId: r.mailboxId, folderId: r.folderId, orgId: r.orgId, permission };
}

/** Folders others shared with this user, for the "Shared with me" section. */
export async function foldersSharedWith(userId: string) {
  const orgId = await activeOrgOf(userId);
  if (!orgId) return [];
  return getDb().select({
    id: schema.folderShares.id, permission: schema.folderShares.permission, folderName: schema.folders.name,
    ownerName: schema.mailboxes.displayName, ownerAddress: schema.mailboxes.address,
    unread: sql<number>`(select count(*)::int from messages m where m.folder_id = ${schema.folders.id} and m.is_read = false and m.is_archived = false)`,
  }).from(schema.folderShares)
    .innerJoin(schema.folders, eq(schema.folders.id, schema.folderShares.folderId))
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.folders.mailboxId))
    .where(and(eq(schema.folderShares.userId, userId), eq(schema.mailboxes.orgId, orgId), sql`${schema.mailboxes.disabledAt} is null`))
    .orderBy(schema.mailboxes.displayName, schema.folders.name);
}

/** A recipient removes a shared folder from their own list. */
export async function leaveFolderShare(userId: string, shareId: string) {
  const res = await getDb().delete(schema.folderShares).where(and(eq(schema.folderShares.id, shareId), eq(schema.folderShares.userId, userId))).returning({ id: schema.folderShares.id });
  if (!res.length) throw notFound("Shared folder");
}

/** Only paging, sorting and searching inside the folder; the view and folder come from the share. */
const sharedListSchema = listQuerySchema.pick({ q: true, sort: true, cursor: true, limit: true });

export async function listSharedMessages(s: SharedFolderContext, query: Record<string, string>) {
  const q = sharedListSchema.parse(query);
  // Tags are the owner's own (not shown here): searching by them would reveal which messages carry which tag.
  if (q.q?.trim()) {
    q.q = withoutOperators(q.q, ["tag", "label"]);
    if (!q.q) return { items: [], nextCursor: null };
  }
  const res = await listMessages(s.mailboxId, listQuerySchema.parse({ ...q, view: "folder", folderId: s.folderId, conversation: false }));
  return { ...res, items: res.items.map((i) => ({ ...i, conversationId: null, threadCount: 1, tagIds: [], assignedUserId: null, handled: false })) };
}

/**
 * The main search box also looks in folders shared with this person: the first few hits per folder
 * (same search syntax, scoped to each shared folder), for a "Also in folders shared with you" strip.
 */
export async function searchSharedFolders(userId: string, q: string, perFolder = 5) {
  const query = q.trim();
  if (!query) return [];
  const out: { shareId: string; folderName: string; ownerName: string; items: Awaited<ReturnType<typeof listSharedMessages>>["items"]; more: boolean }[] = [];
  for (const f of (await foldersSharedWith(userId)).slice(0, 20)) {
    const s = await requireFolderShare(userId, f.id).catch(() => null);
    if (!s) continue;
    const res = await listSharedMessages(s, { q: query, limit: String(perFolder) }).catch(() => null);
    if (res?.items.length) out.push({ shareId: f.id, folderName: f.folderName, ownerName: f.ownerName, items: res.items, more: Boolean(res.nextCursor) });
  }
  return out;
}

async function messageInFolder(s: SharedFolderContext, messageId: string) {
  const msg = await getDb().query.messages.findFirst({ columns: { id: true, folderId: true, isArchived: true }, where: and(eq(schema.messages.id, messageId), eq(schema.messages.mailboxId, s.mailboxId)) });
  if (!msg || msg.folderId !== s.folderId) throw notFound("Message");
}

export async function getSharedMessage(s: SharedFolderContext, messageId: string) {
  await messageInFolder(s, messageId);
  const { deliveries: _d, tagIds: _t, assignedUserId: _a, ...m } = await getMessage(s.mailboxId, messageId);
  return { ...m, tagIds: [] as string[], deliveries: [], assignedUserId: null };
}

/** The attachment, only if its message is in the shared folder. */
export async function sharedAttachment(s: SharedFolderContext, attachmentId: string) {
  const rows = await getDb().select({ att: schema.attachments }).from(schema.attachments)
    .innerJoin(schema.messages, eq(schema.messages.id, schema.attachments.messageId))
    .where(and(eq(schema.attachments.id, attachmentId), eq(schema.attachments.mailboxId, s.mailboxId), eq(schema.messages.folderId, s.folderId))).limit(1);
  if (!rows[0]) throw notFound("Attachment");
  return rows[0].att;
}

export const sharedActionSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("mark_read") }),
  z.object({ op: z.literal("mark_unread") }),
  z.object({ op: z.literal("flag"), flag: z.enum(["none", "info", "important", "followup"]) }),
  z.object({ op: z.literal("trash") }),
]);

export async function sharedAction(userId: string, shareId: string, body: unknown): Promise<ActionResult> {
  const { ids, action } = z.object({ ids: z.array(z.string().uuid()).min(1).max(1000), action: sharedActionSchema }).parse(body);
  const s = await requireFolderShare(userId, shareId, action.op === "trash" ? "delete" : "write");
  // Only messages that are in the shared folder right now; anything else is ignored.
  const inFolder = (await getDb().select({ id: schema.messages.id }).from(schema.messages)
    .where(and(eq(schema.messages.mailboxId, s.mailboxId), eq(schema.messages.folderId, s.folderId), inArray(schema.messages.id, ids)))).map((r) => r.id);
  if (!inFolder.length) throw notFound("Messages");
  const res = await applyAction(s.mailboxId, inFolder, action, { userId });
  if (action.op === "trash") await audit({ orgId: s.orgId, actorUserId: userId, action: "user.folder_share_trash", targetType: "folder", targetId: s.folderId, meta: { count: res.affected } });
  // Undo would act outside the folder (restore from Trash), which a share can't reach.
  return { affected: res.affected };
}
