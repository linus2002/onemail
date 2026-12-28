/**
 * Admin console → Mail log (message trace). Searches the mail that went through the server for the administrator's
 * organization and shows, per message and recipient, where it ended up and how it got there. Metadata only: never a
 * message body.
 *
 * Built from what is stored anyway plus the mail log (mail/mail-log.ts, migration 0118):
 * - outgoing and internal mail: sent messages and their deliveries (state, attempts, the receiving server's answer),
 *   with each remote attempt from the log;
 * - incoming mail: the log's per-recipient rows (connection, envelope, sender checks, outcome), with the stored
 *   message (spam score, folder) and the quarantined copy (reasons, whether it is still held);
 * - refusals while the sending server was connected: the log.
 *
 * Needs the Reports permission. A role scoped to domains or groups sees only mail of its own people (the sending
 * mailbox for outgoing mail, the receiving mailbox for incoming mail) and refusals for its domains. Searches reach
 * back MAIL_LOG_RETENTION_DAYS (30) days at most.
 */
import { NextResponse } from "next/server";
import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { mailLogRetentionDays } from "../mail/mail-log";
import type { RouteRegistrar } from "../api/router";
import { adminContext, type AdminCtx } from "./admin";
import { csvCell } from "./user-export";

export const MAIL_LOG_STATUSES = ["delivered", "queued", "bounced", "spam", "quarantined", "rejected", "cancelled"] as const;
export const MAIL_LOG_DIRECTIONS = ["incoming", "outgoing", "internal"] as const;
export type MailLogStatus = (typeof MAIL_LOG_STATUSES)[number];
export type MailLogDirection = (typeof MAIL_LOG_DIRECTIONS)[number];

const MAX_PAGE = 200;
const MAX_EXPORT = 10_000;

const blank = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);
const text = (max: number) => z.preprocess(blank, z.string().trim().max(max).optional());
const date = z.preprocess(blank, z.string().datetime({ offset: true }).optional());
export const mailLogQuery = z.object({
  sender: text(320), recipient: text(320), subject: text(300),
  from: date, to: date,
  direction: z.preprocess(blank, z.enum(MAIL_LOG_DIRECTIONS).optional()),
  status: z.preprocess(blank, z.enum(MAIL_LOG_STATUSES).optional()),
  /** Where the previous page ended (nextCursor). */
  cursor: z.preprocess(blank, z.string().regex(/^\d{1,20}:[de][0-9a-f-]{36}$/).optional()),
  limit: z.preprocess(blank, z.coerce.number().int().min(1).max(MAX_PAGE).default(50)),
});
export type MailLogQuery = z.infer<typeof mailLogQuery>;

export type MailLogRow = { key: string; time: string; direction: MailLogDirection; status: MailLogStatus; from: string; to: string; subject: string };

const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Mailboxes a scoped role covers, as a condition on a mailbox id column (true when the role isn't scoped): their
 * mailbox is on one of the role's domains or in one of its groups (the same people roles.ts scopedUserIds covers).
 */
function inScope(ctx: AdminCtx, col: SQL): SQL {
  if (!ctx.scope) return sql`true`;
  const list = (ids: string[]) => (ids.length ? sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `) : sql`null`);
  return sql`${col} in (select sb.id from mailboxes sb where sb.org_id = ${ctx.orgId} and (
    sb.domain_id in (${list(ctx.scope.domainIds)})
    or exists (select 1 from mail_group_members sg where sg.mailbox_id = sb.id and sg.group_id in (${list(ctx.scope.groupIds)}))))`;
}
/** A scoped role's domains, for log rows with no mailbox (refused recipients): the recipient's domain is one of them. */
function domainInScope(ctx: AdminCtx, recipient: SQL): SQL {
  if (!ctx.scope) return sql`true`;
  if (!ctx.scope.domainIds.length) return sql`false`;
  return sql`lower(split_part(${recipient}::text, '@', 2)) in (select lower(sd.name::text) from domains sd where sd.org_id = ${ctx.orgId} and sd.id in (${sql.join(ctx.scope.domainIds.map((i) => sql`${i}::uuid`), sql`, `)}))`;
}

const OUT_STATUS = sql`(case d.state when 'sent' then 'delivered' when 'bounced' then 'bounced' when 'failed' then 'bounced' when 'cancelled' then 'cancelled' else 'queued' end)`;
const OUT_DIRECTION = sql`(case when coalesce(d.local, false) then 'internal' else 'outgoing' end)`;

type RawRow = { key: string; t: Date | string; us: string; direction: MailLogDirection; status: MailLogStatus; sender: string | null; recipient: string | null; subject: string | null };

/** One page of the organization's mail log, newest first. */
export async function searchMailLog(ctx: AdminCtx, q: MailLogQuery): Promise<{ rows: MailLogRow[]; nextCursor: string | null; since: string; retentionDays: number }> {
  const db = getDb();
  const retentionDays = mailLogRetentionDays();
  const oldest = new Date(Date.now() - retentionDays * 86400_000);
  const since = q.from && new Date(q.from) > oldest ? new Date(q.from) : oldest;
  const until = q.to ? new Date(q.to) : null;
  const [cUs, cKey] = q.cursor ? q.cursor.split(":") as [string, string] : [null, null];
  const cursorAt = cUs ? sql`(timestamptz 'epoch' + ${cUs}::bigint * interval '1 microsecond')` : null;
  const n = q.limit + 1;
  const parts: Promise<{ rows: RawRow[] }>[] = [];

  if (q.direction !== "incoming" && !(q.status && ["spam", "quarantined", "rejected"].includes(q.status))) {
    const where: SQL[] = [
      sql`mb.org_id = ${ctx.orgId}`, sql`m.direction = 'outbound'`, sql`m.sent_at is not null`, sql`m.sent_at >= ${since}`,
      inScope(ctx, sql`m.mailbox_id`),
    ];
    if (until) where.push(sql`m.sent_at < ${until}`);
    if (q.sender) where.push(sql`m.from_address::text ilike ${like(q.sender)}`);
    if (q.recipient) where.push(sql`d.recipient::text ilike ${like(q.recipient)}`);
    if (q.subject) where.push(sql`m.subject ilike ${like(q.subject)}`);
    if (q.direction) where.push(sql`${OUT_DIRECTION} = ${q.direction}`);
    if (q.status) where.push(sql`${OUT_STATUS} = ${q.status}`);
    if (cursorAt) where.push(sql`(m.sent_at, ('d' || d.id::text) collate "C") < (${cursorAt}, ${cKey} collate "C")`);
    parts.push(db.execute<RawRow>(sql`
      select 'd' || d.id::text as key, m.sent_at as t, (extract(epoch from m.sent_at) * 1000000)::bigint::text as us,
        ${OUT_DIRECTION} as direction, ${OUT_STATUS} as status, m.from_address::text as sender, d.recipient::text as recipient, m.subject as subject
      from deliveries d join messages m on m.id = d.message_id join mailboxes mb on mb.id = m.mailbox_id
      where ${sql.join(where, sql` and `)}
      order by m.sent_at desc, ('d' || d.id::text) collate "C" desc limit ${n}`));
  }
  if ((!q.direction || q.direction === "incoming") && q.status !== "cancelled") {
    const where: SQL[] = [
      sql`e.org_id = ${ctx.orgId}`, sql`e.event in ('received', 'smtp_rejected')`, sql`e.created_at >= ${since}`,
      ctx.scope ? sql`(${inScope(ctx, sql`e.mailbox_id`)} or (e.mailbox_id is null and ${domainInScope(ctx, sql`e.recipient`)}))` : sql`true`,
    ];
    if (until) where.push(sql`e.created_at < ${until}`);
    if (q.sender) where.push(sql`(e.from_address::text ilike ${like(q.sender)} or e.mail_from::text ilike ${like(q.sender)})`);
    if (q.recipient) where.push(sql`e.recipient::text ilike ${like(q.recipient)}`);
    if (q.subject) where.push(sql`e.subject ilike ${like(q.subject)}`);
    if (q.status) where.push(sql`e.status = ${q.status}`);
    if (cursorAt) where.push(sql`(e.created_at, ('e' || e.id::text) collate "C") < (${cursorAt}, ${cKey} collate "C")`);
    parts.push(db.execute<RawRow>(sql`
      select 'e' || e.id::text as key, e.created_at as t, (extract(epoch from e.created_at) * 1000000)::bigint::text as us,
        'incoming' as direction, e.status as status, coalesce(e.from_address, e.mail_from)::text as sender, e.recipient::text as recipient, e.subject as subject
      from mail_log_events e
      where ${sql.join(where, sql` and `)}
      order by e.created_at desc, ('e' || e.id::text) collate "C" desc limit ${n}`));
  }
  const all = (await Promise.all(parts)).flatMap((p) => p.rows);
  // Newest first across both sources, ties by key (the same order each query used, so the cursor is exact).
  all.sort((a, b) => (BigInt(b.us) > BigInt(a.us) ? 1 : BigInt(b.us) < BigInt(a.us) ? -1 : b.key > a.key ? 1 : b.key < a.key ? -1 : 0));
  const page = all.slice(0, q.limit);
  const last = page[page.length - 1];
  return {
    rows: page.map((r) => ({ key: r.key, time: new Date(r.t).toISOString(), direction: r.direction, status: r.status, from: r.sender ?? "", to: r.recipient ?? "", subject: r.subject ?? "" })),
    nextCursor: all.length > q.limit && last ? `${last.us}:${last.key}` : null,
    since: since.toISOString(), retentionDays,
  };
}

/** A step in a message's trace. `kind` says what happened; the other fields are its details (shown as they are). */
export type TraceEvent = { at: string; kind: string } & Record<string, unknown>;
export type MailLogDetail = MailLogRow & { messageIdHeader: string | null; envelopeFrom: string | null; mailbox: string | null; events: TraceEvent[] };

/** One row's details and its timeline. */
export async function mailLogDetail(ctx: AdminCtx, key: string): Promise<MailLogDetail> {
  const m = /^([de])([0-9a-f-]{36})$/.exec(key);
  if (!m || !z.string().uuid().safeParse(m[2]).success) throw notFound("Message");
  return m[1] === "d" ? outgoingDetail(ctx, m[2]!) : incomingDetail(ctx, m[2]!);
}

async function outgoingDetail(ctx: AdminCtx, id: string): Promise<MailLogDetail> {
  const db = getDb();
  const D = schema.deliveries, M = schema.messages, B = schema.mailboxes, E = schema.mailLogEvents;
  const [r] = await db.select({ d: D, subject: M.subject, from: M.fromAddress, messageIdHeader: M.messageIdHeader, sentAt: M.sentAt, mailboxId: M.mailboxId, size: M.sizeBytes, mailbox: B.address })
    .from(D).innerJoin(M, eq(M.id, D.messageId)).innerJoin(B, eq(B.id, M.mailboxId))
    .where(and(eq(D.id, id), eq(B.orgId, ctx.orgId), eq(M.direction, "outbound"), sql`${inScope(ctx, sql`${M.mailboxId}`)}`));
  if (!r?.sentAt) throw notFound("Message");
  const d = r.d;
  const attempts = await db.select().from(E).where(and(eq(E.orgId, ctx.orgId), eq(E.deliveryId, d.id))).orderBy(asc(E.createdAt));
  const status = (d.state === "sent" ? "delivered" : d.state === "bounced" || d.state === "failed" ? "bounced" : d.state === "cancelled" ? "cancelled" : "queued") as MailLogStatus;
  const events: TraceEvent[] = [{ at: r.sentAt.toISOString(), kind: "submitted", mailbox: r.mailbox, size: r.size }];
  const done = ["sent", "bounced", "failed"].includes(d.state);
  if (d.local) {
    if (done) events.push({ at: d.updatedAt.toISOString(), kind: d.state === "sent" ? "local_delivered" : "local_failed", response: d.state === "sent" ? null : (d.remoteResponse ?? d.lastError) });
  } else {
    for (const a of attempts) {
      const det = a.detail as { attempt?: number; outcome?: string; response?: string; via?: string };
      events.push({ at: a.createdAt.toISOString(), kind: "attempt", attempt: det.attempt ?? null, outcome: det.outcome ?? a.status, response: det.response ?? "", via: det.via ?? null });
    }
    // Before the log kept attempts (or past its retention): the stored outcome.
    if (!attempts.length && done) events.push({ at: d.updatedAt.toISOString(), kind: "attempt", attempt: d.attempts || null, outcome: d.state, response: d.remoteResponse ?? d.lastError ?? "", via: null });
  }
  if (d.state === "cancelled") events.push({ at: d.updatedAt.toISOString(), kind: "cancelled" });
  if (d.state === "deferred" || d.state === "queued" || d.state === "sending") {
    events.push({ at: (d.state === "deferred" ? d.nextAttemptAt : d.updatedAt).toISOString(), kind: d.state === "deferred" ? "retry" : "waiting", attempts: d.attempts, response: d.lastError });
  }
  return {
    key: `d${d.id}`, time: r.sentAt.toISOString(), direction: d.local ? "internal" : "outgoing", status, from: r.from ?? "", to: d.recipient, subject: r.subject,
    messageIdHeader: r.messageIdHeader, envelopeFrom: r.mailbox, mailbox: r.mailbox, events,
  };
}

async function incomingDetail(ctx: AdminCtx, id: string): Promise<MailLogDetail> {
  const db = getDb();
  const E = schema.mailLogEvents;
  const [e] = await db.select().from(E).where(and(eq(E.id, id), eq(E.orgId, ctx.orgId), inArray(E.event, ["received", "smtp_rejected"]),
    ctx.scope ? sql`(${inScope(ctx, sql`${E.mailboxId}`)} or (${E.mailboxId} is null and ${domainInScope(ctx, sql`${E.recipient}`)}))` : undefined));
  if (!e) throw notFound("Message");
  // The same message for the same recipient: this delivery, and a later release from quarantine or a moderator's approval.
  const related = await db.select().from(E).where(and(eq(E.orgId, ctx.orgId), inArray(E.event, ["received", "smtp_rejected"]), e.recipient ? eq(E.recipient, e.recipient) : undefined,
    e.messageIdHeader ? or(eq(E.traceId, e.traceId), eq(E.messageIdHeader, e.messageIdHeader)) : eq(E.traceId, e.traceId),
    sql`${E.createdAt} >= ${new Date(e.createdAt.getTime() - 3 * 86400_000)}`))
    .orderBy(asc(E.createdAt)).limit(30);
  const rows = related.some((x) => x.id === e.id) ? related : [...related, e];

  const boxIds = [...new Set(rows.map((x) => x.mailboxId).filter((x): x is string => Boolean(x)))];
  const boxes = boxIds.length ? await db.select({ id: schema.mailboxes.id, address: schema.mailboxes.address }).from(schema.mailboxes).where(and(eq(schema.mailboxes.orgId, ctx.orgId), inArray(schema.mailboxes.id, boxIds))) : [];
  const boxAddress = new Map(boxes.map((b) => [b.id, b.address]));
  const msgIds = rows.map((x) => x.messageId).filter((x): x is string => Boolean(x));
  const msgs = msgIds.length && boxIds.length ? await db.select({ id: schema.messages.id, score: schema.messages.spamScore, folder: schema.folders.kind })
    .from(schema.messages).innerJoin(schema.folders, eq(schema.folders.id, schema.messages.folderId))
    .where(and(inArray(schema.messages.id, msgIds), inArray(schema.messages.mailboxId, boxIds))) : [];
  const msgById = new Map(msgs.map((x) => [x.id, x]));

  const events: TraceEvent[] = [];
  for (const x of rows) {
    const det = x.detail as { outcome?: string; reason?: string; auth?: Record<string, string>; viaGroup?: boolean; released?: string; rawKey?: string; code?: number; stage?: string; temporary?: boolean };
    const at = x.createdAt.toISOString();
    if (x.event === "smtp_rejected") {
      events.push({ at, kind: "connect", ip: x.remoteIp, helo: x.helo, mailFrom: x.mailFrom });
      events.push({ at, kind: "smtp_refused", code: det.code ?? null, reason: det.reason ?? "", stage: det.stage ?? null, temporary: Boolean(det.temporary) });
      continue;
    }
    if (det.released) events.push({ at, kind: det.released === "moderator" ? "approved" : "released" });
    else events.push({ at, kind: "connect", ip: x.remoteIp, helo: x.helo, mailFrom: x.mailFrom });
    if (det.auth && Object.keys(det.auth).length) events.push({ at, kind: "auth", ...pick(det.auth, ["spf", "dkim", "dmarc", "dmarcPolicy", "arc"]) });
    const msg = x.messageId ? msgById.get(x.messageId) : undefined;
    let quarantine: { reason: string; score: number | null } | null = null;
    if (det.outcome === "quarantined" && det.rawKey && x.mailboxId) {
      const q = await db.query.quarantinedMessages.findFirst({ where: and(eq(schema.quarantinedMessages.orgId, ctx.orgId), eq(schema.quarantinedMessages.mailboxId, x.mailboxId), eq(schema.quarantinedMessages.rawBlobKey, det.rawKey)), columns: { reason: true, score: true } });
      quarantine = q ? { reason: q.reason, score: q.score } : null;
    }
    const score = msg?.score ?? quarantine?.score ?? null;
    if (score !== null) events.push({ at, kind: "spam_check", score: Math.round(score * 10) / 10, reasons: quarantine?.reason ?? null });
    events.push({
      at, kind: "outcome", outcome: det.outcome ?? x.status, reason: det.reason ?? null, mailbox: x.mailboxId ? boxAddress.get(x.mailboxId) ?? null : null,
      folder: msg?.folder ?? null, viaGroup: Boolean(det.viaGroup),
      // Quarantine: still waiting for an administrator (or released / deleted since).
      ...(det.outcome === "quarantined" && !/moderator/i.test(det.reason ?? "") ? { stillHeld: Boolean(quarantine) } : {}),
    });
  }
  return {
    key: `e${e.id}`, time: e.createdAt.toISOString(), direction: "incoming", status: e.status as MailLogStatus, from: e.fromAddress ?? e.mailFrom ?? "", to: e.recipient ?? "", subject: e.subject,
    messageIdHeader: e.messageIdHeader, envelopeFrom: e.mailFrom, mailbox: e.mailboxId ? boxAddress.get(e.mailboxId) ?? null : null, events,
  };
}

const pick = (o: Record<string, string>, keys: string[]) => Object.fromEntries(keys.filter((k) => typeof o[k] === "string").map((k) => [k, o[k]]));

/** The current search as CSV (at most MAX_EXPORT rows, newest first). */
export async function exportMailLog(ctx: AdminCtx, q: MailLogQuery) {
  const out: MailLogRow[] = [];
  let cursor: string | undefined;
  while (out.length < MAX_EXPORT) {
    const page = await searchMailLog(ctx, { ...q, cursor, limit: MAX_PAGE });
    out.push(...page.rows);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  const rows = out.slice(0, MAX_EXPORT);
  const lines = [["Time (UTC)", "Direction", "Status", "From", "To", "Subject"].map(csvCell).join(",")];
  for (const r of rows) lines.push([r.time, r.direction, r.status, r.from, r.to, r.subject].map(csvCell).join(","));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.mail_log.export", meta: { rows: rows.length, direction: q.direction ?? null, status: q.status ?? null } });
  return { csv: `\uFEFF${lines.join("\r\n")}\r\n`, rows: rows.length, truncated: out.length >= MAX_EXPORT };
}

const queryOf = (query: URLSearchParams) => {
  const r = mailLogQuery.safeParse(Object.fromEntries(query.entries()));
  if (!r.success) throw new AppError("invalid_input", "Check the search: a date or a filter isn't valid");
  return r.data;
};

export function registerMailLogRoutes(route: RouteRegistrar) {
  route("GET", "admin/mail-log", async ({ user, query }) => searchMailLog(await adminContext(user.userId), queryOf(query)));
  route("GET", "admin/mail-log/export", async ({ user, query }) => {
    const { csv } = await exportMailLog(await adminContext(user.userId), queryOf(query));
    return new NextResponse(csv, { headers: {
      "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="mail-log-${new Date().toISOString().slice(0, 10)}.csv"`,
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    } });
  }, { raw: true });
  route("GET", "admin/mail-log/:key", async ({ user, params }) => mailLogDetail(await adminContext(user.userId), params.key ?? ""));
}
