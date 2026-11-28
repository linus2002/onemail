/**
 * Composer backend: drafts (autosave), reply/forward preparation, send with
 * outgoing rules, undo-send window and scheduled send (both via Outbox + a
 * delayed job), MIME generation, and dispatch to local or remote delivery.
 */
import { sendAsFor, verifiedSendAs } from "./send-as";
import { and, eq, inArray, sql } from "drizzle-orm";
import MailComposer from "nodemailer/lib/mail-composer";
import { z } from "zod";
import { getDb, schema, type Tx } from "../db";
import type { AddressJson } from "../db/schema";
import { AppError, notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { enqueue } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { folderByKind } from "../org/provisioning";
import type { MailboxContext } from "../auth/authz";
import { assertHeaderSafe, domainOf, formatAddress, isValidEmail, parseAddressList } from "./address";
import { htmlToText, makeSnippet, sanitizeEmailHtml, textToHtml } from "./sanitize";
import { normalizeSubject } from "./threading";
import { evaluateFilters, type Action, type Condition, type RuleFilter } from "./rules";
import { addressInScope, checkOutbound, orgDomainNames } from "./policy";
import { formatForUser } from "../settings/preferences";

const m = schema.messages;

export const composeSchema = z.object({
  draftId: z.string().uuid().optional(),
  from: z.string().email(),
  to: z.string().max(20000).default(""),
  cc: z.string().max(20000).default(""),
  bcc: z.string().max(20000).default(""),
  subject: z.string().max(998).default(""),
  html: z.string().max(5_000_000).default(""),
  plainText: z.boolean().default(false),
  priority: z.enum(["high", "normal", "low"]).default("normal"),
  requestReadReceipt: z.boolean().default(false),
  attachmentIds: z.array(z.string().uuid()).max(100).default([]),
  inReplyToMessageId: z.string().uuid().optional(),
  forwardOfMessageId: z.string().uuid().optional(),
  replyMode: z.enum(["reply", "reply_all", "forward"]).optional(),
  saveAsTemplate: z.boolean().default(false),
});
export type ComposeInput = z.infer<typeof composeSchema>;

export const MAX_RECIPIENTS = 500;

function recipients(input: ComposeInput) {
  const to = parseAddressList(input.to), cc = parseAddressList(input.cc), bcc = parseAddressList(input.bcc);
  return { to, cc, bcc };
}

/** Addresses this mailbox may send as: its own, its aliases, and verified Send-mail-as addresses. */
export async function allowedFromAddresses(tx: Tx | ReturnType<typeof getDb>, mailboxId: string, primary: string) {
  const aliases = await tx.select({ address: schema.mailboxAliases.address }).from(schema.mailboxAliases).where(eq(schema.mailboxAliases.mailboxId, mailboxId));
  const sendAs = await verifiedSendAs(mailboxId); // verified outside addresses (Send mail as), when the policy allows them
  return [primary.toLowerCase(), ...aliases.map((a) => a.address.toLowerCase()), ...sendAs.map((s) => s.address.toLowerCase())];
}

/** Autosave / explicit save. Creates or updates the draft row (and links uploaded attachments). */
export async function saveDraft(ctx: MailboxContext, raw: ComposeInput): Promise<{ id: string }> {
  const input = composeSchema.parse(raw);
  const db = getDb();
  return db.transaction(async (tx) => {
    const folder = await folderByKind(tx, ctx.mailboxId, input.saveAsTemplate ? "templates" : "drafts");
    const { to, cc, bcc } = recipients(input);
    // Sending as an outside address uses the name and Reply-To set up for it.
    const sendAs = await sendAsFor(ctx.mailboxId, input.from);
    const html = input.plainText ? null : sanitizeEmailHtml(input.html, { allowRemoteImages: true }).html;
    const text = input.plainText ? input.html : htmlToText(input.html);
    const values = {
      mailboxId: ctx.mailboxId, folderId: folder.id, direction: "local" as const, subject: assertHeaderSafe(input.subject, "subject"),
      fromAddress: input.from.toLowerCase(), fromName: sendAs?.displayName ?? ctx.displayName, toList: to, ccList: cc, bccList: bcc,
      replyTo: sendAs?.replyTo ? [{ address: sendAs.replyTo }] : [],
      htmlBody: html, textBody: text, snippet: makeSnippet(text), priority: input.priority, readReceiptRequested: input.requestReadReceipt,
      isRead: true, receivedAt: new Date(), sizeBytes: Buffer.byteLength(input.html),
      references: [] as string[],
    };
    let id = input.draftId;
    if (id) {
      const existing = await tx.query.messages.findFirst({ where: and(eq(m.id, id), eq(m.mailboxId, ctx.mailboxId)) });
      if (!existing) throw notFound("Draft");
      const draftFolders = [folder.id, (await folderByKind(tx, ctx.mailboxId, "drafts")).id];
      if (!draftFolders.includes(existing.folderId)) throw new AppError("conflict", "This message is no longer a draft");
      await tx.update(m).set({ ...values, inReplyTo: existing.inReplyTo, references: existing.references }).where(eq(m.id, id));
    } else {
      let inReplyTo: string | null = null;
      let refs: string[] = [];
      let conversationId: string | null = null;
      const parentId = input.inReplyToMessageId ?? input.forwardOfMessageId;
      if (parentId) {
        const parent = await tx.query.messages.findFirst({ where: and(eq(m.id, parentId), eq(m.mailboxId, ctx.mailboxId)) });
        if (parent && input.inReplyToMessageId) {
          inReplyTo = parent.messageIdHeader;
          refs = [...parent.references, ...(parent.messageIdHeader ? [parent.messageIdHeader] : [])].slice(-30);
          conversationId = parent.conversationId;
        }
      }
      const [row] = await tx.insert(m).values({ ...values, inReplyTo, references: refs, conversationId }).returning({ id: m.id });
      id = row!.id;
    }
    if (input.attachmentIds.length) {
      await tx.update(schema.attachments).set({ messageId: id })
        .where(and(eq(schema.attachments.mailboxId, ctx.mailboxId), inArray(schema.attachments.id, input.attachmentIds), sql`(${schema.attachments.messageId} is null or ${schema.attachments.messageId} = ${id})`));
    }
    await tx.update(m).set({ hasAttachments: input.attachmentIds.length > 0 }).where(eq(m.id, id));
    await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: [id] }, tx);
    return { id };
  });
}

export async function discardDraft(ctx: MailboxContext, draftId: string) {
  const db = getDb();
  const drafts = await folderByKind(db, ctx.mailboxId, "drafts");
  const res = await db.delete(m).where(and(eq(m.id, draftId), eq(m.mailboxId, ctx.mailboxId), eq(m.folderId, drafts.id))).returning({ id: m.id });
  if (!res.length) throw notFound("Draft");
  await publish({ type: "mail.changed", mailboxId: ctx.mailboxId });
}

export interface SendOptions {
  /** Undo-send window in seconds (0 = immediate). */
  undoSeconds: number;
  scheduledAt?: Date;
}

/**
 * Validates, applies outgoing filters, moves the draft to Outbox and enqueues the
 * send job at now+undo or the scheduled time. Returns the outbox message id.
 */
export async function sendMessage(ctx: MailboxContext, raw: ComposeInput, opts: SendOptions) {
  if (ctx.permission !== "owner" && ctx.permission !== "delegate") throw new AppError("forbidden", "You cannot send from this mailbox");
  const input = composeSchema.parse(raw);
  const { to, cc, bcc } = recipients(input);
  const all = [...to, ...cc, ...bcc];
  if (all.length === 0) throw new AppError("invalid_input", "Add at least one recipient");
  if (all.length > MAX_RECIPIENTS) throw new AppError("invalid_input", `A message can have at most ${MAX_RECIPIENTS} recipients`);
  const bad = all.filter((a) => !isValidEmail(a.address));
  if (bad.length) throw new AppError("invalid_input", `Invalid address: ${bad.map((b) => b.address).join(", ")}`);
  if (opts.scheduledAt && opts.scheduledAt.getTime() < Date.now() - 60_000) throw new AppError("invalid_input", "Scheduled time is in the past");

  const db = getDb();
  const allowed = await allowedFromAddresses(db, ctx.mailboxId, ctx.address);
  if (!allowed.includes(input.from.toLowerCase())) throw new AppError("forbidden", "You are not allowed to send as this address");

  const atts = input.attachmentIds.length
    ? await db.select({ filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes }).from(schema.attachments)
      .where(and(eq(schema.attachments.mailboxId, ctx.mailboxId), inArray(schema.attachments.id, input.attachmentIds)))
    : [];
  const rules = await checkOutbound(ctx.mailboxId, all.map((a) => a.address), atts);

  const { id } = await saveDraft(ctx, input);
  const runAt = opts.scheduledAt ?? new Date(Date.now() + Math.max(0, Math.min(opts.undoSeconds, 120)) * 1000);
  await db.transaction(async (tx) => {
    const filterRows = await tx.select().from(schema.filters)
      .where(and(eq(schema.filters.mailboxId, ctx.mailboxId), eq(schema.filters.direction, "outgoing"), eq(schema.filters.enabled, true)));
    const plan = evaluateFilters(filterRows.map((f): RuleFilter => ({
      id: f.id, enabled: f.enabled, position: f.position, match: f.match, stopProcessing: f.stopProcessing,
      conditions: f.conditions as Condition[], actions: f.actions as Action[],
    })), {
      from: input.from.toLowerCase(), to: to.map((a) => a.address), cc: cc.map((a) => a.address), bcc: bcc.map((a) => a.address),
      deliveredTo: "", subject: input.subject, content: input.plainText ? input.html : htmlToText(input.html), priority: input.priority,
      attachments: [], mailboxAddresses: allowed,
    });
    const extraCc: AddressJson[] = plan.autoCc.map((address) => ({ address }));
    const extraBcc: AddressJson[] = plan.autoBcc.map((address) => ({ address }));
    if (rules.sending.scope !== "anyone" && (extraCc.length || extraBcc.length)) {
      const internal = await orgDomainNames(ctx.orgId);
      const outside = [...extraCc, ...extraBcc].filter((a) => !addressInScope(rules.sending, a.address, internal));
      if (outside.length) throw new AppError("forbidden", `An outgoing filter adds ${outside[0]!.address}, which your organization's mail policy does not allow sending to`);
    }
    const outbox = await folderByKind(tx, ctx.mailboxId, "outbox");
    await tx.update(m).set({
      folderId: outbox.id, direction: "outbound", scheduledSendAt: runAt,
      ccList: [...cc, ...extraCc], bccList: [...bcc, ...extraBcc],
      priority: plan.priority ?? input.priority, readReceiptRequested: input.requestReadReceipt || Boolean(plan.askReceipt),
      flag: plan.flag ?? "none",
    }).where(eq(m.id, id));
    await enqueue("mail.send", {
      mailboxId: ctx.mailboxId, messageId: id, sentFolderId: plan.moveToFolderId ?? null, tagIds: plan.tagIds, archive: Boolean(plan.archive),
      replyMode: input.replyMode ?? null, parentId: input.inReplyToMessageId ?? input.forwardOfMessageId ?? null,
    }, { tx, runAt, dedupeKey: id, maxAttempts: 3 });
    for (const f of plan.matched) await tx.update(schema.filters).set({ matchCount: sql`${schema.filters.matchCount} + 1` }).where(eq(schema.filters.id, f.filterId));
    await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: [id] }, tx);
  });
  return { messageId: id, sendAt: runAt.toISOString() };
}

/** Undo send / stop schedule: pulls a not-yet-dispatched message back into Drafts. */
export async function cancelSend(ctx: MailboxContext, messageId: string) {
  const db = getDb();
  await db.transaction(async (tx) => {
    const outbox = await folderByKind(tx, ctx.mailboxId, "outbox");
    const msg = await tx.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, ctx.mailboxId), eq(m.folderId, outbox.id)) });
    if (!msg) throw new AppError("conflict", "This message has already been sent");
    const cancelled = await tx.update(schema.jobs).set({ status: "done", finishedAt: new Date(), lastError: "cancelled by user" })
      .where(and(eq(schema.jobs.queue, "mail.send"), eq(schema.jobs.dedupeKey, messageId), eq(schema.jobs.status, "pending"))).returning({ id: schema.jobs.id });
    if (!cancelled.length) throw new AppError("conflict", "This message is already being sent");
    const drafts = await folderByKind(tx, ctx.mailboxId, "drafts");
    await tx.update(m).set({ folderId: drafts.id, direction: "local", scheduledSendAt: null }).where(eq(m.id, messageId));
  });
  await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: [messageId] });
}

/** Builds RFC 5322 bytes for an outbox message. */
export async function buildMime(messageId: string): Promise<{ raw: Buffer; messageIdHeader: string; envelope: { from: string; to: string[] } }> {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: eq(m.id, messageId) });
  if (!msg) throw notFound("Message");
  const atts = await db.select().from(schema.attachments).where(eq(schema.attachments.messageId, messageId));
  const from = msg.fromAddress!;
  const messageIdHeader = msg.messageIdHeader ?? `<${crypto.randomUUID()}@${domainOf(from)}>`;
  // Send mail as an outside address without its own SMTP: say who actually sent it (Sender:) and use the mailbox as envelope sender.
  const sendAs = await sendAsFor(msg.mailboxId, from);
  const viaUs = sendAs && !sendAs.smtpHost ? (await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, msg.mailboxId) }))?.address ?? null : null;
  const html = msg.htmlBody;
  const text = msg.textBody ?? (html ? htmlToText(html) : "");
  const composer = new MailComposer({
    from: formatAddress({ name: msg.fromName ?? undefined, address: from }),
    to: msg.toList.map(formatAddress),
    cc: msg.ccList.map(formatAddress),
    replyTo: msg.replyTo.length ? msg.replyTo.map(formatAddress) : undefined,
    sender: viaUs ?? undefined,
    // Bcc is deliberately not written into headers; it only appears in the envelope.
    subject: msg.subject,
    messageId: messageIdHeader,
    inReplyTo: msg.inReplyTo ?? undefined,
    references: msg.references.length ? msg.references.join(" ") : undefined,
    date: new Date(),
    priority: msg.priority,
    headers: msg.readReceiptRequested ? { "Disposition-Notification-To": from } : undefined,
    text,
    html: html ?? undefined,
    attachments: await Promise.all(atts.map(async (a) => ({
      filename: a.filename, contentType: a.contentType, content: await blobStore().get(a.blobKey),
      cid: a.isInline && a.contentId ? a.contentId : undefined,
    }))),
  });
  const raw = await new Promise<Buffer>((resolve, reject) => composer.compile().build((err, buf) => (err ? reject(err) : resolve(buf))));
  const envelopeTo = [...msg.toList, ...msg.ccList, ...msg.bccList].map((a) => a.address);
  return { raw, messageIdHeader, envelope: { from: viaUs ?? from, to: [...new Set(envelopeTo)] } };
}

/** Prefill data for reply / reply-all / forward. */
export async function prepareReply(ctx: MailboxContext, messageId: string, mode: "reply" | "reply_all" | "forward", userId?: string) {
  const msg = await getDb().query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, ctx.mailboxId)) });
  if (!msg) throw notFound("Message");
  const mine = new Set(await allowedFromAddresses(getDb(), ctx.mailboxId, ctx.address));
  const sender: AddressJson[] = msg.replyTo.length ? msg.replyTo : msg.fromAddress ? [{ name: msg.fromName ?? undefined, address: msg.fromAddress }] : [];
  let to: AddressJson[] = [];
  let cc: AddressJson[] = [];
  if (mode === "reply") to = msg.direction === "outbound" ? msg.toList : sender;
  if (mode === "reply_all") {
    to = msg.direction === "outbound" ? msg.toList : [...sender, ...msg.toList.filter((a) => !mine.has(a.address))];
    cc = msg.ccList.filter((a) => !mine.has(a.address));
  }
  // Reply from the address the mail was sent to, when it is one of ours.
  const deliveredTo = [...msg.toList, ...msg.ccList].find((a) => mine.has(a.address))?.address ?? ctx.address;
  const base = normalizeSubject(msg.subject) ? msg.subject.replace(/^\s*((re|fwd?)\s*:\s*)+/i, "") : msg.subject;
  const subject = mode === "forward" ? `Fwd: ${base}` : `Re: ${base}`;
  // "On <date>, X wrote:" in the replying person's time zone and formats.
  const when = await formatForUser(userId ?? null, msg.sentAt ?? msg.receivedAt, "dateTimeLong");
  const who = msg.fromName ? `${msg.fromName} <${msg.fromAddress}>` : msg.fromAddress ?? "";
  const original = msg.htmlBody ?? textToHtml(msg.textBody ?? "");
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const header = mode === "forward"
    ? `<p>---------- Forwarded message ----------<br>From: ${esc(who)}<br>Date: ${esc(when)}<br>Subject: ${esc(msg.subject)}<br>To: ${esc(msg.toList.map(formatAddress).join(", "))}</p>`
    : `<p>On ${esc(when)}, ${esc(who)} wrote:</p>`;
  const quoted = `<br><br>${header}<blockquote style="margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex">${original}</blockquote>`;
  const dedupe = (list: AddressJson[]) => [...new Map(list.map((a) => [a.address, a])).values()];
  return {
    from: deliveredTo,
    to: dedupe(to).map(formatAddress).join(", "),
    cc: dedupe(cc).map(formatAddress).join(", "),
    subject, html: quoted,
    inReplyToMessageId: mode === "forward" ? undefined : msg.id,
    forwardOfMessageId: mode === "forward" ? msg.id : undefined,
    forwardAttachmentIds: mode === "forward" ? await copyAttachmentsForForward(ctx.mailboxId, msg.id) : [],
  };
}

async function copyAttachmentsForForward(mailboxId: string, messageId: string): Promise<string[]> {
  const db = getDb();
  const atts = await db.select().from(schema.attachments).where(and(eq(schema.attachments.messageId, messageId), eq(schema.attachments.isInline, false)));
  if (!atts.length) return [];
  const rows = await db.insert(schema.attachments).values(atts.map(({ id: _i, createdAt: _c, messageId: _m, ...a }) => ({ ...a, messageId: null, mailboxId }))).returning({ id: schema.attachments.id });
  return rows.map((r) => r.id);
}

/** Records recipients for autocomplete "frequently contacted" ranking. */
export async function bumpRecipientStats(tx: Tx, userId: string, list: AddressJson[]) {
  for (const a of list) {
    await tx.insert(schema.recipientStats).values({ userId, address: a.address, name: a.name ?? null, useCount: 1 })
      .onConflictDoUpdate({
        target: [schema.recipientStats.userId, schema.recipientStats.address],
        set: { useCount: sql`${schema.recipientStats.useCount} + 1`, lastUsedAt: new Date(), name: sql`coalesce(excluded.name, ${schema.recipientStats.name})` },
      });
  }
}

