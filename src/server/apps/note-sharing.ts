/**
 * Notes: sharing a note with colleagues (same organization), to view or to edit.
 *  - The owner keeps the note's colour, pin, notebook and reminder; those are theirs alone.
 *  - Editors can change the title and text, and add or remove files; viewers can read and open files.
 *  - Only the owner deletes the note or changes who it's shared with; a recipient can remove
 *    a shared note from their own list.
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { shareStillValid } from "./share-scope";

type Note = typeof schema.notes.$inferSelect;
export type NoteRole = "owner" | "editor" | "viewer";
export const MAX_NOTE_SHARES = 50;

async function orgOf(userId: string) {
  return (await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) }))?.orgId ?? null;
}

/** The note with the viewer's role on it, or not-found. */
export async function noteFor(userId: string, id: string): Promise<{ note: Note; role: NoteRole }> {
  const note = await getDb().query.notes.findFirst({ where: eq(schema.notes.id, id) });
  if (!note) throw notFound("Note");
  if (note.userId === userId) return { note, role: "owner" };
  // Only while they're still colleagues (share-scope.ts).
  const share = await getDb().query.noteShares.findFirst({ where: and(eq(schema.noteShares.noteId, id), eq(schema.noteShares.userId, userId), shareStillValid(note.userId, userId)) });
  if (!share) throw notFound("Note");
  return { note, role: share.canEdit ? "editor" : "viewer" };
}

/** Notes others shared with this user, with the owner's name and the user's role. */
export async function notesSharedWith(userId: string) {
  const rows = await getDb().select({ note: schema.notes, canEdit: schema.noteShares.canEdit, ownerName: schema.users.displayName, ownerEmail: schema.users.email })
    .from(schema.noteShares)
    .innerJoin(schema.notes, eq(schema.notes.id, schema.noteShares.noteId))
    .innerJoin(schema.users, eq(schema.users.id, schema.notes.userId))
    .where(and(eq(schema.noteShares.userId, userId), shareStillValid(schema.notes.userId, schema.noteShares.userId)));
  return rows.map((r) => ({
    ...r.note, remindAt: null, pinned: false, // the owner's own settings
    role: (r.canEdit ? "editor" : "viewer") as NoteRole, owner: { name: r.ownerName, email: r.ownerEmail },
  }));
}

async function ownNote(userId: string, id: string) {
  const { note, role } = await noteFor(userId, id);
  if (role !== "owner") throw new AppError("forbidden", "Only the note's owner can change who it's shared with");
  return note;
}

export async function noteShares(userId: string, id: string) {
  await ownNote(userId, id);
  return getDb().select({ userId: schema.noteShares.userId, canEdit: schema.noteShares.canEdit, name: schema.users.displayName, email: schema.users.email })
    .from(schema.noteShares).innerJoin(schema.users, eq(schema.users.id, schema.noteShares.userId))
    .where(eq(schema.noteShares.noteId, id));
}

export async function shareNote(ownerId: string, id: string, email: string, canEdit: boolean) {
  const note = await ownNote(ownerId, id);
  const u = await getDb().query.users.findFirst({ where: eq(schema.users.email, email.trim().toLowerCase()) });
  // No organization on either side is not "the same organization".
  const ownerOrg = await orgOf(ownerId);
  if (!u || !ownerOrg || (await orgOf(u.id)) !== ownerOrg) throw new AppError("invalid_input", "Notes can be shared with people in your organization");
  if (u.id === ownerId) throw new AppError("invalid_input", "This is your own note");
  const existing = await getDb().query.noteShares.findFirst({ where: and(eq(schema.noteShares.noteId, id), eq(schema.noteShares.userId, u.id)) });
  if (!existing && (await getDb().select().from(schema.noteShares).where(eq(schema.noteShares.noteId, id))).length >= MAX_NOTE_SHARES) {
    throw new AppError("invalid_input", `A note can be shared with at most ${MAX_NOTE_SHARES} people`);
  }
  await getDb().insert(schema.noteShares).values({ noteId: id, userId: u.id, canEdit })
    .onConflictDoUpdate({ target: [schema.noteShares.noteId, schema.noteShares.userId], set: { canEdit } });
  if (!existing) {
    const owner = await getDb().query.users.findFirst({ where: eq(schema.users.id, ownerId) });
    const title = `${owner?.displayName ?? "Someone"} shared a note with you: ${note.title || "Untitled"}`;
    await getDb().insert(schema.notifications).values({ userId: u.id, kind: "note.shared", title, link: `notes:${id}` });
    await publish({ type: "notification", userId: u.id, title });
  }
  return { userId: u.id, canEdit };
}

/** The owner removes someone, or a recipient removes the note from their own list. */
export async function unshareNote(actorId: string, id: string, userId: string) {
  const { role } = await noteFor(actorId, id);
  if (role !== "owner" && userId !== actorId) throw new AppError("forbidden", "Only the note's owner can change who it's shared with");
  await getDb().delete(schema.noteShares).where(and(eq(schema.noteShares.noteId, id), eq(schema.noteShares.userId, userId)));
}
