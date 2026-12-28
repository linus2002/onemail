/**
 * SMTP submission (port 587 with STARTTLS, 465 with TLS) for mail apps.
 *
 * The app signs in like IMAP (app password when two-factor is on). The
 * envelope sender and the From header must both be addresses the person may
 * send as from one mailbox: their own (address, aliases, verified Send mail
 * as) or a shared mailbox where they can send. The message then goes through
 * the same steps as mail written on the web: mail policy limits, a Sent copy
 * (an app's later IMAP APPEND of the same message is recognised as a
 * duplicate), local delivery, queued remote delivery with retries and
 * bounces, reports counters and recipient suggestions. The From domain's
 * disclaimer is added to the text and HTML body (not to signed or encrypted mail).
 */
import { applyOutboundRules, applyTagsAndHeaders, queueRuleCopies } from "../mail/org-mail-rules";
import { simpleParser } from "mailparser";
import { SMTPServer, type SMTPServerOptions } from "smtp-server";
import addressparser from "nodemailer/lib/addressparser";
import { eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { enqueue } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { folderByKind } from "../org/provisioning";
import { listAccessibleMailboxes } from "../auth/authz";
import { allowedFromAddresses, bumpRecipientStats, domainDisclaimer, onBehalfSender } from "../mail/compose-service";
import { addDisclaimerToMime, addFooterToMime } from "../mail/disclaimer-mime";
import { forMailApps, renderFor, signatureBlock } from "../mail/org-signatures";
import { resolveRecipient } from "../mail/ingest";
import { checkOutbound } from "../mail/policy";
import { assertWarmup } from "../mail/reputation";
import { attachmentText } from "../mail/attachment-text";
import { deliverLocal, LOCAL_DELIVERY_QUEUE } from "../mail/delivery";
import { journal } from "../mail/journal";
import { sendAsFor } from "../mail/send-as";
import { normalizeSubject } from "../mail/threading";
import { makeSnippet, htmlToText, sanitizeEmailHtml } from "../mail/sanitize";
import { recordStat } from "../reports/stats";
import { scanUpload } from "../security/virus-scan";
import { authenticateClient, ClientAuthError, type ClientUser } from "./auth";

const MAX_RCPT = 100;

/** The mailbox this person may send `address` from, or null. */
export async function mailboxForSender(userId: string, address: string) {
  const a = address.toLowerCase();
  for (const mb of await listAccessibleMailboxes(userId)) {
    if (mb.permission !== "owner" && mb.permission !== "delegate") continue;
    if ((await allowedFromAddresses(getDb(), mb.id, mb.address)).includes(a)) return mb;
  }
  return null;
}

function splitHead(raw: Buffer) {
  const s = raw.toString("latin1");
  const i = s.search(/\r?\n\r?\n/);
  return i < 0 ? { head: s, rest: "" } : { head: s.slice(0, i), rest: s.slice(i) };
}
/** Remove Bcc headers (recipients must not see them); add Date / Message-ID / Sender when missing. */
export function prepareRaw(raw: Buffer, opts: { messageIdDomain: string; sender?: string | null; replaceSender?: boolean }): { raw: Buffer; messageId: string } {
  let { head, rest } = splitHead(raw);
  head = head.replace(/^bcc:.*(?:\r?\n[ \t].*)*\r?\n?/gim, "");
  // replaceSender: the Sender header is ours to write (on behalf of), whatever the app put there.
  if (opts.sender && opts.replaceSender) head = head.replace(/^sender:.*(?:\r?\n[ \t].*)*\r?\n?/gim, "");
  let messageId = /^message-id:\s*(<[^>\r\n]+>)/im.exec(head)?.[1];
  const add: string[] = [];
  if (!messageId) { messageId = `<${crypto.randomUUID()}@${opts.messageIdDomain}>`; add.push(`Message-ID: ${messageId}`); }
  if (!/^date:/im.test(head)) add.push(`Date: ${new Date().toUTCString()}`);
  if (opts.sender && !/^sender:/im.test(head)) add.push(`Sender: ${opts.sender}`);
  const out = (add.length ? add.join("\r\n") + "\r\n" : "") + head.replace(/\r?\n$/, "") + rest;
  return { raw: Buffer.from(out, "latin1"), messageId };
}

export async function submitRaw(user: ClientUser, mailFrom: string, rcptTo: string[], input: Buffer) {
  const mb = await mailboxForSender(user.userId, mailFrom);
  if (!mb) throw new AppError("forbidden", `You can't send as ${mailFrom}`);
  const { head } = splitHead(input);
  const fromHeader = /^from:\s*((?:.*)(?:\r?\n[ \t].*)*)/im.exec(head)?.[1]?.replace(/\r?\n[ \t]+/g, " ") ?? "";
  const fromAddrs = (addressparser(fromHeader, { flatten: true }) as { address?: string }[]).map((x) => (x.address ?? "").toLowerCase()).filter(Boolean);
  const allowed = await allowedFromAddresses(getDb(), mb.id, mb.address);
  if (!fromAddrs.length || fromAddrs.some((f) => !allowed.includes(f))) throw new AppError("forbidden", "The From address must be one you're allowed to send as from this mailbox");
  // One From header only: a second one (checked by nobody, shown by some mail programs) would go out under our DKIM signature.
  if ((head.match(/^from:/gim) ?? []).length > 1) throw new AppError("invalid_input", "A message can have only one From header");
  const sendAs = await sendAsFor(mb.id, fromAddrs[0]!);
  const viaUs = sendAs && !sendAs.smtpHost; // Send mail as without its own SMTP: name the mailbox in Sender:
  // A delegate sending "on behalf of" (shared mailbox setting, or Settings → Delegation): Sender: names them, always.
  const onBehalf = viaUs ? null : await onBehalfSender(mb.id, user.userId);
  const ownAddress = onBehalf ? (addressparser(onBehalf, { flatten: true }) as { address?: string }[])[0]?.address?.toLowerCase() : undefined;
  // A Sender header the app wrote must be an address this person may send as, too (or, on behalf, their own).
  const senderHeader = /^sender:\s*((?:.*)(?:\r?\n[ \t].*)*)/im.exec(head)?.[1]?.replace(/\r?\n[ \t]+/g, " ");
  if (senderHeader !== undefined) {
    const senders = (addressparser(senderHeader, { flatten: true }) as { address?: string }[]).map((x) => (x.address ?? "").toLowerCase()).filter(Boolean);
    const ok = (a: string) => allowed.includes(a) || a === ownAddress;
    if ((head.match(/^sender:/gim) ?? []).length > 1 || senders.length !== 1 || !ok(senders[0]!)) throw new AppError("forbidden", "The Sender address must be one you're allowed to send as from this mailbox");
  }
  let to = [...new Set(rcptTo.map((r) => r.toLowerCase()))];
  if (!to.length) throw new AppError("invalid_input", "Add at least one recipient");
  // A domain that is warming up is limited for mail apps as on the web.
  await assertWarmup(mb.orgId, fromAddrs[0]!, to);

  const prepared = prepareRaw(input, { messageIdDomain: mb.address.split("@")[1]!, sender: viaUs ? mb.address : onBehalf, replaceSender: Boolean(onBehalf) });
  const messageId = prepared.messageId;
  // The From domain's disclaimer (Admin → Domains), as on the web; signed or encrypted mail is left as is.
  const disclaimer = await domainDisclaimer(getDb(), mb.orgId, fromAddrs[0]!, to);
  // An organization signature set to "auto" or "locked" (Admin → Signatures) is added before it; its images are linked.
  const reply = /^in-reply-to:/im.test(head) || /^references:/im.test(head);
  const orgSig = await renderFor(user.userId, mb.orgId, mb.id, fromAddrs[0]!, reply);
  let raw = prepared.raw;
  if (orgSig && orgSig.mode !== "default" && orgSig.html.trim()) {
    const html = signatureBlock(forMailApps(orgSig.html));
    raw = addFooterToMime(raw, `-- \r\n${htmlToText(orgSig.html)}`, html).raw;
  }
  if (disclaimer) raw = addDisclaimerToMime(raw, disclaimer).raw;
  const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
  const content = [parsed.subject ?? "", parsed.text ?? (parsed.html ? htmlToText(parsed.html) : ""),
    ...(await Promise.all(parsed.attachments.map(async (a) => `${a.filename ?? ""}\n${(await attachmentText(a.content, a.contentType || "", a.filename ?? "")) ?? ""}`)))].join("\n");
  await checkOutbound(mb.id, to, parsed.attachments.map((a) => ({ filename: a.filename ?? "attachment", sizeBytes: a.size ?? a.content.length })), content);
  // Mail apps send straight out, so their attachments are scanned here (invalid_input → 554, scanner down → 451).
  for (const a of parsed.attachments) await scanUpload(a.content, a.filename ?? "attachment", { orgId: mb.orgId, mailboxId: mb.id, source: "mail_app" });
  // The organization's outgoing mail rules (mail/org-mail-rules.ts): refused with the rule's message, or headers
  // added, redirected, copied to a compliance address (after the commit, below).
  const ruled = await applyOutboundRules(mb.orgId, { raw, from: fromAddrs[0]!, to, subject: parsed.subject ?? "" });
  if (ruled.refused) throw new AppError("forbidden", ruled.refused);
  raw = ruled.raw;
  to = ruled.to;

  const db = getDb();
  const local: string[] = [], remote: string[] = [];
  for (const r of to) ((await resolveRecipient(r, { senderOrgId: mb.orgId })) ? local : remote).push(r);
  const { key } = await blobStore().put(raw);
  const text = parsed.text ?? (parsed.html ? htmlToText(parsed.html) : "");
  const addrs = (o: typeof parsed.to) => (o ? (Array.isArray(o) ? o : [o]).flatMap((x) => x.value).filter((v) => v.address).map((v) => ({ name: v.name || undefined, address: v.address!.toLowerCase() })) : []);
  const headerTo = addrs(parsed.to), headerCc = addrs(parsed.cc);
  const listed = new Set([...headerTo, ...headerCc].map((a) => a.address));
  const bcc = to.filter((r) => !listed.has(r)).map((address) => ({ address }));
  const envFrom = viaUs ? mb.address : fromAddrs[0]!;

  const committed = await db.transaction(async (tx) => {
    const sent = await folderByKind(tx, mb.id, "sent");
    const [conv] = await tx.insert(schema.conversations).values({ mailboxId: mb.id, subjectKey: normalizeSubject(parsed.subject ?? ""), lastMessageAt: new Date() }).returning();
    const [row] = await tx.insert(schema.messages).values({
      mailboxId: mb.id, folderId: sent.id, conversationId: conv!.id, direction: "outbound", messageIdHeader: messageId, // stored with <> like everywhere else, so an app's APPEND to Sent is recognised
      subject: (parsed.subject ?? "").slice(0, 998), fromAddress: fromAddrs[0]!, fromName: (addressparser(fromHeader, { flatten: true }) as { name?: string }[])[0]?.name || null,
      toList: headerTo, ccList: headerCc, bccList: bcc, snippet: makeSnippet(text), textBody: text.slice(0, 2_000_000),
      htmlBody: parsed.html ? sanitizeEmailHtml(parsed.html, { allowRemoteImages: true }).html : null, sizeBytes: raw.length, rawBlobKey: key,
      sentAt: new Date(), receivedAt: new Date(), isRead: true, hasAttachments: parsed.attachments.some((a) => a.contentDisposition !== "inline"),
    }).returning({ id: schema.messages.id });
    await tx.update(schema.mailboxes).set({ usedBytes: sql`${schema.mailboxes.usedBytes} + ${raw.length}` }).where(eq(schema.mailboxes.id, mb.id));
    if (remote.length) {
      const rows = await tx.insert(schema.deliveries).values(remote.map((recipient) => ({ messageId: row!.id, recipient, local: false }))).returning({ id: schema.deliveries.id });
      await enqueue("mail.deliver", { messageId: row!.id, deliveryIds: rows.map((r) => r.id) }, { tx, maxAttempts: 12 });
    }
    let job: { messageId: string; deliveryIds: string[]; mailFrom: string } | null = null;
    if (local.length) {
      // Local recipients are delivered right after the commit; the queued job retries if that fails, so the
      // app is never asked to resend (which would duplicate the Sent copy and the remote delivery).
      const rows = await tx.insert(schema.deliveries).values(local.map((recipient) => ({ messageId: row!.id, recipient, local: true }))).returning({ id: schema.deliveries.id });
      job = { messageId: row!.id, deliveryIds: rows.map((r) => r.id), mailFrom: envFrom };
      await enqueue(LOCAL_DELIVERY_QUEUE, job, { tx, maxAttempts: 10, runAt: new Date(Date.now() + 60_000) });
    }
    await bumpRecipientStats(tx, user.userId, [...headerTo, ...headerCc, ...bcc]);
    if (ruled.tags.length) await applyTagsAndHeaders(mb.id, row!.id, ruled.tags, [], tx);
    await queueRuleCopies(mb.orgId, key, ruled.bcc, tx);
    return { id: row!.id, job };
  });
  const messageRowId = committed.id;
  // Accepted from here on: nothing below may turn into an error for the app.
  await recordStat(mb.orgId, mb.id, "sent").catch(() => undefined);
  await recordStat(mb.orgId, mb.id, "external_recipients", remote.length).catch(() => undefined);
  // Journaling (mail/journal.ts), once, with every envelope recipient (Bcc included), as for mail sent on the web.
  // Local recipients get it as trusted local mail, which isn't journaled again on arrival.
  await journal(mb.orgId, { blobKey: key }, { sender: envFrom, recipients: to, subject: parsed.subject ?? "", messageId, direction: "sent" })
    .catch((e: unknown) => console.error("[journal] couldn't queue a report", e));
  if (committed.job) await deliverLocal(committed.job).catch((e: unknown) => console.error("[submission] local delivery failed (will retry)", e));
  await publish({ type: "mail.changed", mailboxId: mb.id, messageIds: [messageRowId] }).catch(() => undefined);
  return { messageId: messageRowId, mailboxId: mb.id };
}

export interface SubmissionOptions { tls?: { key: Buffer; cert: Buffer }; implicitTls?: boolean; allowPlaintext?: boolean; maxMessageBytes: number; hostname: string; /** Simultaneous connections (default SUBMISSION_MAX_CLIENTS or 200). */ maxClients?: number }

const smtpError = (e: unknown, fallback = 451) => {
  const msg = e instanceof Error ? e.message : String(e);
  const code = e instanceof ClientAuthError ? 535 : e instanceof AppError ? (e.code === "forbidden" ? 550 : e.code === "quota_exceeded" ? 552 : e.code === "invalid_input" ? 554 : fallback) : fallback;
  return Object.assign(new Error(msg), { responseCode: code });
};

export function createSubmissionServer(opts: SubmissionOptions) {
  const users = new WeakMap<object, ClientUser>();
  const config: SMTPServerOptions = {
    name: opts.hostname, banner: "Bishnoi submission", secure: Boolean(opts.implicitTls), ...(opts.tls ?? {}),
    authMethods: ["PLAIN", "LOGIN"], authOptional: false, allowInsecureAuth: Boolean(opts.allowPlaintext), disabledCommands: opts.tls ? [] : ["STARTTLS"],
    size: opts.maxMessageBytes, logger: false,
    maxClients: opts.maxClients ?? Number(process.env.SUBMISSION_MAX_CLIENTS || 200),
    onAuth(auth, session, cb) {
      authenticateClient(auth.username ?? "", auth.password ?? "", "smtp", session.remoteAddress).then(
        (u) => { users.set(session, u); cb(null, { user: u.userId }); },
        (e) => cb(smtpError(e, 535)),
      );
    },
    onMailFrom(address, session, cb) {
      const u = users.get(session);
      if (!u) return cb(Object.assign(new Error("Authentication required"), { responseCode: 530 }));
      mailboxForSender(u.userId, address.address).then((mb) => (mb ? cb() : cb(Object.assign(new Error(`5.7.1 You can't send as ${address.address}`), { responseCode: 550 }))), (e) => cb(smtpError(e)));
    },
    onRcptTo(_address, session, cb) {
      if (session.envelope.rcptTo.length >= MAX_RCPT) return cb(Object.assign(new Error("Too many recipients"), { responseCode: 452 }));
      cb();
    },
    onData(stream, session, cb) {
      // Stop keeping data once the message is too big (the rest is read and dropped), so a huge DATA can't fill memory.
      const chunks: Buffer[] = [];
      let bytes = 0, tooBig = false;
      stream.on("data", (c: Buffer) => {
        bytes += c.length;
        if (tooBig || stream.sizeExceeded || bytes > opts.maxMessageBytes) { tooBig = true; chunks.length = 0; return; }
        chunks.push(c);
      });
      stream.on("end", () => {
        if (tooBig || stream.sizeExceeded) return cb(Object.assign(new Error("5.3.4 Message too large"), { responseCode: 552 }));
        const u = users.get(session);
        if (!u || !session.envelope.mailFrom) return cb(Object.assign(new Error("Authentication required"), { responseCode: 530 }));
        submitRaw(u, session.envelope.mailFrom.address, session.envelope.rcptTo.map((r) => r.address), Buffer.concat(chunks)).then(() => cb(), (e) => cb(smtpError(e)));
      });
    },
  };
  return new SMTPServer(config);
}
