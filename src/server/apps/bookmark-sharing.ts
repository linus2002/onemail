/**
 * Bookmarks: sharing a collection (with the collections inside it) with colleagues in the
 * same organization, to view or to edit.
 *  - Viewers see the collection's bookmarks under "Shared with me"; editors can also add,
 *    change and delete bookmarks in it (and in collections inside it). Favourites stay the
 *    owner's own.
 *  - Only the owner changes who it's shared with; a recipient can remove it from their list.
 *  - Renaming or moving the collection keeps its shares (see the rename route).
 */
import { and, desc, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { segment } from "./bookmark-html";
import type { RouteRegistrar } from "../api/router";
import { shareStillValid } from "./share-scope";

const stillColleagues = async (ownerId: string, userId: string) =>
  Boolean((await getDb().execute(sql`select ${shareStillValid(ownerId, userId)} as ok`)).rows[0]?.ok);

const B = schema.bookmarks, S = schema.bookmarkShares;
export const MAX_BOOKMARK_SHARES = 50;
const uuid = z.string().uuid();

/** Nested collections are paths: "Work/Clients". */
export const collectionPath = z.string().trim().max(200).default("Unsorted").transform((c) => c.split("/").map(segment).filter(Boolean).slice(0, 6).join("/") || "Unsorted");
export const bookmarkInput = z.object({
  url: z.string().trim().max(2000).url().refine((u) => /^https?:\/\//i.test(u), "Only http and https links are allowed"),
  title: z.string().trim().max(500).default(""),
  description: z.string().max(5000).default(""),
  collection: collectionPath,
  tags: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
  favorite: z.boolean().default(false),
}).transform((b) => ({ ...b, title: b.title || new URL(b.url).hostname }));

const within = (collection: string, root: string) => collection === root || collection.startsWith(`${root}/`);
const likeEscape = (s: string) => s.replace(/[\\%_]/g, "\\$&");
const inCollection = (ownerId: string, root: string) => and(eq(B.userId, ownerId), or(eq(B.collection, root), sql`${B.collection} like ${`${likeEscape(root)}/%`}`));

async function orgOf(userId: string) {
  return (await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) }))?.orgId ?? null;
}

// ---------------------------------------------------------------- owner side
export async function shareCollection(ownerId: string, raw: unknown) {
  const v = z.object({ collection: collectionPath, email: z.string().trim().toLowerCase().email(), canEdit: z.boolean().default(false) }).parse(raw);
  const db = getDb();
  const u = await db.query.users.findFirst({ where: eq(schema.users.email, v.email) });
  // No organization on either side is not "the same organization".
  const ownerOrg = await orgOf(ownerId);
  if (!u || !ownerOrg || (await orgOf(u.id)) !== ownerOrg) throw new AppError("invalid_input", "Collections can be shared with people in your organization");
  if (u.id === ownerId) throw new AppError("invalid_input", "This is your own collection");
  const existing = await db.query.bookmarkShares.findFirst({ where: and(eq(S.ownerId, ownerId), eq(S.collection, v.collection), eq(S.userId, u.id)) });
  if (!existing && (await db.select({ id: S.id }).from(S).where(and(eq(S.ownerId, ownerId), eq(S.collection, v.collection)))).length >= MAX_BOOKMARK_SHARES) {
    throw new AppError("invalid_input", `A collection can be shared with at most ${MAX_BOOKMARK_SHARES} people`);
  }
  const [row] = await db.insert(S).values({ ownerId, collection: v.collection, userId: u.id, canEdit: v.canEdit })
    .onConflictDoUpdate({ target: [S.ownerId, S.collection, S.userId], set: { canEdit: v.canEdit } }).returning();
  if (!existing) {
    const owner = await db.query.users.findFirst({ where: eq(schema.users.id, ownerId) });
    const title = `${owner?.displayName ?? "Someone"} shared bookmarks with you: ${v.collection}`;
    await db.insert(schema.notifications).values({ userId: u.id, kind: "bookmarks.shared", title, link: "bookmarks:" });
    await publish({ type: "notification", userId: u.id, title });
  }
  return { id: row!.id, userId: u.id, canEdit: v.canEdit };
}

export async function collectionShares(ownerId: string, collection: string) {
  return getDb().select({ id: S.id, userId: S.userId, canEdit: S.canEdit, name: schema.users.displayName, email: schema.users.email })
    .from(S).innerJoin(schema.users, eq(schema.users.id, S.userId)).where(and(eq(S.ownerId, ownerId), eq(S.collection, collection)));
}

/** Collections this person has shared (for the "shared" marker in their list). */
export async function mySharedCollections(ownerId: string) {
  return (await getDb().selectDistinct({ collection: S.collection }).from(S).where(eq(S.ownerId, ownerId))).map((r) => r.collection);
}

/** The owner removes someone, or the recipient removes it from their own list. */
export async function removeShare(actorId: string, shareId: string) {
  const s = await getDb().query.bookmarkShares.findFirst({ where: eq(S.id, shareId) });
  if (!s || (s.ownerId !== actorId && s.userId !== actorId)) throw notFound("Share");
  await getDb().delete(S).where(eq(S.id, s.id));
  return { ok: true };
}

/** After the owner renames or moves a collection: its shares (and shares of collections inside it) follow. */
export async function renameShares(ownerId: string, from: string, to: string) {
  await getDb().update(S).set({ collection: sql`${to} || substr(${S.collection}, ${from.length + 1})` })
    .where(and(eq(S.ownerId, ownerId), or(eq(S.collection, from), sql`${S.collection} like ${`${likeEscape(from)}/%`}`)));
}

// ---------------------------------------------------------------- recipient side
export async function sharedWithMe(userId: string) {
  return getDb().select({ id: S.id, collection: S.collection, canEdit: S.canEdit, ownerName: schema.users.displayName, ownerEmail: schema.users.email })
    .from(S).innerJoin(schema.users, eq(schema.users.id, S.ownerId)).where(and(eq(S.userId, userId), shareStillValid(S.ownerId, S.userId))).orderBy(schema.users.displayName, S.collection);
}

async function shareFor(userId: string, shareId: string, edit = false) {
  const s = await getDb().query.bookmarkShares.findFirst({ where: and(eq(S.id, shareId), eq(S.userId, userId)) });
  // Only while they're still colleagues (share-scope.ts).
  if (!s || !(await stillColleagues(s.ownerId, userId))) throw notFound("Shared collection");
  if (edit && !s.canEdit) throw new AppError("forbidden", "You can only view this collection");
  return s;
}

export async function sharedBookmarks(userId: string, shareId: string) {
  const s = await shareFor(userId, shareId);
  return getDb().select().from(B).where(inCollection(s.ownerId, s.collection)).orderBy(desc(B.createdAt)).limit(2000);
}

/** Editors keep new and changed bookmarks inside the shared collection; the owner's favourites aren't theirs to change. */
function inside(s: { collection: string }, collection: string) {
  if (!within(collection, s.collection)) throw new AppError("invalid_input", `Bookmarks you add here stay in "${s.collection}" or a collection inside it`);
}

export async function addShared(userId: string, shareId: string, raw: unknown) {
  const s = await shareFor(userId, shareId, true);
  const v = bookmarkInput.parse(raw);
  inside(s, v.collection);
  const [row] = await getDb().insert(B).values({ ...v, favorite: false, userId: s.ownerId }).returning();
  return row!;
}

async function sharedBookmark(userId: string, shareId: string, id: string) {
  const s = await shareFor(userId, shareId, true);
  const b = await getDb().query.bookmarks.findFirst({ where: and(eq(B.id, id), inCollection(s.ownerId, s.collection)) });
  if (!b) throw notFound("Bookmark");
  return { s, b };
}

export async function updateShared(userId: string, shareId: string, id: string, raw: unknown) {
  const { s, b } = await sharedBookmark(userId, shareId, id);
  const v = bookmarkInput.parse(raw);
  inside(s, v.collection);
  const [row] = await getDb().update(B).set({ ...v, favorite: b.favorite }).where(eq(B.id, b.id)).returning();
  return row!;
}

export async function deleteShared(userId: string, shareId: string, id: string) {
  const { b } = await sharedBookmark(userId, shareId, id);
  await getDb().delete(B).where(eq(B.id, b.id));
  return { ok: true };
}

export function registerBookmarkSharingRoutes(route: RouteRegistrar) {
  route("GET", "bookmarks/collection-shares", async ({ user, query }) => collectionShares(user.userId, collectionPath.parse(query.get("collection") ?? "")));
  route("POST", "bookmarks/collection-shares", async ({ user, body }) => shareCollection(user.userId, body));
  route("GET", "bookmarks/my-shared-collections", async ({ user }) => mySharedCollections(user.userId));
  route("DELETE", "bookmarks/collection-shares/:id", async ({ user, params }) => removeShare(user.userId, uuid.parse(params.id)));
  route("GET", "bookmarks/shared", async ({ user }) => sharedWithMe(user.userId));
  route("GET", "bookmarks/shared/:share", async ({ user, params }) => sharedBookmarks(user.userId, uuid.parse(params.share)));
  route("POST", "bookmarks/shared/:share", async ({ user, params, body }) => addShared(user.userId, uuid.parse(params.share), body));
  route("PUT", "bookmarks/shared/:share/:id", async ({ user, params, body }) => updateShared(user.userId, uuid.parse(params.share), uuid.parse(params.id), body));
  route("DELETE", "bookmarks/shared/:share/:id", async ({ user, params }) => deleteShared(user.userId, uuid.parse(params.share), uuid.parse(params.id)));
}
