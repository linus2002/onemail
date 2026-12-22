/**
 * Smart views: received mail sorted into "Newsletters" and "Notifications" (messages.category, migration 0104).
 * Decided once, when the message is stored (ingest.ts, imports included), from its headers; older mail is
 * classified by scripts/backfill-smart-views.ts from the headers stored with it.
 *
 * The rules prefer precision over recall: a message is left alone unless its headers say plainly what it is.
 *
 * Notification (automated system mail), when any of these holds:
 *   1. Auto-Submitted (RFC 3834) is auto-generated / auto-notified (anything but "no" and "auto-replied":
 *      an out-of-office answer is a person's reply, not a notification).
 *   2. The sender's address is a no-reply or system address: no-reply, noreply, do-not-reply, donotreply,
 *      notification(s), notify, alert(s), mailer-daemon, postmaster (with or without a +tag / -suffix).
 *   3. A delivery report (Content-Type multipart/report: bounces, read receipts).
 *   4. Two weaker signals together: X-Auto-Response-Suppress (set by mailing systems that don't want
 *      auto-replies), a Feedback-ID naming a notification / transactional stream, or Precedence: auto_reply,
 *      while the message is not a reply in a conversation.
 * Newsletter (bulk mail), when it isn't a notification and:
 *   - it carries List-Unsubscribe or List-Id, or Precedence: bulk / list / junk, and
 *   - it is not a reply (no In-Reply-To or References): a person answering on a mailing list, or copying the
 *     list in a reply to you, is conversation, not a newsletter.
 *
 * "Not a newsletter" / "Not a notification" in the reader clears the category of the sender's messages and
 * remembers the sender (smart_view_senders): later mail from them is never categorized. The memory is per
 * mailbox, the same as the category it governs: for a personal mailbox that is per person; a shared
 * mailbox's members share it.
 */
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { normalizeEmail } from "./address";
import { publish } from "../platform/realtime";
import { notFound } from "../platform/errors";
import type { MailboxContext } from "../auth/authz";

export type MessageCategory = "newsletter" | "notification";
export const MESSAGE_CATEGORIES = ["newsletter", "notification"] as const;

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
const NOTIFICATION_FEEDBACK = /notif|alert|transact|security|account|receipt|order|billing|password|verif/i;

/** Whether an address is a no-reply or system sender (rule 2 above). */
export function isNoReplyAddress(address: string | null | undefined): boolean {
  const local = (address ?? "").split("@")[0] ?? "";
  return NO_REPLY_LOCAL.test(local);
}

/** The category of a received message, from its headers and sender (null: ordinary mail). */
export function classifyMessage(headers: HeaderPairs, fromAddress: string | null | undefined): MessageCategory | null {
  const h = headerValues(headers);
  const first = (n: string) => (h.get(n)?.[0] ?? "").toLowerCase();
  const has = (n: string) => (h.get(n) ?? []).some((v) => v !== "");
  const isReply = has("in-reply-to") || has("references");

  const autoSubmitted = first("auto-submitted").split(";")[0]!.trim();
  if (autoSubmitted && autoSubmitted !== "no" && autoSubmitted !== "auto-replied") return "notification";
  if (isNoReplyAddress(fromAddress)) return "notification";
  if (/^multipart\/report\b/.test(first("content-type"))) return "notification";
  const precedence = first("precedence");
  if (!isReply) {
    const weak = [has("x-auto-response-suppress"), NOTIFICATION_FEEDBACK.test(first("feedback-id")), precedence === "auto_reply"].filter(Boolean).length;
    if (weak >= 2) return "notification";
  }

  if (isReply) return null;
  if (has("list-unsubscribe") || has("list-id") || ["bulk", "list", "junk"].includes(precedence)) return "newsletter";
  return null;
}

/** Whether the mailbox was told this sender's mail is ordinary ("Not a newsletter" / "Not a notification"). */
export async function senderExcluded(tx: DBOrTx, mailboxId: string, fromAddress: string | null | undefined): Promise<boolean> {
  if (!fromAddress) return false;
  const r = await tx.execute(sql`select 1 from smart_view_senders where mailbox_id = ${mailboxId} and address = ${normalizeEmail(fromAddress)} limit 1`);
  return r.rows.length > 0;
}

/** The category to store with a message being delivered to a mailbox: received mail only, never for excluded senders. */
export async function categoryFor(tx: DBOrTx, mailboxId: string, category: MessageCategory | null, fromAddress: string | null | undefined, direction: string): Promise<MessageCategory | null> {
  if (!category || direction !== "inbound") return null;
  return (await senderExcluded(tx, mailboxId, fromAddress)) ? null : category;
}

/**
 * "Not a newsletter" / "Not a notification": the message, and the sender's other messages in that category, become
 * ordinary mail, and the sender is remembered so later mail from them isn't categorized.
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
      const r = await tx.update(m).set({ category: null })
        .where(and(eq(m.mailboxId, mb.mailboxId), sql`${m.category} is not null`, sql`lower(${m.fromAddress}::text) = ${address}`)).returning({ id: m.id });
      return r.map((x) => x.id);
    }
    const r = await tx.update(m).set({ category: null }).where(and(eq(m.id, msg.id), eq(m.mailboxId, mb.mailboxId))).returning({ id: m.id });
    return r.map((x) => x.id);
  });
  if (ids.length) await publish({ type: "mail.changed", mailboxId: mb.mailboxId, messageIds: ids });
  return { cleared: ids.length, address };
}

/** Senders whose mail this mailbox keeps out of the smart views (Settings → Folders). */
export async function listExcludedSenders(mailboxId: string) {
  return getDb().select({ address: schema.smartViewSenders.address, category: schema.smartViewSenders.category, createdAt: schema.smartViewSenders.createdAt })
    .from(schema.smartViewSenders).where(eq(schema.smartViewSenders.mailboxId, mailboxId)).orderBy(schema.smartViewSenders.address);
}

/** Forget a sender: their later mail is categorized again (mail already received stays as it is). */
export async function removeExcludedSender(mailboxId: string, address: string): Promise<void> {
  await getDb().delete(schema.smartViewSenders).where(and(eq(schema.smartViewSenders.mailboxId, mailboxId), eq(schema.smartViewSenders.address, normalizeEmail(address))));
}

export const senderInput = z.object({ address: z.string().min(3).max(320) });

/**
 * Classify mail stored before smart views (or re-check after changing the rules): received messages without a
 * category, by their stored headers, a batch at a time. Returns how many were looked at and categorized.
 */
export async function backfillCategories(opts: { batch?: number; log?: (s: string) => void } = {}): Promise<{ scanned: number; categorized: number }> {
  const db = getDb();
  const batch = opts.batch ?? 1000;
  let after = "00000000-0000-0000-0000-000000000000", scanned = 0, categorized = 0;
  for (;;) {
    const { rows } = await db.execute<{ id: string; mailbox_id: string; from_address: string | null; headers: [string, string][] | null }>(sql`
      select id, mailbox_id, from_address, headers from messages
      where id > ${after}::uuid and direction = 'inbound' and category is null and headers is not null
      order by id limit ${batch}`);
    if (!rows.length) break;
    after = rows[rows.length - 1]!.id;
    scanned += rows.length;
    const byCategory = new Map<MessageCategory, string[]>();
    for (const r of rows) {
      const c = classifyMessage(r.headers ?? [], r.from_address);
      if (c) byCategory.set(c, [...(byCategory.get(c) ?? []), r.id]);
    }
    for (const [c, ids] of byCategory) {
      // Senders a mailbox excluded stay ordinary.
      const r = await db.execute(sql`update messages set category = ${c}
        where id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}) and category is null
          and not exists (select 1 from smart_view_senders s where s.mailbox_id = messages.mailbox_id and s.address = lower(messages.from_address::text))`);
      categorized += r.rowCount ?? 0;
    }
    opts.log?.(`scanned ${scanned}, categorized ${categorized}`);
  }
  return { scanned, categorized };
}
