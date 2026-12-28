/**
 * Text snippets (migration 0122): reusable pieces of text a person puts into a message from the composer's Snippets
 * button or by typing "#" and the snippet's name. Personal snippets belong to one person (Settings → Snippets);
 * shared ones belong to the organization and are managed by administrators with the Mail policies permission.
 *
 * The text is kept as sanitized HTML (the same rules as received mail, remote images allowed) and a plain-text copy
 * for the plain-text editor and the suggestion list.
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { pgTable, text, timestamp, uuid, index } from "drizzle-orm/pg-core";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { membershipOf } from "../auth/security-policy";
import { htmlToText, sanitizeEmailHtml } from "./sanitize";

export const textSnippets = pgTable("text_snippets", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull().references(() => schema.organizations.id, { onDelete: "cascade" }),
  /** null: shared with the whole organization. */
  ownerUserId: uuid("owner_user_id").references(() => schema.users.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  html: text("html").notNull(),
  text: text("text").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("text_snippets_owner_idx").on(t.ownerUserId), index("text_snippets_org_idx").on(t.orgId)]);

export const MAX_SNIPPETS = 200;
/** A name is typed after "#": letters, digits, "-", "_" and "." only. */
export const SNIPPET_NAME = /^[\p{L}\p{N}_.-]{1,40}$/u;
export const BAD_NAME = "Use letters, digits, - _ or . in a snippet's name (no spaces), at most 40 characters";

export const snippetInput = z.object({
  name: z.string().trim().max(200),
  html: z.string().max(50_000),
});

export type Snippet = { id: string; name: string; html: string; text: string; shared: boolean; updatedAt: string };

const view = (r: typeof textSnippets.$inferSelect): Snippet => ({ id: r.id, name: r.name, html: r.html, text: r.text, shared: r.ownerUserId === null, updatedAt: r.updatedAt.toISOString() });

async function orgOf(userId: string) {
  const orgId = (await membershipOf(userId))?.orgId;
  if (!orgId) throw new AppError("forbidden", "Snippets need an organization account");
  return orgId;
}

function clean(raw: unknown) {
  const v = snippetInput.parse(raw);
  if (!SNIPPET_NAME.test(v.name)) throw new AppError("invalid_input", BAD_NAME);
  const html = sanitizeEmailHtml(v.html, { allowRemoteImages: true }).html.trim();
  const plain = htmlToText(html).trim();
  if (!plain && !/<img\b/i.test(html)) throw new AppError("invalid_input", "Write the snippet's text first");
  return { name: v.name, html, text: plain.slice(0, 20_000) };
}

/** The person's own snippets and the organization's shared ones (own first), by name. */
export async function listSnippets(userId: string): Promise<Snippet[]> {
  const orgId = await orgOf(userId);
  const t = textSnippets;
  const rows = await getDb().select().from(t)
    .where(and(eq(t.orgId, orgId), sql`(${t.ownerUserId} = ${userId} or ${t.ownerUserId} is null)`))
    .orderBy(sql`${t.ownerUserId} is null`, asc(sql`lower(${t.name})`)).limit(MAX_SNIPPETS * 2);
  return rows.map(view);
}

/** The organization's shared snippets (admin console). */
export async function listSharedSnippets(orgId: string): Promise<Snippet[]> {
  const t = textSnippets;
  return (await getDb().select().from(t).where(and(eq(t.orgId, orgId), isNull(t.ownerUserId))).orderBy(asc(sql`lower(${t.name})`)).limit(MAX_SNIPPETS)).map(view);
}

/** owner null: a shared snippet of the organization. */
async function nameTaken(orgId: string, owner: string | null, name: string, except?: string) {
  const t = textSnippets;
  const r = await getDb().select({ id: t.id }).from(t)
    .where(and(eq(t.orgId, orgId), owner ? eq(t.ownerUserId, owner) : isNull(t.ownerUserId), sql`lower(${t.name}) = lower(${name})`, except ? sql`${t.id} <> ${except}` : undefined)).limit(1);
  return r.length > 0;
}

export async function saveSnippet(scope: { orgId: string; owner: string | null }, raw: unknown, id?: string): Promise<Snippet> {
  const v = clean(raw);
  const t = textSnippets, db = getDb();
  const mine = and(eq(t.orgId, scope.orgId), scope.owner ? eq(t.ownerUserId, scope.owner) : isNull(t.ownerUserId));
  if (await nameTaken(scope.orgId, scope.owner, v.name, id)) throw new AppError("conflict", "There's already a snippet with this name");
  if (id) {
    const [row] = await db.update(t).set({ ...v, updatedAt: new Date() }).where(and(eq(t.id, id), mine)).returning();
    if (!row) throw notFound("Snippet");
    return view(row);
  }
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(t).where(mine) as [{ n: number }];
  if (n >= MAX_SNIPPETS) throw new AppError("invalid_input", `You can have at most ${MAX_SNIPPETS} snippets. Delete one you no longer use.`);
  const [row] = await db.insert(t).values({ orgId: scope.orgId, ownerUserId: scope.owner, ...v }).returning();
  return view(row!);
}

export async function deleteSnippet(scope: { orgId: string; owner: string | null }, id: string) {
  const t = textSnippets;
  const r = await getDb().delete(t).where(and(eq(t.id, id), eq(t.orgId, scope.orgId), scope.owner ? eq(t.ownerUserId, scope.owner) : isNull(t.ownerUserId))).returning({ id: t.id });
  if (!r.length) throw notFound("Snippet");
}

/** A person's own snippets. */
export const personalScope = async (userId: string) => ({ orgId: await orgOf(userId), owner: userId });
