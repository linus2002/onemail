/**
 * Mail merge: one message personalized for each row of a spreadsheet (CSV with a header row and an
 * email column). {{column}} in the subject and body is replaced with that row's value ({{email}} too).
 *
 * Each recipient gets their own message through the normal send path (sendMessage): mail policy,
 * outgoing filters, disclaimers, DKIM, S/MIME and the mailbox's sending limits all apply, and each copy
 * lands in Sent. A background job (merge.send) sends them a few seconds apart; when the mailbox's
 * hourly or daily limit is reached it pauses and carries on by itself later. The report shows, per
 * recipient, whether the message was delivered, is waiting, or bounced.
 */
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { numEnv } from "../env";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { enqueue } from "../platform/jobs";
import { requireMailbox, type MailboxContext } from "../auth/authz";
import { parseCsvRows } from "../apps/formats";
import { isValidEmail } from "./address";
import { sendMessage } from "./compose-service";

export const MERGE_QUEUE = "merge.send";
export const MAX_MERGE_ROWS = 2000;
export const MAX_MERGE_COLUMNS = 200;
const MAX_MERGE_CSV_CHARS = 5 * 1024 * 1024;
const GAP_MS = numEnv("MERGE_SEND_GAP_MS", 2000, { min: 0 });
const BATCH = 25;

/** Reads a CSV: the header row names the fields; one column must hold the email address. */
export function parseMergeCsv(csv: string): { columns: string[]; emailColumn: string; rows: { email: string; fields: Record<string, string> }[]; skipped: number } {
  if (csv.length > MAX_MERGE_CSV_CHARS) throw new AppError("invalid_input", "The file is too large for a mail merge (5 MB at most)");
  const all = parseCsvRows(csv.replace(/^﻿/, ""));
  if (all.length < 2) throw new AppError("invalid_input", "The file needs a header row and at least one recipient");
  if (all[0]!.length > MAX_MERGE_COLUMNS) throw new AppError("invalid_input", `A mail merge file can have at most ${MAX_MERGE_COLUMNS} columns`);
  const columns = all[0]!.map((c) => c.trim());
  const norm = (c: string) => c.toLowerCase().replace(/[^a-z0-9]/g, "");
  const emailIdx = columns.findIndex((c) => ["email", "emailaddress", "mail", "email1", "emailaddress1"].includes(norm(c)));
  if (emailIdx < 0) throw new AppError("invalid_input", "The file needs a column named Email");
  const rows: { email: string; fields: Record<string, string> }[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const r of all.slice(1)) {
    const email = (r[emailIdx] ?? "").trim().toLowerCase();
    if (!isValidEmail(email) || seen.has(email)) { skipped++; continue; }
    seen.add(email);
    // Stop as soon as the limit is passed, without building the rest.
    if (rows.length >= MAX_MERGE_ROWS) throw new AppError("invalid_input", `A mail merge can have at most ${MAX_MERGE_ROWS} recipients`);
    rows.push({ email, fields: Object.fromEntries(columns.map((c, i) => [c, (r[i] ?? "").trim().slice(0, 2000)])) });
  }
  if (!rows.length) throw new AppError("invalid_input", "No valid email addresses in the file");
  if (rows.length > MAX_MERGE_ROWS) throw new AppError("invalid_input", `A mail merge can have at most ${MAX_MERGE_ROWS} recipients`);
  return { columns, emailColumn: columns[emailIdx]!, rows, skipped };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]!);
/** Fills {{field}} (case and spacing ignored); unknown fields become empty. HTML values are escaped. */
export function fillTemplate(template: string, fields: Record<string, string>, email: string, html: boolean): string {
  const map = new Map(Object.entries(fields).map(([k, v]) => [k.toLowerCase().replace(/\s+/g, ""), v]));
  map.set("email", email);
  return template.replace(/\{\{\s*([^{}]{1,60}?)\s*\}\}/g, (_m, key: string) => {
    const v = map.get(key.toLowerCase().replace(/\s+/g, "")) ?? "";
    return html ? esc(v) : v.replace(/[\r\n]+/g, " ");
  });
}
/** Placeholders the text uses that no column provides. */
export function unknownFields(texts: string[], columns: string[]): string[] {
  const known = new Set([...columns, "email"].map((c) => c.toLowerCase().replace(/\s+/g, "")));
  const used = texts.flatMap((t) => [...t.matchAll(/\{\{\s*([^{}]{1,60}?)\s*\}\}/g)].map((m) => m[1]!.trim()));
  return [...new Set(used.filter((u) => !known.has(u.toLowerCase().replace(/\s+/g, ""))))];
}

export const mergeInput = z.object({
  name: z.string().trim().max(200).default(""),
  from: z.string().email(),
  subject: z.string().max(998),
  html: z.string().max(2_000_000),
  attachmentIds: z.array(z.string().uuid()).max(20).default([]),
  csv: z.string().max(10_000_000),
});

/** Checks a merge without sending: recipients found, rows skipped, unknown placeholders, and the first message filled in. */
export function previewMerge(raw: unknown) {
  const v = mergeInput.parse(raw);
  const p = parseMergeCsv(v.csv);
  const first = p.rows[0]!;
  return { recipients: p.rows.length, skipped: p.skipped, columns: p.columns, unknown: unknownFields([v.subject, v.html], p.columns),
    sample: { to: first.email, subject: fillTemplate(v.subject, first.fields, first.email, false), html: fillTemplate(v.html, first.fields, first.email, true) } };
}

export async function startMerge(ctx: MailboxContext, userId: string, raw: unknown) {
  if (ctx.permission !== "owner" && ctx.permission !== "delegate") throw new AppError("forbidden", "You cannot send from this mailbox");
  const v = mergeInput.parse(raw);
  const p = parseMergeCsv(v.csv);
  const db = getDb();
  const [merge] = await db.insert(schema.mailMerges).values({ mailboxId: ctx.mailboxId, userId, name: v.name || v.subject.slice(0, 120) || "Mail merge", fromAddress: v.from.toLowerCase(),
    subject: v.subject, html: v.html, attachmentIds: v.attachmentIds }).returning();
  for (let i = 0; i < p.rows.length; i += 500) {
    await db.insert(schema.mailMergeRecipients).values(p.rows.slice(i, i + 500).map((r, j) => ({ mergeId: merge!.id, position: i + j, email: r.email, fields: r.fields })));
  }
  await enqueue(MERGE_QUEUE, { mergeId: merge!.id }, { dedupeKey: merge!.id, maxAttempts: 50 });
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.merge_start", targetType: "mailbox", targetId: ctx.mailboxId, meta: { recipients: p.rows.length, subject: v.subject.slice(0, 200) } });
  return { id: merge!.id, recipients: p.rows.length, skipped: p.skipped };
}

/** Each message gets its own attachment rows (the stored files are shared). */
async function copyAttachments(mailboxId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const a = schema.attachments;
  const src = await getDb().select().from(a).where(and(eq(a.mailboxId, mailboxId), sql`${a.id} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})`));
  if (!src.length) return [];
  const rows = await getDb().insert(a).values(src.map((x) => ({ mailboxId, filename: x.filename, contentType: x.contentType, sizeBytes: x.sizeBytes, blobKey: x.blobKey,
    isInline: x.isInline, contentId: x.contentId, scanStatus: x.scanStatus, textContent: x.textContent }))).returning({ id: a.id });
  return rows.map((r) => r.id);
}

/** Job: sends the next batch of a merge, a few seconds apart; pauses on the sending limit. */
export async function mergeJob(p: Record<string, unknown>) {
  const db = getDb();
  const merge = await db.query.mailMerges.findFirst({ where: eq(schema.mailMerges.id, String(p.mergeId ?? "")) });
  if (!merge || merge.status === "done" || merge.status === "cancelled") return;
  const finish = async (status: "done" | "cancelled", note: string | null = null) => {
    await db.update(schema.mailMerges).set({ status, note, finishedAt: new Date() }).where(eq(schema.mailMerges.id, merge.id));
  };
  if (!merge.userId) return finish("cancelled", "The person who started it no longer exists");
  const owner = await db.query.users.findFirst({ where: eq(schema.users.id, merge.userId), columns: { status: true } });
  if (owner?.status !== "active") return finish("cancelled", "The person who started it is no longer active");
  let ctx: MailboxContext;
  try { ctx = await requireMailbox(merge.userId, merge.mailboxId, "send"); } catch { return finish("cancelled", "The sender no longer has access to the mailbox"); }
  await db.update(schema.mailMerges).set({ status: "sending", note: null }).where(eq(schema.mailMerges.id, merge.id));
  const next = await db.select().from(schema.mailMergeRecipients)
    .where(and(eq(schema.mailMergeRecipients.mergeId, merge.id), isNull(schema.mailMergeRecipients.sentAt), isNull(schema.mailMergeRecipients.error)))
    .orderBy(asc(schema.mailMergeRecipients.position)).limit(BATCH);
  if (!next.length) return finish("done");
  for (const [i, r] of next.entries()) {
    try {
      // The first goes now, the rest of the batch a few seconds apart (each is its own scheduled send).
      const sent = await sendMessage(ctx, {
        from: merge.fromAddress, to: r.email, cc: "", bcc: "", subject: fillTemplate(merge.subject, r.fields, r.email, false), html: fillTemplate(merge.html, r.fields, r.email, true),
        plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: await copyAttachments(merge.mailboxId, merge.attachmentIds), saveAsTemplate: false,
      }, { undoSeconds: 0, scheduledAt: i ? new Date(Date.now() + i * GAP_MS) : undefined, actorUserId: merge.userId });
      await db.update(schema.mailMergeRecipients).set({ messageId: sent.messageId, sentAt: new Date() }).where(eq(schema.mailMergeRecipients.id, r.id));
    } catch (e) {
      if (e instanceof AppError && e.code === "rate_limited") {
        await db.update(schema.mailMerges).set({ status: "paused", note: e.message }).where(eq(schema.mailMerges.id, merge.id));
        return { requeueAt: new Date(Date.now() + 15 * 60_000) };
      }
      // Only a definite problem with this recipient or message fails it for good; anything unexpected (the
      // database, the virus scanner) is temporary: the merge waits and tries this recipient again.
      if (!(e instanceof AppError)) {
        console.warn(`[merge] ${merge.id}: temporary failure, retrying later:`, e);
        await db.update(schema.mailMerges).set({ status: "paused", note: "A temporary problem; trying again shortly" }).where(eq(schema.mailMerges.id, merge.id));
        return { requeueAt: new Date(Date.now() + 5 * 60_000) };
      }
      await db.update(schema.mailMergeRecipients).set({ error: (e as Error).message.slice(0, 500) }).where(eq(schema.mailMergeRecipients.id, r.id));
    }
  }
  return { requeueAt: new Date(Date.now() + next.length * GAP_MS) };
}

export async function cancelMerge(ctx: MailboxContext, id: string) {
  const merge = await getDb().query.mailMerges.findFirst({ where: and(eq(schema.mailMerges.id, id), eq(schema.mailMerges.mailboxId, ctx.mailboxId)) });
  if (!merge) throw notFound("Mail merge");
  if (merge.status === "done" || merge.status === "cancelled") return { ok: true };
  await getDb().update(schema.mailMerges).set({ status: "cancelled", note: "Stopped", finishedAt: new Date() }).where(eq(schema.mailMerges.id, id));
  return { ok: true };
}

export async function listMerges(ctx: MailboxContext) {
  const m = schema.mailMerges;
  return getDb().select({ id: m.id, name: m.name, subject: m.subject, status: m.status, note: m.note, createdAt: m.createdAt, finishedAt: m.finishedAt,
    total: sql<number>`(select count(*)::int from mail_merge_recipients r where r.merge_id = ${m.id})`,
    sent: sql<number>`(select count(*)::int from mail_merge_recipients r where r.merge_id = ${m.id} and r.sent_at is not null)` })
    .from(m).where(eq(m.mailboxId, ctx.mailboxId)).orderBy(desc(m.createdAt)).limit(50);
}

/** Per recipient: sent, delivered, waiting, bounced or failed (from the message's deliveries). */
export async function mergeReport(ctx: MailboxContext, id: string) {
  const db = getDb();
  const merge = await db.query.mailMerges.findFirst({ where: and(eq(schema.mailMerges.id, id), eq(schema.mailMerges.mailboxId, ctx.mailboxId)) });
  if (!merge) throw notFound("Mail merge");
  const rows = (await db.execute<{ email: string; sent_at: string | null; error: string | null; state: string | null; last_error: string | null }>(sql`
    select r.email, r.sent_at, r.error, d.state, d.last_error from mail_merge_recipients r
    left join lateral (select state, last_error from deliveries where message_id = r.message_id order by updated_at desc limit 1) d on true
    where r.merge_id = ${id} order by r.position`)).rows;
  const status = (r: typeof rows[number]) => r.error ? "failed" : !r.sent_at ? "waiting" : r.state === "sent" ? "delivered" : r.state === "bounced" || r.state === "failed" ? "bounced" : "sending";
  const recipients = rows.map((r) => ({ email: r.email, status: status(r), detail: r.error ?? (r.state === "bounced" || r.state === "failed" ? r.last_error : null) }));
  const count = (s: string) => recipients.filter((r) => r.status === s).length;
  return { id: merge.id, name: merge.name, subject: merge.subject, status: merge.status, note: merge.note, createdAt: merge.createdAt,
    totals: { total: recipients.length, delivered: count("delivered"), sending: count("sending"), waiting: count("waiting"), bounced: count("bounced"), failed: count("failed") }, recipients };
}
