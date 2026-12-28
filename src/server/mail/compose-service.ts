/**
 * Composer backend: drafts (autosave), reply/forward preparation, send with
 * outgoing rules, undo-send window and scheduled send (both via Outbox + a
 * delayed job), MIME generation, and dispatch to local or remote delivery.
 */
import { refusedByOutboundRule } from "./org-mail-rules";
import { confidentialInput } from "./confidential";
import { sendAsFor, verifiedSendAs } from "./send-as";
import { and, eq, inArray, ne, notInArray, sql } from "drizzle-orm";
import MailComposer from "nodemailer/lib/mail-composer";
import { z } from "zod";
import { getDb, schema, type Tx } from "../db";
import type { AddressJson } from "../db/schema";
import { AppError, notFound } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { enqueue, PermanentJobError } from "../platform/jobs";
import { assertWarmup } from "./reputation";
import { publish } from "../platform/realtime";
import { folderByKind, templateFolderIds } from "../org/provisioning";
import type { MailboxContext } from "../auth/authz";
import { assertHeaderSafe, domainOf, formatAddress, isValidEmail, parseAddressList } from "./address";
import { htmlToText, makeSnippet, sanitizeEmailHtml, textToHtml } from "./sanitize";
import { normalizeSubject } from "./threading";
import { evaluateFilters, type Action, type Condition, type RuleFilter } from "./rules";
import { addressInScope, checkOutbound, orgDomainNames } from "./policy";
import { formatForUser } from "../settings/preferences";
import { assertDownloadable } from "../security/virus-scan";
import { withDomainAliases } from "./domain-alias";
import type { SendRepeat } from "./send-repeat";
import { attachSignatureAssets, fillTemplate, profileFor, renderFor, signatureBlock, type Profile } from "./org-signatures";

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
  /** S/MIME signing / encryption (mail/smime.ts). */
  smime: z.object({ sign: z.boolean(), encrypt: z.boolean() }).optional(),
  /** OpenPGP signing / encryption (mail/pgp.ts). */
  pgp: z.object({ sign: z.boolean(), encrypt: z.boolean() }).optional(),
  /** Confidential mail: recipients get a link instead of the message (mail/confidential.ts). */
  confidential: confidentialInput.nullable().optional(),
});
export type ComposeInput = z.infer<typeof composeSchema>;

export const MAX_RECIPIENTS = 500;

/** The message couldn't be signed or encrypted when it was built (certificate or key gone, expired): not retried. */
export class SendCryptoError extends PermanentJobError {}

function recipients(input: ComposeInput) {
  const to = parseAddressList(input.to), cc = parseAddressList(input.cc), bcc = parseAddressList(input.bcc);
  return { to, cc, bcc };
}

/**
 * Addresses this mailbox may send as: its own, its aliases, their spellings on the
 * organization's verified domain aliases, and verified Send-mail-as addresses.
 */
export async function allowedFromAddresses(tx: Tx | ReturnType<typeof getDb>, mailboxId: string, primary: string) {
  const aliases = await tx.select({ address: schema.mailboxAliases.address }).from(schema.mailboxAliases).where(eq(schema.mailboxAliases.mailboxId, mailboxId));
  const mb = await tx.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } });
  const own = [primary, ...aliases.map((a) => a.address)];
  const sendAs = await verifiedSendAs(mailboxId); // verified outside addresses (Send mail as), when the policy allows them
  return [...(mb ? await withDomainAliases(mb.orgId, own) : own.map((a) => a.toLowerCase())), ...sendAs.map((s) => s.address.toLowerCase())];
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
    // cid: images (pasted, from templates, organization signature logos) stay as cid: references: the
    // MIME carries them as inline parts and the reader maps them to attachment URLs for display.
    const html = input.plainText ? null : sanitizeEmailHtml(input.html, { allowRemoteImages: true, resolveCid: (cid) => `cid:${cid}` }).html;
    const text = input.plainText ? input.html : htmlToText(input.html);
    const values = {
      mailboxId: ctx.mailboxId, folderId: folder.id, direction: "local" as const, subject: assertHeaderSafe(input.subject, "subject"),
      fromAddress: input.from.toLowerCase(), fromName: sendAs?.displayName ?? ctx.displayName, toList: to, ccList: cc, bccList: bcc,
      replyTo: sendAs?.replyTo ? [{ address: sendAs.replyTo }] : [],
      htmlBody: html, textBody: text, snippet: makeSnippet(text), priority: input.priority, readReceiptRequested: input.requestReadReceipt,
      smime: input.smime && (input.smime.sign || input.smime.encrypt) ? { request: input.smime } : null,
      pgp: input.pgp && (input.pgp.sign || input.pgp.encrypt) ? { request: input.pgp } : null,
      confidential: input.confidential ? { expiresDays: input.confidential.expiresDays, passcode: input.confidential.passcode } : null,
      isRead: true, receivedAt: new Date(), sizeBytes: Buffer.byteLength(input.html),
      references: [] as string[],
    };
    let id = input.draftId;
    if (id) {
      // Locked: a send of this draft running at the same moment is seen once it commits (then it's no longer a draft).
      const [existing] = await tx.select().from(m).where(and(eq(m.id, id), eq(m.mailboxId, ctx.mailboxId))).for("update");
      if (!existing) throw notFound("Draft");
      const draftFolders = [folder.id, (await folderByKind(tx, ctx.mailboxId, "drafts")).id];
      if (!draftFolders.includes(existing.folderId)) throw new AppError("conflict", "This message is no longer a draft");
      await tx.update(m).set({ ...values, inReplyTo: existing.inReplyTo, references: existing.references }).where(eq(m.id, id));
      // The storage counter follows the draft's size (quota checks read the counter, not the messages).
      const delta = values.sizeBytes - existing.sizeBytes;
      if (delta) await tx.update(schema.mailboxes).set({ usedBytes: sql`greatest(0, ${schema.mailboxes.usedBytes} + ${delta})` }).where(eq(schema.mailboxes.id, ctx.mailboxId));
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
      await tx.update(schema.mailboxes).set({ usedBytes: sql`${schema.mailboxes.usedBytes} + ${values.sizeBytes}` }).where(eq(schema.mailboxes.id, ctx.mailboxId));
    }
    // Attachments removed in the editor leave the draft (otherwise they would still be sent with it).
    await tx.update(schema.attachments).set({ messageId: null })
      .where(and(eq(schema.attachments.messageId, id), ...(input.attachmentIds.length ? [notInArray(schema.attachments.id, input.attachmentIds)] : [])));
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
  /** Recurring send (needs scheduledAt): the rule, already resolved with the sender's time zone. */
  repeat?: SendRepeat;
  /** The person sending (shared mailboxes set to "on behalf of" name them in a Sender: header). */
  actorUserId?: string;
  /**
   * Chosen by the composer for one press of Send: the same request arriving twice (a retry after the answer was lost,
   * the offline queue sending it again) sends the message once. Given back when the send fails, so it can be retried.
   */
  sendKey?: string;
}

/**
 * Validates, applies outgoing filters, moves the draft to Outbox and enqueues the
 * send job at now+undo or the scheduled time. Returns the outbox message id.
 */
export async function sendMessage(ctx: MailboxContext, raw: ComposeInput, opts: SendOptions): Promise<SendResult> {
  if (!opts.sendKey) return sendOnce(ctx, raw, opts);
  // The key is claimed inside the send's transaction, with the message it sent: a send that fails (or a process that
  // dies) leaves no claim behind, and the same request again gets the first one's answer instead of an error.
  const key = `web-send:${ctx.mailboxId}:${opts.sendKey}`;
  const earlier = await sentWithKey(ctx, key);
  if (earlier) return earlier;
  try {
    return await sendOnce(ctx, raw, opts, key);
  } catch (e) {
    // Two copies of the request at once: the second waited for the first's claim, which has committed by now.
    if (e instanceof AppError && e.code === "conflict") {
      const first = await sentWithKey(ctx, key).catch(() => null);
      if (first) return first;
    }
    throw e;
  }
}

export type SendResult = { messageId: string; sendAt: string; undoSeconds: number; repeated?: boolean };
/**
 * A send of this key that already happened, answered as it was (repeated: true), by the server's clock now. Not when
 * that send was undone since (the message is back in Drafts): the claim is given back and the request goes ahead.
 */
async function sentWithKey(ctx: MailboxContext, key: string): Promise<SendResult | null> {
  const { onceRef, releaseOnce } = await import("./once");
  const messageId = await onceRef(key);
  if (!messageId) return null;
  const msg = await getDb().query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, ctx.mailboxId)), columns: { scheduledSendAt: true, sentAt: true, folderId: true } });
  if (msg) {
    const folder = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, msg.folderId), columns: { kind: true } });
    if (folder?.kind === "drafts") { await releaseOnce(key); return null; }
  }
  const at = msg?.scheduledSendAt ?? msg?.sentAt ?? new Date();
  return { messageId, sendAt: at.toISOString(), undoSeconds: Math.max(0, Math.round((at.getTime() - Date.now()) / 1000)), repeated: true };
}

/** Refused: a send of the same draft (another key, another tab) has it already. */
export const ALREADY_SENT = "This message is already being sent or was sent";

async function sendOnce(ctx: MailboxContext, raw: ComposeInput, opts: SendOptions, sendKey?: string): Promise<SendResult> {
  if (ctx.permission !== "owner" && ctx.permission !== "delegate") throw new AppError("forbidden", "You cannot send from this mailbox");
  const input = composeSchema.parse(raw);
  const { to, cc, bcc } = recipients(input);
  const all = [...to, ...cc, ...bcc];
  if (all.length === 0) throw new AppError("invalid_input", "Add at least one recipient");
  if (all.length > MAX_RECIPIENTS) throw new AppError("invalid_input", `A message can have at most ${MAX_RECIPIENTS} recipients`);
  const bad = all.filter((a) => !isValidEmail(a.address));
  if (bad.length) throw new AppError("invalid_input", `Invalid address: ${bad.map((b) => b.address).join(", ")}`);
  if (opts.scheduledAt && opts.scheduledAt.getTime() < Date.now() - 60_000) throw new AppError("invalid_input", "Scheduled time is in the past");
  if (opts.repeat && !opts.scheduledAt) throw new AppError("invalid_input", "Pick a date and time for a repeating message");
  const wantsPgp = Boolean(input.pgp && (input.pgp.sign || input.pgp.encrypt)), wantsSmime = Boolean(input.smime && (input.smime.sign || input.smime.encrypt));
  if (input.confidential && (wantsSmime || wantsPgp)) throw new AppError("invalid_input", "A confidential message can't also be signed or encrypted");
  if (wantsPgp && wantsSmime) throw new AppError("invalid_input", "Choose S/MIME or OpenPGP, not both");
  if (wantsPgp) {
    const { pgpReadiness } = await import("./pgp");
    const ready = await pgpReadiness(await smimeUserIds(ctx.mailboxId, opts.actorUserId), ctx.orgId, input.from, all.map((a) => a.address));
    if (!ready.canSign) throw new AppError("invalid_input", `You have no OpenPGP key for ${input.from}. Create or import one in Settings → Encryption.`);
    if (input.pgp!.encrypt && ready.missing.length) throw new AppError("invalid_input", `Can't encrypt: no OpenPGP key for ${ready.missing.join(", ")}.`);
  }

  const db = getDb();
  const allowed = await allowedFromAddresses(db, ctx.mailboxId, ctx.address);
  if (!allowed.includes(input.from.toLowerCase())) throw new AppError("forbidden", "You are not allowed to send as this address");
  if (input.attachmentIds.length) {
    const [bad] = await db.select({ filename: schema.attachments.filename, scanStatus: schema.attachments.scanStatus }).from(schema.attachments)
      .where(and(eq(schema.attachments.mailboxId, ctx.mailboxId), inArray(schema.attachments.id, input.attachmentIds), eq(schema.attachments.scanStatus, "infected"))).limit(1);
    if (bad) assertDownloadable(bad);
  }

  const atts = input.attachmentIds.length
    ? await db.select({ filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes, textContent: schema.attachments.textContent }).from(schema.attachments)
      .where(and(eq(schema.attachments.mailboxId, ctx.mailboxId), inArray(schema.attachments.id, input.attachmentIds)))
    : [];
  const content = [input.subject, input.plainText ? input.html : htmlToText(input.html), ...atts.map((a) => `${a.filename}\n${a.textContent ?? ""}`)].join("\n");
  const rules = await checkOutbound(ctx.mailboxId, all.map((a) => a.address), atts, content);
  // The organization's outgoing mail rules (org-mail-rules.ts): a refusal is told now, with the rule's message.
  const ruleRefusal = await refusedByOutboundRule(ctx.orgId, { senders: [input.from.toLowerCase()], recipients: all.map((a) => a.address.toLowerCase()), subject: input.subject });
  if (ruleRefusal) throw new AppError("forbidden", ruleRefusal);
  await assertWarmup(ctx.orgId, input.from, all.map((a) => a.address));
  // S/MIME: a certificate for the From address, and (to encrypt) one for every recipient, before anything is queued.
  if (input.smime && (input.smime.sign || input.smime.encrypt)) {
    const { sendReadiness } = await import("./smime");
    const ready = await sendReadiness(await smimeUserIds(ctx.mailboxId, opts.actorUserId), ctx.orgId, input.from, all.map((a) => a.address));
    if (!ready.canSign) throw new AppError("invalid_input", `You have no valid S/MIME certificate for ${input.from}. Import one in Settings → S/MIME.`);
    if (input.smime.encrypt && ready.missing.length) throw new AppError("invalid_input", `Can't encrypt: no certificate for ${ready.missing.join(", ")}. They need to send you a signed message first.`);
  }

  const { id } = await saveDraft(ctx, input);
  const runAt = opts.scheduledAt ?? new Date(Date.now() + Math.max(0, Math.min(opts.undoSeconds, 120)) * 1000);
  let keyTaken = false;
  await db.transaction(async (tx) => {
    // The send key, with this message: a second copy of the request waits here for this transaction, then is refused
    // (and answered with this send, sendMessage), or claims it itself if this one rolled back.
    if (sendKey) {
      const { claimOnce } = await import("./once");
      if (!(await claimOnce(sendKey, tx, id))) { keyTaken = true; throw new AppError("conflict", ALREADY_SENT); }
    }
    // Two sends of the same draft at once (a double click, two tabs) both got past saveDraft: the row lock makes the
    // second wait for the first, then find the message gone from Drafts, instead of adding the signature and
    // disclaimer twice and queueing it again (or re-sending a sent message).
    const savedIn = await folderByKind(tx, ctx.mailboxId, input.saveAsTemplate ? "templates" : "drafts");
    const [locked] = await tx.select({ folderId: m.folderId }).from(m).where(and(eq(m.id, id), eq(m.mailboxId, ctx.mailboxId))).for("update");
    if (!locked || locked.folderId !== savedIn.id) throw new AppError("conflict", ALREADY_SENT);
    const filterRows = await tx.select().from(schema.filters)
      .where(and(eq(schema.filters.mailboxId, ctx.mailboxId), eq(schema.filters.direction, "outgoing"), eq(schema.filters.enabled, true)));
    const plan = evaluateFilters(filterRows.map((f): RuleFilter => ({
      id: f.id, enabled: f.enabled, position: f.position, match: f.match, pattern: f.pattern, stopProcessing: f.stopProcessing,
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
    // Recipients a filter adds count too: the policy (content rules for outside recipients, recipient limit) is
    // checked again with them.
    if (extraCc.length || extraBcc.length) await checkOutbound(ctx.mailboxId, [...all, ...extraCc, ...extraBcc].map((a) => a.address), atts, content);
    // Organization signature set to "auto" or "locked" (Admin → Signatures): always added here, after the person's own text.
    const signer = opts.actorUserId ?? (await smimeUserIds(ctx.mailboxId, null))[0];
    // "Also in replies" is about answering someone; a forward is a new message to new people and gets the signature.
    const isReply = input.replyMode === "reply" || input.replyMode === "reply_all";
    const orgSig = signer ? await renderFor(signer, ctx.orgId, ctx.mailboxId, input.from, isReply, tx) : null;
    const appended = [
      // A personal signature's {{fields}} are filled in for the sender and the From address, as the composer does.
      ...await filterAppendix(tx, ctx.mailboxId, plan.appendTemplateIds, plan.appendSignatureIds,
        plan.appendSignatureIds.length && signer ? await profileFor(signer, ctx.orgId, input.from) : { email: input.from }),
      ...(orgSig && orgSig.mode !== "default" && orgSig.html.trim() ? [signatureBlock(orgSig.html)] : []),
      ...await disclaimerFor(tx, ctx.orgId, input.from, [...all, ...extraCc, ...extraBcc].map((a) => a.address)),
    ];
    if (appended.length) {
      const cur = (await tx.query.messages.findFirst({ where: eq(m.id, id), columns: { htmlBody: true, textBody: true } }))!;
      const html = appended.map((a) => `${SEND_INSERT_MARK}${a}</div>`).join("");
      if (input.plainText || cur.htmlBody === null) {
        // Plain text has no marker to cut at, so the exact text added is kept for undo (withoutSendInserts).
        const tail = `\n\n${appended.map((a) => htmlToText(a)).join("\n\n")}`;
        await tx.update(m).set({ textBody: `${cur.textBody ?? ""}${tail}`, sendAppendedText: tail }).where(eq(m.id, id));
      } else {
        await tx.update(m).set({ htmlBody: `${cur.htmlBody}${html}`, textBody: `${cur.textBody ?? ""}\n\n${htmlToText(html)}` }).where(eq(m.id, id));
      }
    }
    // Signature images (organization templates) travel inside the message as inline parts.
    const sent = await tx.query.messages.findFirst({ where: eq(m.id, id), columns: { htmlBody: true } });
    await attachSignatureAssets(tx, ctx.orgId, ctx.mailboxId, id, sent?.htmlBody ?? null);
    const outbox = await folderByKind(tx, ctx.mailboxId, "outbox");
    await tx.update(m).set({
      folderId: outbox.id, direction: "outbound", scheduledSendAt: runAt, sendRepeat: opts.repeat ?? null, sentByUserId: opts.actorUserId ?? null,
      ccList: [...cc, ...extraCc], bccList: [...bcc, ...extraBcc],
      priority: plan.priority ?? input.priority, readReceiptRequested: input.requestReadReceipt || Boolean(plan.askReceipt),
      flag: plan.flag ?? "none",
    }).where(eq(m.id, id));
    const sendJob = () => enqueue("mail.send", {
      mailboxId: ctx.mailboxId, messageId: id, sentFolderId: plan.moveToFolderId ?? null, tagIds: plan.tagIds, archive: Boolean(plan.archive),
      replyMode: input.replyMode ?? null, parentId: input.inReplyToMessageId ?? input.forwardOfMessageId ?? null,
    }, { tx, runAt, dedupeKey: id, maxAttempts: 3 });
    let queued = await sendJob();
    // The previous send's job put the message back in Drafts but its worker died before marking it failed: it is
    // finished, only not recorded yet (the stale-job sweep would take 10 minutes). Recorded now, and queued again.
    if (!queued && await settleReturnedSend(tx, ctx.mailboxId, id)) queued = await sendJob();
    // The previous send of this message is still finishing (it failed and is settling): nothing could be queued, and
    // the message would sit in the Outbox with no job. Everything here is rolled back; it stays in Drafts.
    if (!queued) throw new AppError("conflict", SEND_STILL_SETTLING);
    for (const f of plan.matched) await tx.update(schema.filters).set({ matchCount: sql`${schema.filters.matchCount} + 1` }).where(eq(schema.filters.id, f.filterId));
    await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: [id] }, tx);
  }).catch(async (e: unknown) => {
    // The copy of a request that lost the key to the first: the draft it just made (none was given) is a duplicate.
    if (keyTaken && !input.draftId) await discardDraft(ctx, id).catch(() => undefined);
    throw e;
  });
  // undoSeconds: how long until it goes, by the server's clock, so the sender's countdown doesn't depend on their own clock.
  return { messageId: id, sendAt: runAt.toISOString(), undoSeconds: Math.max(0, Math.round((runAt.getTime() - Date.now()) / 1000)) };
}

/**
 * A send job of this message still marked running although its run is over: on its last attempt, and the message was
 * put back in Drafts during that run (returnToDrafts' "Couldn't send" notification for it is newer than the run's
 * start). Marked failed; true when there was one. A run that isn't on its last attempt, or with no such notice, may
 * still be working and is left alone (SEND_STILL_SETTLING).
 */
async function settleReturnedSend(tx: Tx, mailboxId: string, messageId: string): Promise<boolean> {
  const r = await tx.execute(sql`update jobs j set status = 'failed', finished_at = now(), last_error = 'The message was put back in Drafts'
    where j.queue = 'mail.send' and j.dedupe_key = ${messageId} and j.status = 'running' and j.attempts >= j.max_attempts
      and exists (select 1 from notifications n where n.kind = 'mail.send_failed' and n.link = ${`message:${mailboxId}:${messageId}`}
        and n.created_at >= coalesce(j.locked_at, j.created_at))
    returning j.id`);
  return r.rows.length > 0;
}

/** Sending refused because the previous send of the same message hasn't finished settling (its job is still running). */
export const SEND_STILL_SETTLING = "This message is still being processed. Try sending it again in a moment.";

export type SendStateResult = {
  /**
   * waiting: in the Outbox; held: it left the Outbox but some recipients' deliveries haven't gone yet; sent: every
   * delivery is done (accepted, or refused and the sender told by a bounce); draft: back in Drafts; gone: deleted.
   */
  state: "waiting" | "held" | "sent" | "draft" | "gone";
  overdue: boolean;
  /** held: outgoing mail is paused by the server's settings. */
  paused?: boolean;
  /** held: a receiving server put it off; it is retried. */
  deferred?: boolean;
  /** The server's clock, so the sender's device can tell "late" without trusting its own clock. */
  serverTime: string;
};

/**
 * Where a message just sent stands, for the sender's "Sending… / Message sent" notice: still waiting in the Outbox
 * (and whether it is overdue), out of the Outbox but held (paused or put off), gone out, back in Drafts, or gone.
 */
export async function sendState(ctx: MailboxContext, messageId: string): Promise<SendStateResult> {
  const db = getDb();
  const serverTime = new Date().toISOString();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, ctx.mailboxId)), columns: { folderId: true, scheduledSendAt: true, sentAt: true } });
  if (!msg) return { state: "gone", overdue: false, serverTime };
  const folder = await db.query.folders.findFirst({ where: eq(schema.folders.id, msg.folderId), columns: { kind: true } });
  if (folder?.kind === "outbox") {
    return { state: "waiting", overdue: Boolean(msg.scheduledSendAt && msg.scheduledSendAt.getTime() < Date.now() - OVERDUE_MS), serverTime };
  }
  if (folder?.kind === "drafts") return { state: "draft", overdue: false, serverTime };
  if (!msg.sentAt) return { state: "gone", overdue: false, serverTime };
  // Local recipients' copies (deliveries.local) are put in their mailboxes right after sending, or by the safety-net
  // job a minute later: only one that failed (deferred) holds the message; one not marked yet doesn't. Rows made before
  // migration 0114 don't say (null): for those only, their local delivery job is looked for.
  const open = await db.select({
    state: schema.deliveries.state, lastError: schema.deliveries.lastError,
    local: sql<boolean>`coalesce("deliveries"."local", exists (select 1 from jobs j where j.queue = 'mail.deliver_local' and j.payload->'deliveryIds' @> jsonb_build_array("deliveries"."id"::text)))`,
  }).from(schema.deliveries)
    .where(and(eq(schema.deliveries.messageId, messageId), inArray(schema.deliveries.state, ["queued", "deferred", "sending"])))
    .then((rows) => rows.filter((d) => !d.local || d.state === "deferred"));
  if (!open.length) return { state: "sent", overdue: false, serverTime };
  const { OUTGOING_PAUSED } = await import("./delivery");
  const paused = open.some((d) => d.lastError === OUTGOING_PAUSED);
  return { state: "held", overdue: false, paused, deferred: !paused && open.some((d) => d.state === "deferred"), serverTime };
}

/**
 * Whether mail can leave right now, for every signed-in person: a worker is running (it sends the Outbox), and
 * outgoing delivery isn't held by the settings (as the running worker reports them; this process's own settings when
 * it doesn't). No details: those are for Admin console → Status. With orgId, the organization's administrators are
 * told (once a day) when no worker is running.
 */
export async function sendingStatus(orgId?: string | null): Promise<{ workerRunning: boolean; outgoingPaused: boolean; serverTime: string }> {
  const { serviceRunning, workerOutgoingPaused } = await import("../platform/heartbeat");
  const { relayConfigProblem } = await import("./delivery");
  const workerRunning = await serviceRunning("worker");
  const reported = workerRunning ? await workerOutgoingPaused() : null;
  if (!workerRunning && orgId) {
    const { alertAdminsOnce } = await import("./sending-alerts");
    await alertAdminsOnce(orgId, "worker").catch((e: unknown) => console.error("[sending-status] could not tell administrators", e));
  }
  return { workerRunning, outgoingPaused: reported ?? Boolean(relayConfigProblem()), serverTime: new Date().toISOString() };
}

/** A message still in the Outbox this long after its send time is late: something is keeping it from going out. */
export const OVERDUE_MS = 2 * 60_000;

/**
 * Outgoing filter "add template / add signature": the HTML to append, sanitized. Templates must
 * be in this mailbox's Templates (or a category); signatures must belong to someone who has
 * access to this mailbox. Anything else (deleted since the filter was made) is skipped.
 */
async function filterAppendix(tx: Tx, mailboxId: string, templateIds: string[], signatureIds: string[], profile: Profile): Promise<string[]> {
  const out: string[] = [];
  if (templateIds.length) {
    const folders = await tx.select({ id: schema.folders.id, parentId: schema.folders.parentId, kind: schema.folders.kind }).from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId));
    const tpl = templateFolderIds(folders);
    const rows = await tx.select({ id: m.id, folderId: m.folderId, htmlBody: m.htmlBody, textBody: m.textBody }).from(m).where(and(eq(m.mailboxId, mailboxId), inArray(m.id, templateIds)));
    for (const tid of templateIds) {
      const r = rows.find((x) => x.id === tid && tpl.has(x.folderId));
      if (r) out.push(r.htmlBody ?? (r.textBody ?? "").split("\n").map((l) => `<div>${l.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!) || "<br>"}</div>`).join(""));
    }
  }
  if (signatureIds.length) {
    const sigs = await tx.select({ id: schema.signatures.id, html: schema.signatures.html }).from(schema.signatures)
      .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.userId, schema.signatures.userId), eq(schema.mailboxAccess.mailboxId, mailboxId)))
      .where(inArray(schema.signatures.id, signatureIds));
    for (const sid of signatureIds) { const s = sigs.find((x) => x.id === sid); if (s) out.push(`-- <br>${fillTemplate(s.html, profile)}`); }
  }
  return out.map((h) => sanitizeEmailHtml(h, { allowRemoteImages: true, resolveCid: (cid) => `cid:${cid}` }).html).filter((h) => h.trim());
}

/** The From domain's disclaimer, when it applies to these recipients (Admin → Domains). Always last. */
async function disclaimerFor(tx: Tx, orgId: string, from: string, recipients: string[]): Promise<string[]> {
  const text = await domainDisclaimer(tx, orgId, from, recipients);
  return text ? [disclaimerHtml(text)] : [];
}

/**
 * The disclaimer text of the From address's domain, or null when there is none or it doesn't apply:
 * "only for mail leaving the organization" and every recipient is on an organization domain.
 * Used for web sending and for mail apps (SMTP submission).
 */
export async function domainDisclaimer(db: Pick<Tx, "query">, orgId: string, from: string, recipients: string[]): Promise<string | null> {
  const d = await db.query.domains.findFirst({ where: and(eq(schema.domains.name, domainOf(from)), eq(schema.domains.orgId, orgId)) });
  const disc = d?.disclaimer;
  if (!disc?.text.trim()) return null;
  if (disc.externalOnly) {
    const internal = await orgDomainNames(orgId);
    if (recipients.every((r) => internal.has(domainOf(r)))) return null;
  }
  return disc.text.trim();
}

/** The disclaimer as the HTML block appended to the message body. */
export function disclaimerHtml(text: string): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<div style="color:#666;font-size:11px;border-top:1px solid #ddd;margin-top:16px;padding-top:8px">${text.split(/\r?\n/).map(esc).join("<br>")}</div>`;
}

/**
 * Start of what sendMessage appends (filter templates and signatures, the organization signature, the domain
 * disclaimer). The person's own HTML went through the sanitizer, which drops data- attributes, so the first
 * marker is where their text ends and everything from it on was added at send time.
 */
const SEND_INSERT_MARK = '<div data-filter-insert="1">';

/**
 * A message going back to Drafts (undo, stopped schedule, failed send) without what sendMessage appended,
 * so sending it again doesn't add the signature and disclaimer a second time. Null when nothing was appended.
 */
export function withoutSendInserts(htmlBody: string | null, textBody: string | null, appendedText?: string | null): { htmlBody?: string; textBody: string; sendAppendedText: null } | null {
  // Plain text: sendMessage kept exactly what it added.
  if (htmlBody === null || htmlBody === undefined) {
    if (!appendedText || !textBody?.endsWith(appendedText)) return null;
    return { textBody: textBody.slice(0, -appendedText.length), sendAppendedText: null };
  }
  const at = htmlBody?.indexOf(SEND_INSERT_MARK) ?? -1;
  if (!htmlBody || at < 0) return null;
  const inserted = htmlBody.slice(at), own = htmlBody.slice(0, at);
  const tail = `\n\n${htmlToText(inserted)}`;
  return { htmlBody: own, textBody: textBody?.endsWith(tail) ? textBody.slice(0, -tail.length) : htmlToText(own), sendAppendedText: null };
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
    if (!cancelled.length) {
      // No waiting job: either a worker is sending it right now, or its send job failed for good (or is gone),
      // and then the message would otherwise be stuck in the Outbox.
      const running = await tx.query.jobs.findFirst({ where: and(eq(schema.jobs.queue, "mail.send"), eq(schema.jobs.dedupeKey, messageId), eq(schema.jobs.status, "running")), columns: { id: true } });
      if (running) throw new AppError("conflict", "This message is already being sent");
    }
    const drafts = await folderByKind(tx, ctx.mailboxId, "drafts");
    await tx.update(m).set({ folderId: drafts.id, direction: "local", scheduledSendAt: null, sendRepeat: null, ...withoutSendInserts(msg.htmlBody, msg.textBody, msg.sendAppendedText) }).where(eq(m.id, messageId));
    await tx.delete(schema.replyReminders).where(eq(schema.replyReminders.messageId, messageId));
  });
  await publish({ type: "mail.changed", mailboxId: ctx.mailboxId, messageIds: [messageId] });
}

/** Builds RFC 5322 bytes for an outbox message. */
/**
 * Shared mailbox set to "on behalf of": the Sender: header names the person who sent it
 * (their own mailbox address), so recipients see "Ann on behalf of Support". The envelope
 * sender stays the shared address, so SPF and DKIM still align with the From domain.
 */
export async function onBehalfSender(mailboxId: string, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null;
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  if (!mb) return null;
  // A delegate's own way of sending (Settings → Delegation: "on behalf of" or "as"), else the shared mailbox's setting.
  const access = await getDb().query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.userId, userId)), columns: { permission: true, sendMode: true } });
  if (!access || access.permission === "owner") return null;
  const mode = access.sendMode ?? (mb.kind === "shared" ? mb.sendMode : "as");
  if (mode !== "on_behalf") return null;
  const own = await getDb().select({ address: schema.mailboxes.address, name: schema.users.displayName }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId)).innerJoin(schema.users, eq(schema.users.id, schema.mailboxAccess.userId))
    .where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner"), eq(schema.mailboxes.kind, "user"))).limit(1);
  return own[0] ? formatAddress({ name: own[0].name, address: own[0].address }) : null;
}

/** Whose S/MIME certificates may sign for this mailbox: the person sending, then its owners. */
async function smimeUserIds(mailboxId: string, actorUserId: string | null | undefined): Promise<string[]> {
  const owners = await getDb().select({ userId: schema.mailboxAccess.userId }).from(schema.mailboxAccess)
    .where(and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")));
  return [...new Set([...(actorUserId ? [actorUserId] : []), ...owners.map((o) => o.userId)])];
}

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
  const onBehalf = viaUs ? null : await onBehalfSender(msg.mailboxId, msg.sentByUserId);
  const html = msg.htmlBody;
  const text = msg.textBody ?? (html ? htmlToText(html) : "");
  const composer = new MailComposer({
    from: formatAddress({ name: msg.fromName ?? undefined, address: from }),
    to: msg.toList.map(formatAddress),
    cc: msg.ccList.map(formatAddress),
    replyTo: msg.replyTo.length ? msg.replyTo.map(formatAddress) : undefined,
    sender: viaUs ?? onBehalf ?? undefined,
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
      // nodemailer marks message/rfc822 parts inline; a forwarded message is an attachment.
      ...(a.contentType.toLowerCase() === "message/rfc822" ? { contentDisposition: "attachment" as const } : {}),
    }))),
  });
  let raw = await new Promise<Buffer>((resolve, reject) => composer.compile().build((err, buf) => (err ? reject(err) : resolve(buf))));
  const envelopeTo = [...msg.toList, ...msg.ccList, ...msg.bccList].map((a) => a.address);
  // OpenPGP: an Autocrypt header whenever the sender has a key, then PGP/MIME when asked for.
  const pgpMod = await import("./pgp");
  const signers = await smimeUserIds(msg.mailboxId, msg.sentByUserId);
  const autocrypt = await pgpMod.autocryptHeader(signers, from).catch(() => null);
  if (autocrypt) raw = Buffer.concat([Buffer.from(`${autocrypt}\r\n`, "latin1"), raw]);
  const pgpReq = msg.pgp?.request;
  if (pgpReq && (pgpReq.sign || pgpReq.encrypt)) {
    const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, msg.mailboxId), columns: { orgId: true } });
    try {
      // Bcc recipients are encrypted to anonymously, so the message doesn't reveal their keys to the others.
      const protectedRaw = await pgpMod.protectOutgoingPgp(raw, pgpReq, { userIds: signers, orgId: mb!.orgId, from, recipients: envelopeTo, bcc: msg.bccList.map((a) => a.address) });
      return { raw: protectedRaw, messageIdHeader, envelope: { from: viaUs ?? from, to: [...new Set(envelopeTo)] } };
    } catch (e) {
      throw new SendCryptoError(e instanceof Error ? e.message : String(e));
    }
  }
  const req = msg.smime?.request;
  if (req && (req.sign || req.encrypt)) {
    const { protectOutgoing } = await import("./smime");
    const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, msg.mailboxId), columns: { orgId: true } });
    try {
      const protectedRaw = await protectOutgoing(raw, req, { userIds: await smimeUserIds(msg.mailboxId, msg.sentByUserId), orgId: mb!.orgId, from, recipients: envelopeTo });
      return { raw: protectedRaw, messageIdHeader, envelope: { from: viaUs ?? from, to: [...new Set(envelopeTo)] } };
    } catch (e) {
      // Can't be fixed by retrying (certificate gone or expired): back to Drafts with the reason.
      throw new SendCryptoError(e instanceof Error ? e.message : String(e));
    }
  }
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
  const forwarded = mode === "forward" ? await copyAttachmentsForForward(ctx.mailboxId, msg.id) : [];
  return {
    from: deliveredTo,
    to: dedupe(to).map(formatAddress).join(", "),
    cc: dedupe(cc).map(formatAddress).join(", "),
    subject, html: quoted,
    inReplyToMessageId: mode === "forward" ? undefined : msg.id,
    forwardOfMessageId: mode === "forward" ? msg.id : undefined,
    forwardAttachmentIds: forwarded.map((a) => a.id),
    forwardAttachments: forwarded,
  };
}

/**
 * Content of a template, to start a new message from it or insert it into one being
 * written. Its attachments (inline images included, same content ids) are copied as
 * new unlinked attachments: the template keeps its own, and the new draft links the copies.
 */
export async function useTemplate(ctx: MailboxContext, templateId: string) {
  const db = getDb();
  const t = await db.query.messages.findFirst({ where: and(eq(m.id, templateId), eq(m.mailboxId, ctx.mailboxId)) });
  const folders = await db.select({ id: schema.folders.id, parentId: schema.folders.parentId, kind: schema.folders.kind }).from(schema.folders).where(eq(schema.folders.mailboxId, ctx.mailboxId));
  // Templates or one of its subfolders (template categories).
  if (!t || !templateFolderIds(folders).has(t.folderId)) throw notFound("Template");
  const atts = await db.select().from(schema.attachments)
    .where(and(eq(schema.attachments.messageId, t.id), ne(schema.attachments.scanStatus, "infected")));
  const copies = atts.length
    ? await db.insert(schema.attachments).values(atts.map(({ id: _i, createdAt: _c, messageId: _m, ...a }) => ({ ...a, messageId: null, mailboxId: ctx.mailboxId })))
      .returning({ id: schema.attachments.id, filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes, contentId: schema.attachments.contentId, isInline: schema.attachments.isInline })
    : [];
  return {
    subject: t.subject, html: t.htmlBody ?? null, text: t.textBody ?? null, plainText: !t.htmlBody && Boolean(t.textBody),
    from: t.fromAddress, to: t.toList, cc: t.ccList, bcc: t.bccList, attachments: copies,
  };
}

async function copyAttachmentsForForward(mailboxId: string, messageId: string) {
  const db = getDb();
  // Infected attachments are left behind.
  const atts = await db.select().from(schema.attachments)
    .where(and(eq(schema.attachments.messageId, messageId), eq(schema.attachments.isInline, false), ne(schema.attachments.scanStatus, "infected")));
  if (!atts.length) return [];
  return db.insert(schema.attachments).values(atts.map(({ id: _i, createdAt: _c, messageId: _m, ...a }) => ({ ...a, messageId: null, mailboxId })))
    .returning({ id: schema.attachments.id, filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes, contentType: schema.attachments.contentType });
}

export const MAX_FORWARD_AS_ATTACHMENT = 20;
const MAX_FORWARD_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/**
 * Removes Bcc header lines (and their folded continuations) from RFC 5322 bytes.
 * Mail sent through SMTP submission is stored as the client wrote it, which can include Bcc;
 * forwarding that as an attachment must not reveal who was blind-copied. Bytes are otherwise untouched.
 */
export function stripBccHeader(raw: Buffer): Buffer {
  const s = raw.toString("latin1"); // byte-preserving
  const blank = /\r?\n\r?\n/.exec(s);
  // The header block ends after the last header line's own line break; the blank line stays with the body.
  const end = blank ? blank.index + (s[blank.index] === "\r" ? 2 : 1) : s.length;
  const head = s.slice(0, end);
  if (!/^bcc[ \t]*:/im.test(head)) return raw;
  let skipping = false;
  const kept: string[] = [];
  for (const line of head.split(/(?<=\n)/)) {
    if (/^bcc[ \t]*:/i.test(line)) { skipping = true; continue; }
    if (skipping && /^[ \t]/.test(line)) continue;
    skipping = false;
    kept.push(line);
  }
  return Buffer.concat([Buffer.from(kept.join(""), "latin1"), raw.subarray(end)]);
}

/** "Quarterly report: Q3/Q4" → "Quarterly report- Q3-Q4.eml" (safe for Content-Disposition and every file system). */
function emlFilename(subject: string) {
  const base = subject.replace(/[\x00-\x1f\x7f"\\/:*?<>|]+/g, "-").replace(/\s+/g, " ").trim().slice(0, 100).replace(/[ .]+$/, "");
  return `${base || "message"}.eml`;
}

/**
 * Prefill for "Forward as attachment": each message becomes a message/rfc822 attachment carrying its
 * original source (headers, body and attachments), with Bcc removed. Messages written in the web app that
 * have no stored source (drafts, templates) are built the way they would be sent.
 */
export async function prepareForwardAsAttachment(ctx: MailboxContext, messageIds: string[]) {
  const ids = [...new Set(messageIds)];
  if (!ids.length) throw new AppError("invalid_input", "Choose at least one message");
  if (ids.length > MAX_FORWARD_AS_ATTACHMENT) throw new AppError("invalid_input", `You can forward up to ${MAX_FORWARD_AS_ATTACHMENT} messages as attachments at once`);
  const db = getDb();
  const rows = await db.select({ id: m.id, subject: m.subject, rawBlobKey: m.rawBlobKey, sizeBytes: m.sizeBytes, receivedAt: m.receivedAt })
    .from(m).where(and(eq(m.mailboxId, ctx.mailboxId), inArray(m.id, ids)));
  if (rows.length !== ids.length) throw notFound("Message");
  // A message's source includes its attachments, so one with an infected attachment can't be forwarded whole.
  const [bad] = await db.select({ filename: schema.attachments.filename, scanStatus: schema.attachments.scanStatus }).from(schema.attachments)
    .where(and(inArray(schema.attachments.messageId, ids), eq(schema.attachments.scanStatus, "infected"))).limit(1);
  if (bad) assertDownloadable(bad);
  // Keep the order the person chose.
  const ordered = ids.map((id) => rows.find((r) => r.id === id)!);
  if (ordered.reduce((n, r) => n + r.sizeBytes, 0) > MAX_FORWARD_ATTACHMENT_BYTES) {
    throw new AppError("quota_exceeded", `Messages forwarded as attachments can total at most ${MAX_FORWARD_ATTACHMENT_BYTES / 1024 / 1024} MB`);
  }
  const attachments: { id: string; filename: string; sizeBytes: number; contentType: string }[] = [];
  for (const r of ordered) {
    const source = r.rawBlobKey ? await blobStore().get(r.rawBlobKey) : (await buildMime(r.id)).raw;
    const raw = stripBccHeader(source);
    const key = raw === source && r.rawBlobKey ? r.rawBlobKey : (await blobStore().put(raw)).key;
    const [row] = await db.insert(schema.attachments).values({
      mailboxId: ctx.mailboxId, filename: emlFilename(r.subject), contentType: "message/rfc822", sizeBytes: raw.length, blobKey: key, isInline: false,
    }).returning({ id: schema.attachments.id, filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes, contentType: schema.attachments.contentType });
    attachments.push(row!);
  }
  const first = ordered[0]!;
  const base = first.subject.replace(/^\s*((re|fwd?)\s*:\s*)+/i, "");
  return {
    from: ctx.address,
    to: "", cc: "",
    subject: ordered.length === 1 ? `Fwd: ${base}` : `Fwd: ${ordered.length} messages`,
    html: "",
    // Marks the original as forwarded once sent; only meaningful for a single message.
    forwardOfMessageId: ordered.length === 1 ? first.id : undefined,
    forwardAttachments: attachments,
  };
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

