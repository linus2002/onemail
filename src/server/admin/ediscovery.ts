/**
 * Admin console → eDiscovery. Super admins only: this reads other people's mail.
 *
 * A case groups saved searches and exports. Searches run across the
 * organization's mailboxes with the normal search language. Opening a
 * message, downloading its source or an attachment, and downloading an
 * export are all audit-logged against the case. Closed cases are read-only
 * and give no access to mail content until reopened.
 */
import { NextResponse } from "next/server";
import { ZipWriter, zipSegment } from "../platform/zip";
import MailComposer from "nodemailer/lib/mail-composer";
import { and, asc, desc, eq, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { blobStore } from "../platform/storage";
import { enqueue, PermanentJobError, type JobHandler } from "../platform/jobs";
import { sha256Hex } from "../security/crypto";
import { parseSearchQuery } from "../mail/search-query";
import { searchConditions } from "../mail/mailbox-service";
import { placeHold } from "./retention";
import { adminContext, type AdminCtx } from "./admin";
import type { RouteRegistrar } from "../api/router";

const uuid = z.string().uuid();
export const EXPORT_QUEUE = "ediscovery.export";
export const MAX_EXPORT_MESSAGES = 10_000;
export const MAX_EXPORT_BYTES = 500 * 1024 * 1024;
const PAGE = 50;

const C = schema.ediscoveryCases, S = schema.ediscoverySearches, E = schema.ediscoveryExports, msg = schema.messages;

export async function discoveryContext(userId: string) {
  const ctx = await adminContext(userId);
  if (!ctx.permissions.has("ediscovery")) throw new AppError("forbidden", "eDiscovery needs the super admin or an admin role that includes it");
  return ctx;
}

const caseSchema = z.object({ name: z.string().trim().min(1).max(120), description: z.string().trim().max(2000).default("") });
const casePatch = z.object({ name: z.string().trim().min(1).max(120), description: z.string().trim().max(2000), status: z.enum(["open", "closed"]) }).partial();
const criteriaSchema = z.object({
  query: z.string().trim().max(1000).default(""),
  allMailboxes: z.boolean().default(true),
  mailboxIds: z.array(uuid).max(5000).default([]),
  includeSpamTrash: z.boolean().default(true),
});
const searchSchema = criteriaSchema.extend({ name: z.string().trim().min(1).max(120) });
const searchPatch = z.object({
  name: z.string().trim().min(1).max(120), query: z.string().trim().max(1000), allMailboxes: z.boolean(),
  mailboxIds: z.array(uuid).max(5000), includeSpamTrash: z.boolean(),
}).partial();
export type Criteria = z.infer<typeof criteriaSchema>;

async function orgCase(ctx: AdminCtx, id: string, needOpen = false) {
  const c = await getDb().query.ediscoveryCases.findFirst({ where: and(eq(C.id, id), eq(C.orgId, ctx.orgId)) });
  if (!c) throw notFound("Case");
  if (needOpen && c.status !== "open") throw new AppError("conflict", "This case is closed. Reopen it to search or view mail.");
  return c;
}

async function caseSearch(caseId: string, id: string) {
  const s = await getDb().query.ediscoverySearches.findFirst({ where: and(eq(S.id, id), eq(S.caseId, caseId)) });
  if (!s) throw notFound("Search");
  return s;
}

async function assertOrgMailboxes(orgId: string, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const rows = await getDb().select({ id: schema.mailboxes.id }).from(schema.mailboxes).where(and(inArray(schema.mailboxes.id, unique), eq(schema.mailboxes.orgId, orgId)));
  if (rows.length !== unique.length) throw new AppError("invalid_input", "Mailboxes must belong to this organization");
}

function validateCriteria(c: Criteria) {
  if (!c.allMailboxes && !c.mailboxIds.length) throw new AppError("invalid_input", "Choose the mailboxes to search");
  const parsed = parseSearchQuery(c.query);
  if (parsed.errors.length) throw new AppError("invalid_input", parsed.errors.join("; "));
  return parsed;
}

/** WHERE for a search: always scoped to the org's mailboxes. */
async function criteriaWhere(orgId: string, c: Criteria): Promise<SQL[]> {
  const parsed = validateCriteria(c);
  const where: SQL[] = [sql`${msg.mailboxId} in (select id from mailboxes where org_id = ${orgId})`];
  if (!c.allMailboxes) where.push(inArray(msg.mailboxId, c.mailboxIds));
  if (!c.includeSpamTrash) where.push(notInArray(schema.folders.kind, ["spam", "trash"]));
  where.push(...(await searchConditions(null, parsed.terms)));
  return where;
}

const encodeCursor = (d: Date, id: string) => Buffer.from(JSON.stringify([d.toISOString(), id])).toString("base64url");
function decodeCursor(c?: string | null): [Date, string] | null {
  if (!c) return null;
  try {
    const v = JSON.parse(Buffer.from(c, "base64url").toString()) as unknown;
    if (Array.isArray(v) && typeof v[0] === "string" && typeof v[1] === "string" && uuid.safeParse(v[1]).success) return [new Date(v[0]), v[1]];
  } catch { /* fallthrough */ }
  throw new AppError("invalid_input", "Invalid cursor");
}

function baseSelect() {
  return getDb().select({
    id: msg.id, mailboxId: msg.mailboxId, address: schema.mailboxes.address, owner: schema.mailboxes.displayName,
    folder: schema.folders.name, folderKind: schema.folders.kind, subject: msg.subject, fromAddress: msg.fromAddress, fromName: msg.fromName,
    toList: msg.toList, ccList: msg.ccList, snippet: msg.snippet, receivedAt: msg.receivedAt, sizeBytes: msg.sizeBytes, hasAttachments: msg.hasAttachments,
    direction: msg.direction, messageIdHeader: msg.messageIdHeader, rawBlobKey: msg.rawBlobKey,
  }).from(msg)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, msg.mailboxId))
    .innerJoin(schema.folders, eq(schema.folders.id, msg.folderId));
}

export async function countMatches(orgId: string, c: Criteria) {
  const where = await criteriaWhere(orgId, c);
  const [r] = await getDb().select({ n: sql<number>`count(*)::int`, bytes: sql<number>`coalesce(sum(${msg.sizeBytes}),0)::float8` }).from(msg)
    .innerJoin(schema.folders, eq(schema.folders.id, msg.folderId)).where(and(...where));
  return { count: r?.n ?? 0, bytes: r?.bytes ?? 0 };
}

export async function searchPage(orgId: string, c: Criteria, cursor?: string | null, limit = PAGE) {
  const where = await criteriaWhere(orgId, c);
  const cur = decodeCursor(cursor);
  if (cur) where.push(sql`(${msg.receivedAt}, ${msg.id}) < (${cur[0]}, ${cur[1]})`);
  const rows = await baseSelect().where(and(...where)).orderBy(desc(msg.receivedAt), desc(msg.id)).limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map(({ rawBlobKey: _r, ...r }) => r),
    nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.receivedAt, page[page.length - 1]!.id) : null,
  };
}

// ================================================================ cases
export async function listCases(ctx: AdminCtx) {
  const db = getDb();
  const rows = await db.select({ c: C, by: schema.users.displayName }).from(C).leftJoin(schema.users, eq(schema.users.id, C.createdBy)).where(eq(C.orgId, ctx.orgId)).orderBy(asc(C.status), desc(C.updatedAt));
  const counts = rows.length ? await db.select({ caseId: S.caseId, n: sql<number>`count(*)::int` }).from(S).where(inArray(S.caseId, rows.map((r) => r.c.id))).groupBy(S.caseId) : [];
  return rows.map((r) => ({ ...r.c, createdByName: r.by, searches: counts.find((x) => x.caseId === r.c.id)?.n ?? 0 }));
}

export async function createCase(ctx: AdminCtx, raw: unknown) {
  const v = caseSchema.parse(raw);
  const [c] = await getDb().insert(C).values({ orgId: ctx.orgId, name: v.name, description: v.description, createdBy: ctx.userId }).returning();
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.case_create", targetType: "ediscovery_case", targetId: c!.id, meta: { name: v.name } });
  return c!;
}

export async function getCase(ctx: AdminCtx, id: string) {
  const c = await orgCase(ctx, id);
  const db = getDb();
  const [searches, exports] = await Promise.all([
    db.select().from(S).where(eq(S.caseId, c.id)).orderBy(asc(S.createdAt)),
    db.select({ e: E, by: schema.users.displayName }).from(E).leftJoin(schema.users, eq(schema.users.id, E.createdBy)).where(eq(E.caseId, c.id)).orderBy(desc(E.createdAt)),
  ]);
  return {
    case: c, searches,
    exports: exports.map(({ e, by }) => ({ id: e.id, searchId: e.searchId, criteria: e.criteria, status: e.status, messageCount: e.messageCount, sizeBytes: e.sizeBytes, error: e.error, createdAt: e.createdAt, finishedAt: e.finishedAt, createdByName: by })),
  };
}

export async function updateCase(ctx: AdminCtx, id: string, raw: unknown) {
  const c = await orgCase(ctx, id);
  const v = casePatch.parse(raw);
  const closing = v.status && v.status !== c.status;
  await getDb().update(C).set({ ...v, ...(closing ? { closedAt: v.status === "closed" ? new Date() : null } : {}), updatedAt: new Date() }).where(eq(C.id, c.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: closing ? (v.status === "closed" ? "admin.ediscovery.case_close" : "admin.ediscovery.case_reopen") : "admin.ediscovery.case_update", targetType: "ediscovery_case", targetId: c.id, meta: { name: v.name ?? c.name } });
}

export async function deleteCase(ctx: AdminCtx, id: string) {
  const c = await orgCase(ctx, id);
  if (c.status !== "closed") throw new AppError("conflict", "Close the case before deleting it");
  await getDb().delete(C).where(eq(C.id, c.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.case_delete", targetType: "ediscovery_case", targetId: c.id, meta: { name: c.name } });
}

// ================================================================ searches
export async function createSearch(ctx: AdminCtx, caseId: string, raw: unknown) {
  const c = await orgCase(ctx, caseId, true);
  const v = searchSchema.parse(raw);
  validateCriteria(v);
  await assertOrgMailboxes(ctx.orgId, v.allMailboxes ? [] : v.mailboxIds);
  const [s] = await getDb().insert(S).values({ caseId: c.id, name: v.name, query: v.query, allMailboxes: v.allMailboxes, mailboxIds: v.allMailboxes ? [] : [...new Set(v.mailboxIds)], includeSpamTrash: v.includeSpamTrash }).returning();
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.search_create", targetType: "ediscovery_case", targetId: c.id, meta: { name: c.name, search: v.name, query: v.query } });
  return s!;
}

export async function updateSearch(ctx: AdminCtx, caseId: string, searchId: string, raw: unknown) {
  const c = await orgCase(ctx, caseId, true);
  const s = await caseSearch(c.id, searchId);
  const v = searchPatch.parse(raw);
  const next = { query: v.query ?? s.query, allMailboxes: v.allMailboxes ?? s.allMailboxes, mailboxIds: v.mailboxIds ?? s.mailboxIds, includeSpamTrash: v.includeSpamTrash ?? s.includeSpamTrash };
  validateCriteria(next);
  await assertOrgMailboxes(ctx.orgId, next.allMailboxes ? [] : next.mailboxIds);
  await getDb().update(S).set({ ...v, mailboxIds: next.allMailboxes ? [] : [...new Set(next.mailboxIds)], lastCount: null, updatedAt: new Date() }).where(eq(S.id, s.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.search_update", targetType: "ediscovery_case", targetId: c.id, meta: { name: c.name, search: v.name ?? s.name, query: next.query } });
}

export async function deleteSearch(ctx: AdminCtx, caseId: string, searchId: string) {
  const c = await orgCase(ctx, caseId);
  const s = await caseSearch(c.id, searchId);
  await getDb().delete(S).where(eq(S.id, s.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.search_delete", targetType: "ediscovery_case", targetId: c.id, meta: { name: c.name, search: s.name } });
}

export async function runSearch(ctx: AdminCtx, caseId: string, searchId: string, cursor?: string | null) {
  const c = await orgCase(ctx, caseId, true);
  const s = await caseSearch(c.id, searchId);
  const page = await searchPage(ctx.orgId, s, cursor);
  let total: { count: number; bytes: number } | undefined;
  if (!cursor) {
    total = await countMatches(ctx.orgId, s);
    await getDb().update(S).set({ lastRunAt: new Date(), lastCount: total.count }).where(eq(S.id, s.id));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.search_run", targetType: "ediscovery_case", targetId: c.id, meta: { name: c.name, search: s.name, query: s.query, matches: total.count } });
  }
  const review = page.items.length ? await getDb().select({ messageId: schema.ediscoveryReview.messageId, tag: schema.ediscoveryReview.tag }).from(schema.ediscoveryReview)
    .where(and(eq(schema.ediscoveryReview.caseId, c.id), inArray(schema.ediscoveryReview.messageId, page.items.map((i) => i.id)))) : [];
  const tagOf = new Map(review.map((r) => [r.messageId, r.tag]));
  return { ...page, items: page.items.map((i) => ({ ...i, reviewTag: tagOf.get(i.id) ?? null })), total };
}

export const REVIEW_TAGS = ["relevant", "not_relevant", "privileged", "follow_up"] as const;

/** Tag a message within a case (or clear the tag). The case must be open and the message the organization's. */
export async function setReviewTag(ctx: AdminCtx, caseId: string, messageId: string, tag: (typeof REVIEW_TAGS)[number] | null) {
  const c = await orgCase(ctx, caseId, true);
  const owned = await baseSelect().where(and(eq(msg.id, messageId), eq(schema.mailboxes.orgId, ctx.orgId))).limit(1);
  if (!owned.length) throw notFound("Message");
  const db = getDb();
  if (tag) await db.insert(schema.ediscoveryReview).values({ caseId: c.id, messageId, tag, taggedBy: ctx.userId }).onConflictDoUpdate({ target: [schema.ediscoveryReview.caseId, schema.ediscoveryReview.messageId], set: { tag, taggedBy: ctx.userId, updatedAt: new Date() } });
  else await db.delete(schema.ediscoveryReview).where(and(eq(schema.ediscoveryReview.caseId, c.id), eq(schema.ediscoveryReview.messageId, messageId)));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.review_tag", targetType: "ediscovery_case", targetId: c.id, meta: { messageId, tag } });
  return { ok: true };
}

// ================================================================ content access (audited)
async function caseMessage(ctx: AdminCtx, caseId: string, messageId: string) {
  const c = await orgCase(ctx, caseId, true);
  const row = await baseSelect().where(and(eq(msg.id, messageId), eq(schema.mailboxes.orgId, ctx.orgId))).limit(1);
  if (!row[0]) throw notFound("Message");
  return { c, m: row[0] };
}

export async function viewMessage(ctx: AdminCtx, caseId: string, messageId: string) {
  const { c, m } = await caseMessage(ctx, caseId, messageId);
  const db = getDb();
  const full = await db.query.messages.findFirst({ where: eq(msg.id, m.id), columns: { textBody: true, htmlBody: true, bccList: true, sentAt: true, headers: true } });
  const atts = await db.select({ id: schema.attachments.id, filename: schema.attachments.filename, contentType: schema.attachments.contentType, sizeBytes: schema.attachments.sizeBytes, contentId: schema.attachments.contentId, isInline: schema.attachments.isInline })
    .from(schema.attachments).where(eq(schema.attachments.messageId, m.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.message_view", targetType: "message", targetId: m.id, meta: { name: c.name, caseId: c.id, address: m.address, subject: m.subject.slice(0, 200) } });
  const { rawBlobKey, ...rest } = m;
  return { ...rest, ...full, hasSource: Boolean(rawBlobKey), attachments: atts };
}

async function messageSource(m: { id: string; rawBlobKey: string | null }): Promise<Buffer> {
  if (m.rawBlobKey) return blobStore().get(m.rawBlobKey);
  // Drafts are stored without a raw copy: rebuild a faithful MIME message from the stored fields.
  const full = await getDb().query.messages.findFirst({ where: eq(msg.id, m.id) });
  if (!full) throw notFound("Message");
  const list = (l: { name?: string; address: string }[]) => l.map((a) => (a.name ? { name: a.name, address: a.address } : a.address));
  return new MailComposer({
    from: full.fromAddress ? { name: full.fromName ?? "", address: full.fromAddress } : undefined, to: list(full.toList), cc: list(full.ccList), bcc: list(full.bccList),
    subject: full.subject, text: full.textBody ?? undefined, html: full.htmlBody ?? undefined, date: full.sentAt ?? full.receivedAt,
    messageId: full.messageIdHeader ? `<${full.messageIdHeader.replace(/^<|>$/g, "")}>` : undefined, keepBcc: true,
  } as ConstructorParameters<typeof MailComposer>[0]).compile().build();
}

// ================================================================ legal hold
export async function holdCustodians(ctx: AdminCtx, caseId: string, mailboxIds: string[]) {
  const c = await orgCase(ctx, caseId, true);
  return placeHold(ctx, mailboxIds, `eDiscovery case: ${c.name}`.slice(0, 300));
}

// ================================================================ exports
export async function createExport(ctx: AdminCtx, caseId: string, searchId: string) {
  const c = await orgCase(ctx, caseId, true);
  const s = await caseSearch(c.id, searchId);
  const criteria: Criteria = { query: s.query, allMailboxes: s.allMailboxes, mailboxIds: s.mailboxIds, includeSpamTrash: s.includeSpamTrash };
  const { count, bytes } = await countMatches(ctx.orgId, criteria);
  if (!count) throw new AppError("invalid_input", "This search has no matching mail to export");
  if (count > MAX_EXPORT_MESSAGES) throw new AppError("invalid_input", `Exports are limited to ${MAX_EXPORT_MESSAGES.toLocaleString("en")} messages. This search matches ${count.toLocaleString("en")}; narrow it, or split it into several searches.`);
  if (bytes > MAX_EXPORT_BYTES) throw new AppError("invalid_input", "This search matches more than 500 MB of mail. Narrow it, or split it into several searches.");
  const db = getDb();
  const [e] = await db.transaction(async (tx) => {
    const rows = await tx.insert(E).values({ caseId: c.id, searchId: s.id, criteria: { ...criteria, name: s.name }, createdBy: ctx.userId }).returning();
    await enqueue(EXPORT_QUEUE, { exportId: rows[0]!.id }, { tx, maxAttempts: 3 });
    return rows;
  });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.export_create", targetType: "ediscovery_case", targetId: c.id, meta: { name: c.name, search: s.name, messages: count } });
  return { id: e!.id, messages: count };
}

/** mboxrd: escape body lines that start with (">"*)"From " so readers don't split the message there. */
export function mboxEntry(raw: Buffer, date: Date): Buffer {
  const body = raw.toString("latin1").replace(/(^|\n)(>*From )/g, "$1>$2");
  // asctime ("Thu Jan  2 03:04:05 2025"), which mbox readers expect on the separator line
  const [wd, d, mon, y, time] = date.toUTCString().replace(",", "").split(" ");
  const sep = `From MAILER-DAEMON ${wd} ${mon} ${String(Number(d)).padStart(2, " ")} ${time} ${y}\n`;
  return Buffer.concat([Buffer.from(sep, "latin1"), Buffer.from(body, "latin1"), Buffer.from(body.endsWith("\n") ? "\n" : "\n\n", "latin1")]);
}

const csvCell = (v: unknown) => {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const exportJob: JobHandler = async (payload) => {
  const db = getDb();
  const id = String(payload.exportId ?? "");
  const [e] = await db.update(E).set({ status: "running" }).where(and(eq(E.id, id), inArray(E.status, ["pending", "running"]))).returning();
  if (!e) return;
  const c = await db.query.ediscoveryCases.findFirst({ where: eq(C.id, e.caseId) });
  if (!c) return;
  try {
    const criteria = criteriaSchema.parse(e.criteria);
    const parts: Buffer[] = [];
    // The same messages as .eml files, by mailbox and folder, for Outlook (drag and drop) and review tools.
    const zip = new ZipWriter();
    const manifest = [["Number", "Mailbox", "Owner", "Folder", "Date", "From", "To", "Cc", "Subject", "Size (bytes)", "Attachments", "Message-ID", "SHA-256"].join(",")];
    let cursor: string | null = null, n = 0, size = 0;
    do {
      const page: Awaited<ReturnType<typeof searchPage>> = await searchPage(c.orgId, criteria, cursor, 200);
      if (!page.items.length) break;
      const keys = await db.select({ id: msg.id, rawBlobKey: msg.rawBlobKey }).from(msg).where(inArray(msg.id, page.items.map((i) => i.id)));
      for (const item of page.items) {
        const raw = await messageSource({ id: item.id, rawBlobKey: keys.find((k) => k.id === item.id)?.rawBlobKey ?? null });
        n++; size += raw.length;
        if (n > MAX_EXPORT_MESSAGES || size > MAX_EXPORT_BYTES) throw new PermanentJobError("The search now matches more mail than an export can hold. Narrow it and export again.");
        parts.push(mboxEntry(raw, item.receivedAt));
        zip.add(`${zipSegment(item.address)}/${item.folder.split("/").map((f) => zipSegment(f)).join("/")}/${String(n).padStart(5, "0")} ${zipSegment(item.subject || "(no subject)", 60)}.eml`, raw, item.receivedAt);
        const addrs = (l: { name?: string; address: string }[]) => l.map((a) => a.address).join("; ");
        manifest.push([n, item.address, item.owner, item.folder, item.receivedAt.toISOString(), item.fromAddress, addrs(item.toList), addrs(item.ccList), item.subject, raw.length, item.hasAttachments ? "yes" : "no", item.messageIdHeader, sha256Hex(raw)].map(csvCell).join(","));
      }
      cursor = page.nextCursor;
    } while (cursor);
    const mbox = await blobStore().put(Buffer.concat(parts));
    const manifestCsv = Buffer.from(`﻿${manifest.join("\r\n")}\r\n`, "utf8");
    const man = await blobStore().put(manifestCsv);
    zip.add("manifest.csv", manifestCsv);
    const zipped = await blobStore().put(zip.finish());
    await db.update(E).set({ status: "done", messageCount: n, sizeBytes: mbox.size, blobKey: mbox.key, manifestBlobKey: man.key, zipBlobKey: zipped.key, finishedAt: new Date(), error: null }).where(eq(E.id, e.id));
  } catch (err) {
    const message = (err as Error).message.slice(0, 500);
    if (err instanceof PermanentJobError) {
      await db.update(E).set({ status: "failed", error: message, finishedAt: new Date() }).where(eq(E.id, e.id));
      return;
    }
    await db.update(E).set({ status: "pending", error: message }).where(eq(E.id, e.id));
    throw err;
  }
};

export async function exportFile(ctx: AdminCtx, caseId: string, exportId: string, kind: "mbox" | "manifest" | "zip") {
  const c = await orgCase(ctx, caseId, true);
  const e = await getDb().query.ediscoveryExports.findFirst({ where: and(eq(E.id, exportId), eq(E.caseId, c.id)) });
  if (!e) throw notFound("Export");
  const key = kind === "mbox" ? e.blobKey : kind === "zip" ? e.zipBlobKey : e.manifestBlobKey;
  if (e.status !== "done") throw new AppError("conflict", "This export is not ready yet");
  if (!key) throw new AppError("not_found", "This export was made before ZIP files were available. Export the search again to get one.");
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.export_download", targetType: "ediscovery_export", targetId: e.id, meta: { name: c.name, file: kind, messages: e.messageCount } });
  const base = `${c.name.replace(/[^\w.-]+/g, "-").slice(0, 60) || "case"}-${e.createdAt.toISOString().slice(0, 10)}`;
  const file = { mbox: [`${base}.mbox`, "application/mbox"], zip: [`${base}-eml.zip`, "application/zip"], manifest: [`${base}-manifest.csv`, "text/csv; charset=utf-8"] }[kind];
  return { data: await blobStore().get(key), filename: file[0]!, type: file[1]! };
}

export async function deleteExport(ctx: AdminCtx, caseId: string, exportId: string) {
  const c = await orgCase(ctx, caseId);
  const e = await getDb().query.ediscoveryExports.findFirst({ where: and(eq(E.id, exportId), eq(E.caseId, c.id)) });
  if (!e) throw notFound("Export");
  await getDb().delete(E).where(eq(E.id, e.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.export_delete", targetType: "ediscovery_export", targetId: e.id, meta: { name: c.name } });
}

// ================================================================ routes
const download = (data: Buffer, filename: string, type: string, inline = false) => new NextResponse(new Uint8Array(data), { headers: {
  "Content-Type": type, "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
  "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
} });

export function registerEdiscoveryRoutes(route: RouteRegistrar) {
  const c = (userId: string) => discoveryContext(userId);
  route("GET", "admin/ediscovery/cases", async ({ user }) => listCases(await c(user.userId)));
  // Preserved copies of deleted mail (when Retention → "Keep copies of deleted mail" is on).
  route("GET", "admin/ediscovery/preserved", async ({ user, query }) => {
    const ctx = await c(user.userId);
    const P = schema.preservedMessages;
    const q = query.get("q")?.trim();
    const like = q ? `%${q.replace(/[\\%_]/g, (ch) => "\\" + ch)}%` : null;
    return getDb().select({ id: P.id, mailbox: P.mailboxAddress, subject: P.subject, from: P.fromAddress, receivedAt: P.receivedAt, deletedAt: P.deletedAt, expiresAt: P.expiresAt, sizeBytes: P.sizeBytes })
      .from(P).where(and(eq(P.orgId, ctx.orgId), like ? sql`(${P.subject} ilike ${like} or ${P.fromAddress} ilike ${like} or ${P.mailboxAddress} ilike ${like})` : undefined))
      .orderBy(desc(P.deletedAt)).limit(500);
  });
  route("GET", "admin/ediscovery/preserved/:id/eml", async ({ user, params }) => {
    const ctx = await c(user.userId);
    const row = await getDb().query.preservedMessages.findFirst({ where: and(eq(schema.preservedMessages.id, uuid.parse(params.id)), eq(schema.preservedMessages.orgId, ctx.orgId)) });
    if (!row) throw notFound("Preserved message");
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.preserved_download", targetType: "preserved_message", targetId: row.id, meta: { mailbox: row.mailboxAddress, subject: row.subject } });
    return new NextResponse(new Uint8Array(await blobStore().get(row.rawBlobKey)), { headers: {
      "Content-Type": "message/rfc822", "Content-Disposition": `attachment; filename="preserved-${row.id}.eml"`, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    } });
  }, { raw: true });
  route("POST", "admin/ediscovery/cases", async ({ user, body }) => createCase(await c(user.userId), body));
  route("GET", "admin/ediscovery/cases/:id", async ({ user, params }) => getCase(await c(user.userId), uuid.parse(params.id)));
  route("PATCH", "admin/ediscovery/cases/:id", async ({ user, params, body }) => { await updateCase(await c(user.userId), uuid.parse(params.id), body); return { ok: true }; });
  route("DELETE", "admin/ediscovery/cases/:id", async ({ user, params }) => { await deleteCase(await c(user.userId), uuid.parse(params.id)); return { ok: true }; });
  route("POST", "admin/ediscovery/cases/:id/holds", async ({ user, params, body }) => holdCustodians(await c(user.userId), uuid.parse(params.id), z.object({ mailboxIds: z.array(uuid).min(1).max(5000) }).parse(body).mailboxIds));

  route("POST", "admin/ediscovery/cases/:id/searches", async ({ user, params, body }) => createSearch(await c(user.userId), uuid.parse(params.id), body));
  route("PATCH", "admin/ediscovery/cases/:id/searches/:sid", async ({ user, params, body }) => { await updateSearch(await c(user.userId), uuid.parse(params.id), uuid.parse(params.sid), body); return { ok: true }; });
  route("DELETE", "admin/ediscovery/cases/:id/searches/:sid", async ({ user, params }) => { await deleteSearch(await c(user.userId), uuid.parse(params.id), uuid.parse(params.sid)); return { ok: true }; });
  route("PUT", "admin/ediscovery/cases/:id/review/:messageId", async ({ user, params, body }) =>
    setReviewTag(await c(user.userId), uuid.parse(params.id), uuid.parse(params.messageId), z.object({ tag: z.enum(REVIEW_TAGS).nullable() }).parse(body).tag));
  route("GET", "admin/ediscovery/cases/:id/searches/:sid/results", async ({ user, params, query }) => runSearch(await c(user.userId), uuid.parse(params.id), uuid.parse(params.sid), query.get("cursor")));
  route("POST", "admin/ediscovery/cases/:id/searches/:sid/export", async ({ user, params }) => createExport(await c(user.userId), uuid.parse(params.id), uuid.parse(params.sid)));

  route("GET", "admin/ediscovery/cases/:id/messages/:mid", async ({ user, params }) => viewMessage(await c(user.userId), uuid.parse(params.id), uuid.parse(params.mid)));
  route("GET", "admin/ediscovery/cases/:id/messages/:mid/source", async ({ user, params }) => {
    const ctx = await c(user.userId);
    const { c: cs, m } = await caseMessage(ctx, uuid.parse(params.id), uuid.parse(params.mid));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.message_download", targetType: "message", targetId: m.id, meta: { name: cs.name, caseId: cs.id, address: m.address } });
    return download(await messageSource(m), `message-${m.id}.eml`, "message/rfc822");
  }, { raw: true });
  route("GET", "admin/ediscovery/cases/:id/messages/:mid/attachments/:aid", async ({ user, params, query }) => {
    const ctx = await c(user.userId);
    const { c: cs, m } = await caseMessage(ctx, uuid.parse(params.id), uuid.parse(params.mid));
    const att = await getDb().query.attachments.findFirst({ where: and(eq(schema.attachments.id, uuid.parse(params.aid)), eq(schema.attachments.messageId, m.id)) });
    if (!att) throw notFound("Attachment");
    // Inline images are shown in the viewer (logged with the message view); real downloads are logged separately.
    const inlineImage = query.get("inline") === "1" && att.isInline && /^image\/(png|jpe?g|gif|webp)$/i.test(att.contentType);
    if (!inlineImage) await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.ediscovery.attachment_download", targetType: "message", targetId: m.id, meta: { name: cs.name, caseId: cs.id, address: m.address, filename: att.filename } });
    return download(await blobStore().get(att.blobKey), att.filename, inlineImage ? att.contentType : "application/octet-stream", inlineImage);
  }, { raw: true });

  route("GET", "admin/ediscovery/cases/:id/exports/:eid/:file", async ({ user, params }) => {
    const file = z.enum(["mbox", "manifest", "zip"]).parse(params.file);
    const f = await exportFile(await c(user.userId), uuid.parse(params.id), uuid.parse(params.eid), file);
    return download(f.data, f.filename, f.type);
  }, { raw: true });
  route("DELETE", "admin/ediscovery/cases/:id/exports/:eid", async ({ user, params }) => { await deleteExport(await c(user.userId), uuid.parse(params.id), uuid.parse(params.eid)); return { ok: true }; });
}
