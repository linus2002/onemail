/**
 * Smart views: received mail sorted into "Newsletters" and "Notifications" (messages.category, migration 0104).
 * Decided once, when the message is stored (ingest.ts, imports included), from its headers; older mail is
 * classified by scripts/backfill-smart-views.ts from the headers stored with it.
 *
 * The rules prefer precision over recall: a message is left alone unless its headers say plainly what it is.
 *
 * Never categorized: calendar invitations and replies (a text/calendar part, a Content-Type with method=, or Outlook's
 * Content-Class: urn:content-classes:calendarmessage). They are a person's mail even when sent automatically on their
 * behalf (calendar-service.ts sends them with Auto-Submitted: auto-generated from the organizer's own address).
 *
 * Notification (automated system mail), when any of these holds:
 *   1. Auto-Submitted (RFC 3834) is auto-generated or auto-notified. Not "no", not "auto-replied" (an out-of-office
 *      answer is a person's reply) and not "auto-forwarded" (non-standard, set by forwarding rules: handlers.ts; the
 *      forwarded message is still someone's mail).
 *   2. The sender's address is a no-reply or system address: no-reply, noreply, do-not-reply, donotreply,
 *      notification(s), notify, alert(s), mailer-daemon, postmaster (with or without a +tag / -suffix), or a
 *      no-reply word anywhere in it (account-security-noreply@, billing.no-reply@).
 *   3. A delivery report (Content-Type multipart/report: bounces, read receipts).
 *   4. Two weaker signals together: X-Auto-Response-Suppress (set by mailing systems that don't want
 *      auto-replies), a Feedback-ID naming a notification / transactional stream, or Precedence: auto_reply,
 *      while the message is not a reply in a conversation.
 * Newsletter (bulk mail), when it isn't a notification, is not a reply (no In-Reply-To or References: a person
 * answering on a mailing list, or copying the list in a reply to you, is conversation) and carries a bulk signal:
 *   - List-Unsubscribe-Post (RFC 8058 one-click unsubscribe), Precedence: bulk / junk, or a Feedback-ID together
 *     with List-Unsubscribe, or
 *   - List-Unsubscribe, unless the list is a discussion list (List-Post with a mailto: address) — then only the
 *     signals above count. List-Id or Precedence: list alone are mailing-list traffic, not a newsletter.
 *   A Feedback-ID alone says nothing: Amazon SES stamps one on every message, password resets included.
 *   Mail that would be a newsletter but whose (decoded) subject is plainly about security or an account (a password
 *   reset, a sign-in alert, a verification code: big senders put List-Unsubscribe on those too) is a notification,
 *   when it also looks sent to one person (a transactional Feedback-ID, X-Auto-Response-Suppress, or no one-click
 *   unsubscribe / Precedence: bulk); marketing that mentions passwords keeps its List-Unsubscribe-Post.
 *   A list whose List-Post address is in one of the organization's own domains (an internal mailing list) is never a
 *   newsletter (categoryFor checks it, it needs the database).
 *
 * "Not a newsletter" / "Not a notification" in the reader clears the category of the sender's messages, locks every
 * message of theirs already in the mailbox (messages.category_locked: neither ingest nor the backfill touches it
 * again) and remembers the sender (smart_view_senders): later mail from them is never categorized, in either view.
 * Without a sender address only that message is cleared and locked. The memory is per mailbox, the same as the
 * category it governs: for a personal mailbox that is per person; a shared mailbox's members share it.
 */
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { normalizeEmail } from "./address";
import { publish } from "../platform/realtime";
import { notFound } from "../platform/errors";
import type { MailboxContext } from "../auth/authz";

type MessageCategory = "newsletter" | "notification";

/** Headers as stored with a message ([name, full line]) or any [name, value] pairs; the value is taken after the colon. */
export type HeaderPairs = Iterable<readonly [string, string]>;

function headerValues(headers: HeaderPairs): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [rawName, line] of headers) {
    const name = rawName.toLowerCase();
    // Stored headers keep the whole line ("List-Id: <a.b>"); unfold it and drop the name.
    const prefix = new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:`, "i");
    const value = line.replace(/\r?\n[ \t]+/g, " ").replace(prefix, "").trim();
    const list = out.get(name);
    if (list) list.push(value); else out.set(name, [value]);
  }
  return out;
}

const NO_REPLY_LOCAL = /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|notifications?|notify|alerts?|mailer[-_.]?daemon|postmaster)([+\-_.][^@]*)?$/i;
/** A no-reply word as one part of a longer address (account-security-noreply, billing.no-reply). */
const NO_REPLY_PART = /(^|[-_.+])(no[-_.]?reply|do[-_.]?not[-_.]?reply)([-_.+]|$)/i;
/**
 * Subjects of security and account mail (English: what big senders' transactional mail says). Whole phrases only, so
 * marketing that merely mentions a password manager, verifying eligibility or 2FA doesn't match.
 */
const SECURITY_SUBJECT = new RegExp([
  String.raw`\b(reset|change|forgot|recover) (your |my )?password\b`,
  String.raw`\bpassword (reset|recovery|change request|changed|updated)\b`,
  String.raw`\b(your )?password (has been|was) (changed|reset|updated)\b`,
  String.raw`\b(verification|security|confirmation|sign[- ]?in|log[- ]?in|login|one[- ]time|2fa|authentication) (code|pin)\b`,
  String.raw`\bone[- ]time (password|passcode)\b`,
  String.raw`\bverify your (email|e-mail|email address|account|identity|sign[- ]?in|login)\b`,
  String.raw`\bconfirm your (email|e-mail|email address|account|sign[- ]?in)\b`,
  String.raw`\bsecurity (alert|notice|notification)\b`,
  String.raw`\b(new|unusual|suspicious) (sign[- ]?in|log[- ]?in|login)\b`,
  String.raw`\b(sign[- ]?in|log[- ]?in|login) (attempt|alert)\b`,
  String.raw`\b(unusual|suspicious) activity (on|in|detected)\b`,
  String.raw`\b(two[- ]factor|two[- ]step|2fa|2-step verification) (was |has been |is now )?(enabled|disabled|turned on|turned off)\b`,
].join("|"), "i");
/**
 * A Feedback-ID naming a notification / transactional stream: one of these words as a whole part of it (parts are
 * split at ":" and at "-", "_", ".", spaces), so "order-confirmation:shop" counts but "reorder-promo" and
 * "accountmarketing" don't.
 */
const NOTIFICATION_FEEDBACK = /(^|[\s:._-])(notif\w*|alerts?|transact\w*|security|accounts?|receipts?|orders?|billing|password\w*|verif\w*)(?=$|[\s:._-])/i;
/**
 * Stored headers are the first 200 (plus return-path and, since they were added, the few smart views read): more than
 * that means the list may have been cut, so a header missing from it may still have been on the message.
 */
export const storedHeadersComplete = (headers: readonly unknown[]): boolean => headers.length <= 200;

/** Whether an address is a no-reply or system sender (rule 2 above). */
export function isNoReplyAddress(address: string | null | undefined): boolean {
  const local = (address ?? "").split("@")[0] ?? "";
  return NO_REPLY_LOCAL.test(local) || NO_REPLY_PART.test(local);
}

const CALENDAR_TYPE = /^text\/calendar\b|^application\/ics\b|;\s*method\s*=/;

/** The domain of a list's posting address (List-Post: <mailto:dev@lists.example>), lower-case; null for none / "NO". */
export function listPostDomain(headers: HeaderPairs): string | null {
  const v = headerValues(headers).get("list-post")?.[0] ?? "";
  const m = /mailto:[^@<>\s]+@([^>?\s,]+)/i.exec(v);
  return m ? m[1]!.toLowerCase().replace(/\.$/, "") : null;
}

/**
 * The category of a received message, from its headers and sender (null: ordinary mail). `calendar`: the message
 * has a calendar part (text/calendar or .ics), which the headers alone don't show for a multipart message.
 */
export function classifyMessage(headers: HeaderPairs, fromAddress: string | null | undefined, opts: { calendar?: boolean; subject?: string | null; headersComplete?: boolean } = {}): MessageCategory | null {
  const h = headerValues(headers);
  const first = (n: string) => (h.get(n)?.[0] ?? "").toLowerCase();
  const has = (n: string) => (h.get(n) ?? []).some((v) => v !== "");
  const isReply = has("in-reply-to") || has("references");

  // Calendar invitations and replies are a person's mail, however they were sent.
  if (opts.calendar || CALENDAR_TYPE.test(first("content-type")) || first("content-class").includes("calendarmessage")) return null;

  const autoSubmitted = first("auto-submitted").split(";")[0]!.trim();
  if (autoSubmitted === "auto-generated" || autoSubmitted === "auto-notified") return "notification";
  if (isNoReplyAddress(fromAddress)) return "notification";
  if (/^multipart\/report\b/.test(first("content-type"))) return "notification";
  const precedence = first("precedence");
  if (!isReply) {
    const weak = [has("x-auto-response-suppress"), NOTIFICATION_FEEDBACK.test(first("feedback-id")), precedence === "auto_reply"].filter(Boolean).length;
    if (weak >= 2) return "notification";
  }

  if (isReply) return null;
  const discussion = /mailto:/i.test(first("list-post"));
  const bulk = has("list-unsubscribe-post") || precedence === "bulk" || precedence === "junk"
    || (has("feedback-id") && has("list-unsubscribe") && !NOTIFICATION_FEEDBACK.test(first("feedback-id")))
    || (has("list-unsubscribe") && !discussion);
  if (!bulk) return null;
  // A security or account subject makes bulk-looking mail a notification only with a sign that it was sent to this one
  // person on an event (not to a list): a transactional Feedback-ID, X-Auto-Response-Suppress, or no bulk marker
  // beyond a plain List-Unsubscribe (no one-click unsubscribe, no Precedence: bulk).
  // No one-click unsubscribe counts only when the headers are known complete (headersComplete, default true): stored
  // headers of older mail may have been cut before it.
  const transactional = NOTIFICATION_FEEDBACK.test(first("feedback-id")) || has("x-auto-response-suppress")
    || (opts.headersComplete !== false && !has("list-unsubscribe-post") && precedence !== "bulk" && precedence !== "junk");
  // The decoded subject (ingest: the parsed one; backfill: messages.subject); the raw header may be RFC 2047-encoded
  // (=?UTF-8?Q?...?=) or no longer stored (only the first headers are kept).
  const subject = opts.subject ?? first("subject");
  return transactional && SECURITY_SUBJECT.test(subject) ? "notification" : "newsletter";
}

/** Whether a list's posting domain is one of the mailbox's organization's domains (an internal mailing list). */
async function internalList(tx: DBOrTx, mailboxId: string, listDomain: string): Promise<boolean> {
  const r = await tx.execute(sql`select 1 from domains d join mailboxes mb on mb.org_id = d.org_id
    where mb.id = ${mailboxId} and d.name = ${listDomain} limit 1`);
  return r.rows.length > 0;
}

/** Of (mailbox, list domain) pairs, those where the domain is one of the mailbox's organization's ("mailbox|domain"). */
async function internalLists(tx: DBOrTx, pairs: (readonly [string, string])[]): Promise<Set<string>> {
  const keys = [...new Set(pairs.map(([m, d]) => `${m}|${d}`))];
  if (!keys.length) return new Set();
  const list = JSON.stringify(keys.map((k) => ({ mb: k.slice(0, k.indexOf("|")), dom: k.slice(k.indexOf("|") + 1) })));
  const r = await tx.execute<{ k: string }>(sql`select p.mb::text || '|' || p.dom as k
    from jsonb_to_recordset(${list}::jsonb) as p(mb uuid, dom text)
    where exists (select 1 from domains d join mailboxes mb on mb.org_id = d.org_id where mb.id = p.mb and d.name = p.dom)`);
  return new Set(r.rows.map((x) => x.k));
}

/** Whether the mailbox was told this sender's mail is ordinary ("Not a newsletter" / "Not a notification"). */
async function senderExcluded(tx: DBOrTx, mailboxId: string, fromAddress: string | null | undefined): Promise<boolean> {
  if (!fromAddress) return false;
  const r = await tx.execute(sql`select 1 from smart_view_senders where mailbox_id = ${mailboxId} and address = ${normalizeEmail(fromAddress)} limit 1`);
  return r.rows.length > 0;
}

/**
 * The category to store with a message being delivered to a mailbox: received mail only, never for excluded senders,
 * and never a newsletter from one of the organization's own mailing lists (`listDomain`: listPostDomain()).
 */
export async function categoryFor(tx: DBOrTx, mailboxId: string, category: MessageCategory | null, fromAddress: string | null | undefined, direction: string, listDomain?: string | null): Promise<MessageCategory | null> {
  if (!category || direction !== "inbound") return null;
  if (await senderExcluded(tx, mailboxId, fromAddress)) return null;
  if (category === "newsletter" && listDomain && await internalList(tx, mailboxId, listDomain)) return null;
  return category;
}

/**
 * "Not a newsletter" / "Not a notification": the message, and the sender's other categorized messages, become ordinary
 * mail; every message of the sender's already in the mailbox is locked (category_locked), so the backfill never
 * categorizes it later; and the sender is remembered so later mail from them isn't categorized in either view.
 * A message without a sender address: only that message is cleared and locked.
 */
export async function notCategory(mb: MailboxContext, userId: string, messageId: string): Promise<{ cleared: number; address: string | null }> {
  const db = getDb();
  const m = schema.messages;
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, mb.mailboxId)), columns: { id: true, fromAddress: true, category: true } });
  if (!msg) throw notFound("Message");
  const address = msg.fromAddress ? normalizeEmail(msg.fromAddress) : null;
  const ids = await db.transaction(async (tx) => {
    if (address) {
      await tx.insert(schema.smartViewSenders).values({ mailboxId: mb.mailboxId, address, category: msg.category ?? "newsletter", createdBy: userId }).onConflictDoNothing();
      const fromSender = and(eq(m.mailboxId, mb.mailboxId), sql`lower(${m.fromAddress}::text) = ${address}`);
      const r = await tx.update(m).set({ category: null, categoryLocked: true }).where(and(fromSender, sql`${m.category} is not null`)).returning({ id: m.id });
      // Their mail not categorized yet (stored before smart views, waiting for the backfill) stays as it is too.
      await tx.update(m).set({ categoryLocked: true }).where(and(fromSender, eq(m.categoryLocked, false)));
      return r.map((x) => x.id);
    }
    const r = await tx.update(m).set({ category: null, categoryLocked: true }).where(and(eq(m.id, msg.id), eq(m.mailboxId, mb.mailboxId))).returning({ id: m.id });
    return msg.category ? r.map((x) => x.id) : [];
  });
  if (ids.length) await publish({ type: "mail.changed", mailboxId: mb.mailboxId, messageIds: ids });
  return { cleared: ids.length, address };
}

/** Senders whose mail this mailbox keeps out of the smart views (Settings → Folders). */
export async function listExcludedSenders(mailboxId: string) {
  return getDb().select({ address: schema.smartViewSenders.address, category: schema.smartViewSenders.category, createdAt: schema.smartViewSenders.createdAt })
    .from(schema.smartViewSenders).where(eq(schema.smartViewSenders.mailboxId, mailboxId)).orderBy(schema.smartViewSenders.address);
}

/**
 * "Sort mail from X again": their later mail is categorized again. Mail already received stays as it is: what was
 * there when they were taken out was locked then (notCategory), and what arrived since is locked now, so the
 * backfill doesn't sort it either.
 */
export async function removeExcludedSender(mailboxId: string, address: string): Promise<void> {
  const a = normalizeEmail(address), m = schema.messages;
  await getDb().transaction(async (tx) => {
    const r = await tx.delete(schema.smartViewSenders).where(and(eq(schema.smartViewSenders.mailboxId, mailboxId), eq(schema.smartViewSenders.address, a))).returning({ address: schema.smartViewSenders.address });
    if (r.length) await tx.update(m).set({ categoryLocked: true }).where(and(eq(m.mailboxId, mailboxId), sql`lower(${m.fromAddress}::text) = ${a}`, sql`${m.category} is null`, eq(m.categoryLocked, false)));
  });
}

export const senderInput = z.object({ address: z.string().min(3).max(320) });

/**
 * Classify mail stored before smart views (or re-check after changing the rules): received messages without a
 * category and not locked by the user, by their stored headers, a batch at a time, in id order from `after`.
 * `maxBatches`: stop after that many (the hourly maintenance step); `done` says whether the end was reached.
 */
export async function backfillCategories(opts: { batch?: number; maxBatches?: number; untilMs?: number; after?: string; log?: (s: string) => void } = {}): Promise<{ scanned: number; categorized: number; after: string; done: boolean }> {
  const db = getDb();
  const batch = opts.batch ?? 1000;
  let after = opts.after ?? "00000000-0000-0000-0000-000000000000", scanned = 0, categorized = 0, batches = 0;
  for (;;) {
    if (opts.maxBatches !== undefined && batches >= opts.maxBatches) return { scanned, categorized, after, done: false };
    // Time-bounded runs (the hourly step) stop between batches once their time is up.
    if (opts.untilMs !== undefined && batches > 0 && Date.now() >= opts.untilMs) return { scanned, categorized, after, done: false };
    batches++;
    const { rows } = await db.execute<{ id: string; mailbox_id: string; from_address: string | null; subject: string | null; headers: [string, string][] | null; calendar: boolean }>(sql`
      select id, mailbox_id, from_address, subject, headers,
        exists (select 1 from attachments a where a.message_id = messages.id
          and (a.content_type ilike 'text/calendar%' or a.content_type ilike 'application/ics%' or a.filename ilike '%.ics')) as calendar
      from messages
      where id > ${after}::uuid and direction = 'inbound' and category is null and not category_locked and headers is not null
      order by id limit ${batch}`);
    if (!rows.length) break;
    after = rows[rows.length - 1]!.id;
    scanned += rows.length;
    const byCategory = new Map<MessageCategory, string[]>();
    const sorted = rows.map((r) => {
      const headers = r.headers ?? [];
      const c = classifyMessage(headers, r.from_address, { calendar: r.calendar, subject: r.subject, headersComplete: storedHeadersComplete(headers) });
      return { r, c, listDomain: c === "newsletter" ? listPostDomain(headers) : null };
    });
    // Internal mailing lists: one lookup for the whole batch, not one per newsletter.
    const internal = await internalLists(db, sorted.filter((x) => x.listDomain).map((x) => [x.r.mailbox_id, x.listDomain!] as const));
    for (const { r, c, listDomain } of sorted) {
      if (!c || (listDomain && internal.has(`${r.mailbox_id}|${listDomain}`))) continue;
      byCategory.set(c, [...(byCategory.get(c) ?? []), r.id]);
    }
    for (const [c, ids] of byCategory) {
      // Senders a mailbox excluded stay ordinary; so do messages the user cleared.
      const r = await db.execute(sql`update messages set category = ${c}
        where id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}) and category is null and not category_locked
          and not exists (select 1 from smart_view_senders s where s.mailbox_id = messages.mailbox_id and s.address = lower(messages.from_address::text))`);
      categorized += r.rowCount ?? 0;
    }
    opts.log?.(`scanned ${scanned}, categorized ${categorized}`);
  }
  return { scanned, categorized, after, done: true };
}

/**
 * The hourly maintenance step (jobs/handlers.ts): continues the one-time backfill where it stopped, as many batches
 * as fit in its time budget (budgetMs) per run, until it has gone through all mail once (smart_view_backfill.done_at, migration 0106). Then a no-op.
 */
export async function backfillStep(opts: { batch?: number; maxBatches?: number; budgetMs?: number } = {}): Promise<{ scanned: number; categorized: number; done: boolean }> {
  const db = getDb();
  const { rows } = await db.execute<{ after: string; done_at: string | null }>(sql`select after::text as after, done_at from smart_view_backfill where id = 1`);
  const state = rows[0];
  if (!state || state.done_at) return { scanned: 0, categorized: 0, done: true };
  // Up to 100 000 messages per run, but no longer than about two minutes of the hourly job.
  const r = await backfillCategories({ batch: opts.batch ?? 2000, maxBatches: opts.maxBatches ?? 50, untilMs: Date.now() + (opts.budgetMs ?? 120_000), after: state.after });
  await db.execute(sql`update smart_view_backfill set after = ${r.after}::uuid, done_at = ${r.done ? sql`now()` : sql`null`} where id = 1`);
  if (r.categorized) console.log(`[smart views] backfill: ${r.categorized} of ${r.scanned} message(s) categorized${r.done ? ", done" : ""}`);
  return { scanned: r.scanned, categorized: r.categorized, done: r.done };
}

/** Mark the one-time backfill finished (scripts/backfill-smart-views.ts ran it in full). */
export async function markBackfillDone(): Promise<void> {
  await getDb().execute(sql`update smart_view_backfill set done_at = now() where id = 1`);
}

/** smart_view_backfill row of the one-off re-check of newsletters (migration 0110). */
const RECHECK_ROW = 2;
/** How far back the re-check looks: older newsletters stay where they are. */
export const RECHECK_DAYS = 180;

/**
 * One-off re-check after the ninth audit's rule change (a Feedback-ID with List-Unsubscribe no longer makes a
 * newsletter by itself; security subjects need a transactional sign): received mail of the last RECHECK_DAYS still in
 * Newsletters is classified again from its stored headers and subject, and moved to Notifications only when the rules
 * now say so. Never mail the user sorted (category_locked) nor from senders a mailbox took out of the views. A batch at
 * a time in id order from `after`; `done` once the end is reached.
 */
export async function recheckNewsletters(opts: { batch?: number; maxBatches?: number; untilMs?: number; after?: string } = {}): Promise<{ scanned: number; moved: number; after: string; done: boolean }> {
  const db = getDb();
  const batch = opts.batch ?? 1000;
  let after = opts.after ?? "00000000-0000-0000-0000-000000000000", scanned = 0, moved = 0, batches = 0;
  for (;;) {
    if (opts.maxBatches !== undefined && batches >= opts.maxBatches) return { scanned, moved, after, done: false };
    if (opts.untilMs !== undefined && batches > 0 && Date.now() >= opts.untilMs) return { scanned, moved, after, done: false };
    batches++;
    // Newsletters only, in id order: the partial index messages_newsletter_id_idx (migration 0114) walks just those,
    // and a statement timeout keeps one batch from holding the hourly job (it continues from `after` next time).
    const { rows } = await db.transaction(async (tx) => {
      await tx.execute(sql`set local statement_timeout = '15s'`);
      return tx.execute<{ id: string; from_address: string | null; subject: string | null; headers: [string, string][] | null }>(sql`
        select id, from_address, subject, headers from messages
        where id > ${after}::uuid and category = 'newsletter' and direction = 'inbound' and not category_locked and headers is not null
          and received_at > now() - make_interval(days => ${RECHECK_DAYS})
        order by id limit ${batch}`);
    });
    if (!rows.length) break;
    after = rows[rows.length - 1]!.id;
    scanned += rows.length;
    const ids = rows.filter((r) => classifyMessage(r.headers ?? [], r.from_address, { subject: r.subject, headersComplete: storedHeadersComplete(r.headers ?? []) }) === "notification").map((r) => r.id);
    if (ids.length) {
      const r = await db.execute(sql`update messages set category = 'notification'
        where id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}) and category = 'newsletter' and not category_locked
          and not exists (select 1 from smart_view_senders s where s.mailbox_id = messages.mailbox_id and s.address = lower(messages.from_address::text))`);
      moved += r.rowCount ?? 0;
    }
  }
  return { scanned, moved, after, done: true };
}

/**
 * The hourly maintenance step for recheckNewsletters: continues where it stopped (smart_view_backfill row 2, added by
 * migration 0110) within a time budget, until done once. Then a no-op; nothing when the migration hasn't added the row.
 */
export async function recheckStep(opts: { batch?: number; maxBatches?: number; budgetMs?: number } = {}): Promise<{ scanned: number; moved: number; done: boolean }> {
  const db = getDb();
  const { rows } = await db.execute<{ after: string; done_at: string | null }>(sql`select after::text as after, done_at from smart_view_backfill where id = ${RECHECK_ROW}`);
  const state = rows[0];
  if (!state || state.done_at) return { scanned: 0, moved: 0, done: true };
  const r = await recheckNewsletters({ batch: opts.batch ?? 2000, maxBatches: opts.maxBatches ?? 50, untilMs: Date.now() + (opts.budgetMs ?? 60_000), after: state.after });
  await db.execute(sql`update smart_view_backfill set after = ${r.after}::uuid, done_at = ${r.done ? sql`now()` : sql`null`} where id = ${RECHECK_ROW}`);
  if (r.moved) console.log(`[smart views] re-check: ${r.moved} of ${r.scanned} newsletter(s) moved to Notifications${r.done ? ", done" : ""}`);
  return { scanned: r.scanned, moved: r.moved, done: r.done };
}
