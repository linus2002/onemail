/**
 * Saved searches: a name plus a search query (the same language as the search box, see search-query.ts).
 * They belong to the mailbox, so everyone who can open a shared mailbox sees the same list.
 * Reading needs "read"; adding, renaming and removing need "write", like folders and tags.
 */
import { and, asc, count, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { publish } from "../platform/realtime";
import { parseSearchQuery } from "./search-query";

export const MAX_SAVED_SEARCHES = 50;
const S = schema.savedSearches;

const nameSchema = z.string().trim().min(1, "Give the search a name").max(60, "Names can be up to 60 characters");
const querySchema = z.string().trim().min(1, "There is no search to save").max(1000, "The search is too long to save")
  .superRefine((q, ctx) => {
    const { errors } = parseSearchQuery(q);
    if (errors.length) ctx.addIssue({ code: "custom", message: errors.join("; ") });
  });
export const savedSearchInput = z.object({ name: nameSchema, query: querySchema });
export const savedSearchPatch = z.object({ name: nameSchema, query: querySchema }).partial()
  .refine((v) => v.name !== undefined || v.query !== undefined, "Nothing to change");

const isUnique = (e: unknown) => String((e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code) === "23505";
const duplicate = () => new AppError("conflict", "A saved search with this name already exists");
// Saved searches are listed in the folder pane, so the folder-pane event refreshes them in open clients.
const changed = (mailboxId: string) => publish({ type: "folders.changed", mailboxId });

export async function listSavedSearches(mailboxId: string) {
  return getDb().select({ id: S.id, name: S.name, query: S.query, createdAt: S.createdAt }).from(S)
    .where(eq(S.mailboxId, mailboxId)).orderBy(asc(sql`lower(${S.name})`));
}

export async function createSavedSearch(mailboxId: string, raw: unknown) {
  const v = savedSearchInput.parse(raw);
  const db = getDb();
  try {
    return await db.transaction(async (tx) => {
      // Serialize creates per mailbox so the cap holds under concurrent requests.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`saved_searches:${mailboxId}`}))`);
      const [{ n }] = await tx.select({ n: count() }).from(S).where(eq(S.mailboxId, mailboxId)) as [{ n: number }];
      if (n >= MAX_SAVED_SEARCHES) throw new AppError("invalid_input", `You can keep up to ${MAX_SAVED_SEARCHES} saved searches. Remove one first.`);
      const [row] = await tx.insert(S).values({ mailboxId, ...v }).returning({ id: S.id, name: S.name, query: S.query, createdAt: S.createdAt });
      return row!;
    }).then(async (row) => { await changed(mailboxId); return row; });
  } catch (e) {
    if (isUnique(e)) throw duplicate();
    throw e;
  }
}

export async function updateSavedSearch(mailboxId: string, id: string, raw: unknown) {
  const v = savedSearchPatch.parse(raw);
  try {
    const rows = await getDb().update(S).set(v).where(and(eq(S.id, id), eq(S.mailboxId, mailboxId)))
      .returning({ id: S.id, name: S.name, query: S.query, createdAt: S.createdAt });
    if (!rows.length) throw notFound("Saved search");
    await changed(mailboxId);
    return rows[0]!;
  } catch (e) {
    if (isUnique(e)) throw duplicate();
    throw e;
  }
}

export async function deleteSavedSearch(mailboxId: string, id: string) {
  const rows = await getDb().delete(S).where(and(eq(S.id, id), eq(S.mailboxId, mailboxId))).returning({ id: S.id });
  if (!rows.length) throw notFound("Saved search");
  await changed(mailboxId);
}
