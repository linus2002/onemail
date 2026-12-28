/**
 * Job handlers executed by services/worker. Each handler is idempotent where
 * possible because the job engine guarantees at-least-once execution.
 */
import { applyOutboundRules, applyTagsAndHeaders, queueRuleCopies, RULE_COPY_QUEUE, ruleCopyJob } from "../mail/org-mail-rules";
import { journal, journalJob, JOURNAL_QUEUE, JOURNAL_RETRY_QUEUE } from "../mail/journal";
import { sendNotices } from "../mail/confidential";
import { TRAIN_QUEUE, trainJob } from "../mail/spam-learning";
import { pruneVanished } from "../access/imap-store";
import { pruneJmapDestroyed } from "../access/jmap";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import type { JobHandler } from "../platform/jobs";
import { enqueue, onFinalFailure, PermanentJobError } from "../platform/jobs";
import { releaseBlobs, sweepBlobs } from "../platform/blob-gc";
import { blobStore } from "../platform/storage";
import { publish } from "../platform/realtime";
import { folderByKind } from "../org/provisioning";
import { domainOf } from "../mail/address";
import { normalizeSubject } from "../mail/threading";
import { buildMime, bumpRecipientStats, SendCryptoError, withoutSendInserts } from "../mail/compose-service";
import { composeMime, sendSystemMessage } from "../mail/system-send";
import { inviteJob, itipJob, reminderJob } from "../apps/calendar-service";
import { taskReminderJob, noteReminderJob } from "../apps/task-service";
import { mailboxAddressSet } from "../mail/domain-alias";
import { sendQuarantineDigests } from "../mail/quarantine-digest";
import { sendScheduledReports } from "../admin/report-schedule";
import { failStuckImports, pstImportJob, PST_QUEUE } from "../mail/pst-import";
import { backfillDocumentText } from "../mail/attachment-text";
import { cleanupLargeFiles } from "../mail/large-files";
import { outOfOfficeNow } from "../apps/calendar-service";
import { runAutoArchive } from "../mail/auto-archive";
import { queueNextOccurrence } from "../mail/send-repeat";
import { mailToAppJob } from "../apps/mail-to-app";
import { purgeAuditLogs } from "../admin/audit-log";
import { tlsReportJob, ACCOUNT_EMAIL_QUEUE, BOUNCE_QUEUE, bounceJob, INBOUND_DSN_QUEUE, inboundDsnJob, queueBounce, deliverAccountEmail, deliverGroupRelay, deliverLocal, deliverRedirect, deliverRemote, LOCAL_DELIVERY_QUEUE } from "../mail/delivery";
import { LOOP_HEADER, loopHops, MAX_LOOP_HOPS, REDIRECT_QUEUE } from "../mail/forwarding";
import { pruneOnce } from "../mail/once";
import { purgeAuthTokens } from "../auth/recovery";
import { REPLY_REMINDER_QUEUE, replyReminderJob } from "../mail/reply-reminders";
import { resolveRecipient } from "../mail/ingest";
import { purgeOldTrash } from "../mail/mailbox-service";
import { forwardContentBlock, orgDomainNames, policyForMailbox } from "../mail/policy";
import { recordStat } from "../reports/stats";
import { runRetention } from "../mail/retention";
import { migrationJob, MIGRATION_QUEUE } from "../migration/engine";
import { exportJob, EXPORT_QUEUE } from "../admin/ediscovery";
import { ensureSyncScheduled, syncJob, SYNC_QUEUE } from "../mail/external-sync";
import { reconcileUsage } from "../mail/storage";
import { DIRECTORY_QUEUE, directoryJob, ensureDirectorySyncScheduled } from "../directory/sync";
import { purgeSamlCache } from "../sso/saml";
import { recheckDomains } from "../admin/domain-dns";
import { regionFor } from "../settings/preferences";
import { wallOf } from "../../lib/time";
import { BIMI_QUEUE, pruneBimiLogos, refreshBimiLogo } from "../mail/bimi";
import { purgeLoginEvents } from "../auth/throttle";
import { purgeOldReports } from "../admin/mail-reports";
import { pruneStsCache } from "../mail/mta-sts";
import { pruneDavChanges } from "../dav/server";
import { PUSH_QUEUE, pushJob } from "../platform/web-push";
import { BACKUP_QUEUE, backupJob, RESTORE_QUEUE, restoreJob } from "../admin/backups";
import { MERGE_QUEUE, mergeJob } from "../mail/mail-merge";
import { runReputationChecks } from "../mail/reputation";
import { messageSummary, pruneDeliveries, queueWebhooks, WEBHOOK_QUEUE, webhookJob } from "../platform/webhooks";
import { purgeExpiredTokens } from "../api/tokens";
import { pruneHeartbeats } from "../platform/heartbeat";
import { sweepChatFiles } from "../chat/service";
import { backfillStep as smartViewBackfillStep, recheckStep as smartViewRecheckStep } from "../mail/smart-views";
import { senderProblem } from "../mail/sender-active";

const m = schema.messages;
const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * Outbox → Sent: build MIME, move to Sent, queue remote delivery and local delivery (both retried
 * on their own, so a failing local delivery is retried even though the message has left the Outbox).
 * When sending fails for good (e.g. the message can't be built) the message goes back to Drafts and
 * the sender is notified, instead of staying in the Outbox.
 */
const send: JobHandler = async (p, ctx) => {
  const mailboxId = str(p.mailboxId), messageId = str(p.messageId);
  try {
    await sendFromOutbox(p, mailboxId, messageId);
  } catch (err) {
    if (err instanceof PermanentJobError || ctx.final) {
      await returnToDrafts(mailboxId, messageId, sendFailureReason(err))
        .catch((e: unknown) => console.error("[mail.send] could not return the message to Drafts", e));
    }
    throw err;
  }
};

/** Why a message went back to Drafts when its sending stopped without an error of its own (worker stopped, time limit). */
export const SEND_STOPPED = "Sending stopped before it finished. Try sending it again.";
/** A message that couldn't be signed or encrypted (S/MIME, OpenPGP). */
export const SEND_CRYPTO_FAILED = "It couldn't be signed or encrypted. Check your certificates and keys in Settings, then send it again.";
/** Anything else: the details (often a technical English text) follow after "Details:". */
export const SEND_FAILED = "Something went wrong while sending it. Try sending it again.";

/**
 * The notification text after "It is back in Drafts.": a fixed text the interface translates (client/apps/server-messages.ts),
 * with the error's own words, when they add anything, after "Details:" (the frame still translates).
 */
export function sendFailureReason(err: unknown): string {
  const detail = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, " ").trim().slice(0, 600);
  if (detail === SEND_STOPPED) return SEND_STOPPED;
  const fixed = err instanceof SendCryptoError ? SEND_CRYPTO_FAILED : SEND_FAILED;
  return detail ? `${fixed} Details: ${detail}` : fixed;
}

// A send job that failed for good where the handler above couldn't run its own last-attempt handling. The job is no
// longer waiting or running, so only a message no new send has picked up since is moved.
onFinalFailure("mail.send", async (p) => { await returnToDrafts(str(p.mailboxId), str(p.messageId), SEND_STOPPED, { requireNoJob: true }); });

/**
 * Maintenance: messages still in an Outbox well after their send time with no send job waiting or running (it failed
 * for good, or was lost) go back to Drafts, and the sender is told, instead of staying there forever. Oldest first;
 * one that can't be moved doesn't stop the others. Returns how many were moved.
 */
export async function returnStuckOutbox(olderThanMinutes = 15): Promise<number> {
  const { rows } = await getDb().execute<{ id: string; mailbox_id: string; scheduled_send_at: string | Date }>(sql`
    select msg.id, msg.mailbox_id, msg.scheduled_send_at from messages msg join folders f on f.id = msg.folder_id
    where f.kind = 'outbox' and msg.scheduled_send_at is not null
      and msg.scheduled_send_at < now() - make_interval(mins => ${olderThanMinutes})
      and not exists (select 1 from jobs j where j.queue = 'mail.send' and j.dedupe_key = msg.id::text and j.status in ('pending', 'running'))
    order by msg.scheduled_send_at
    limit 500`);
  let moved = 0;
  for (const r of rows) {
    // Checked again under the message's lock: re-sent (a new send time, a new job) since the query above, it stays.
    const ok = await returnToDrafts(r.mailbox_id, r.id, SEND_STOPPED, { requireNoJob: true, scheduledSendAt: new Date(r.scheduled_send_at) })
      .catch((e: unknown) => { console.error("[maintenance] could not return a stuck message to Drafts", e); return false; });
    if (ok) moved++;
  }
  return moved;
}

async function sendFromOutbox(p: Record<string, unknown>, mailboxId: string, messageId: string) {
  const db = getDb();
  const outbox = await folderByKind(db, mailboxId, "outbox");
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, mailboxId)) });
  if (!msg || msg.folderId !== outbox.id) return; // cancelled (undo) or already processed
  // Scheduled by someone since suspended or deleted (or the mailbox disabled): back to Drafts, not sent.
  // … or who can no longer send from this mailbox (mail/sender-active.ts).
  const blocked = await senderProblem(mailboxId, msg.sentByUserId);
  if (blocked) { await returnToDrafts(mailboxId, messageId, blocked); return; }
  const built = await buildMime(messageId);
  const { messageIdHeader, envelope } = built;
  let raw = built.raw;
  const sender = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } });
  // The organization's outgoing mail rules (mail/org-mail-rules.ts): refused (rules changed since it was queued), or
  // headers added, redirected, tagged, copied to a compliance address.
  const ruled = sender ? await applyOutboundRules(sender.orgId, { raw, from: (msg.fromAddress ?? envelope.from).toLowerCase(), to: envelope.to, subject: msg.subject }) : null;
  if (ruled?.refused) { await returnToDrafts(mailboxId, messageId, ruled.refused); return; }
  if (ruled) { raw = ruled.raw; envelope.to = ruled.to; }
  const { key } = await blobStore().put(raw);
  const local: string[] = [];
  const remote: string[] = [];
  // Confidential: the message stays here; each recipient gets a notice with a personal link instead (below).
  if (!msg.confidential) for (const rcpt of envelope.to) ((await resolveRecipient(rcpt, { senderOrgId: sender?.orgId ?? null })) ? local : remote).push(rcpt);

  const localJob = await db.transaction(async (tx) => {
    // Locked, and still in the Outbox: it may have gone back to Drafts meanwhile (cancelled, or a time-limit hook while
    // this run was slow). Then nothing is sent; and while this holds the lock, nothing can move it away.
    const [still] = await tx.select({ id: m.id }).from(m).where(and(eq(m.id, messageId), eq(m.mailboxId, mailboxId), eq(m.folderId, outbox.id))).for("update");
    if (!still) return ABORTED;
    if (msg.confidential) await sendNotices(tx, msg, envelope.to, sender?.orgId ?? null);
    let target = (await folderByKind(tx, mailboxId, "sent")).id;
    const filterFolder = str(p.sentFolderId);
    if (filterFolder) {
      const f = await tx.query.folders.findFirst({ where: and(eq(schema.folders.id, filterFolder), eq(schema.folders.mailboxId, mailboxId)) });
      if (f) target = f.id;
    }
    // New (non-reply) messages start their own conversation so replies thread onto the Sent copy.
    let conversationId = msg.conversationId;
    const now = new Date();
    if (!conversationId) {
      const [conv] = await tx.insert(schema.conversations).values({ mailboxId, subjectKey: normalizeSubject(msg.subject), lastMessageAt: now }).returning();
      conversationId = conv!.id;
    } else {
      await tx.update(schema.conversations).set({ lastMessageAt: now }).where(eq(schema.conversations.id, conversationId));
    }
    // Recurring send: queue the next occurrence before this one leaves the Outbox.
    if (msg.sendRepeat) await queueNextOccurrence(tx, msg, p);
    await tx.update(m).set({
      folderId: target, messageIdHeader, rawBlobKey: key, sentAt: now, receivedAt: now, sizeBytes: raw.length, scheduledSendAt: null, sendRepeat: null,
      isArchived: Boolean(p.archive), conversationId,
    }).where(and(eq(m.id, messageId), eq(m.folderId, outbox.id)));
    // The draft was already counted (at its own size); the sent message replaces it.
    await tx.update(schema.mailboxes).set({ usedBytes: sql`greatest(0, ${schema.mailboxes.usedBytes} + ${raw.length - (msg.sizeBytes ?? 0)})` }).where(eq(schema.mailboxes.id, mailboxId));
    if (ruled && (ruled.tags.length || ruled.bcc.length)) {
      await applyTagsAndHeaders(mailboxId, messageId, ruled.tags, [], tx);
      await queueRuleCopies(sender!.orgId, key, ruled.bcc, tx);
    }
    const tagIds = Array.isArray(p.tagIds) ? (p.tagIds as string[]) : [];
    if (tagIds.length) {
      const valid = await tx.select({ id: schema.tags.id }).from(schema.tags).where(and(eq(schema.tags.mailboxId, mailboxId), inArray(schema.tags.id, tagIds)));
      if (valid.length) await tx.insert(schema.messageTags).values(valid.map((t) => ({ messageId, tagId: t.id }))).onConflictDoNothing();
    }
    if (remote.length) {
      const rows = await tx.insert(schema.deliveries).values(remote.map((recipient) => ({ messageId, recipient, local: false }))).returning({ id: schema.deliveries.id });
      await enqueue("mail.deliver", { messageId, deliveryIds: rows.map((r) => r.id) }, { tx, maxAttempts: 12 });
    }
    let job: { messageId: string; deliveryIds: string[]; mailFrom: string } | null = null;
    if (local.length) {
      // Queued, not "sent": marked once each recipient really has it. The job is the safety net; it's tried right below first.
      const rows = await tx.insert(schema.deliveries).values(local.map((recipient) => ({ messageId, recipient, local: true }))).returning({ id: schema.deliveries.id });
      job = { messageId, deliveryIds: rows.map((r) => r.id), mailFrom: envelope.from };
      await enqueue(LOCAL_DELIVERY_QUEUE, job, { tx, maxAttempts: 10, runAt: new Date(Date.now() + 60_000) });
    }
    const parentId = str(p.parentId);
    if (parentId) {
      await tx.update(m).set(p.replyMode === "forward" ? { isForwarded: true } : { isAnswered: true }).where(and(eq(m.id, parentId), eq(m.mailboxId, mailboxId)));
    }
    const owner = await tx.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
    if (owner) await bumpRecipientStats(tx, owner.userId, [...msg.toList, ...msg.ccList, ...msg.bccList]);
    // Journaled with the move to Sent, so a crash right after can't leave sent mail out of the archive. A journaling
    // problem (settings unreadable, the database busy) must not fail the send: it is rolled back on its own (a
    // savepoint) and retried by a job queued with the send.
    if (sender?.orgId) {
      const orgId = sender.orgId;
      const entry = { sender: envelope.from, recipients: envelope.to, subject: msg.subject, messageId: messageIdHeader, direction: "sent" as const };
      await tx.transaction((sp) => journal(orgId, { blobKey: key }, entry, sp)).catch(async (e: unknown) => {
        console.error("[mail.send] journaling failed; retrying in the background", e);
        await enqueue(JOURNAL_RETRY_QUEUE, { orgId, blobKey: key, ...entry }, { tx, maxAttempts: 16 });
      });
    }
    return job;
  });
  if (localJob === ABORTED) return;
  // From here on the message is sent: nothing below may fail the job (a retry would find it out of the Outbox anyway).
  await recordStat(sender?.orgId, mailboxId, "sent").catch(() => undefined);
  await recordStat(sender?.orgId, mailboxId, "external_recipients", remote.length).catch(() => undefined);
  await messageSummary(messageId).then((m) => m && queueWebhooks("message.sent", mailboxId, { ...m, bcc: msg.bccList }))
    .catch((e: unknown) => console.error("[mail.send] queueing webhooks failed", e));
  if (localJob) await deliverLocal(localJob).catch((e: unknown) => console.error("[mail.send] local delivery failed (will retry)", e));
  await publish({ type: "mail.changed", mailboxId, messageIds: [messageId] }).catch(() => undefined);
}

const ABORTED = Symbol("aborted");

/** The failed-send notification's title: fixed English templates the notification centre translates (server-messages.ts). */
export function sendFailedTitle(subject: string): string {
  return subject.trim() ? `Couldn't send "${subject.slice(0, 150)}"` : "Couldn't send a message with no subject";
}

/**
 * A message that can't be sent: back to Drafts (if still in the Outbox), and tell the person who sent it. Locked, and
 * moved only if it still is where the caller saw it: requireNoJob (sweep, final-failure hook) leaves it when a send
 * job is waiting or running for it again; scheduledSendAt leaves it when it was re-sent for another time. True when
 * it was moved (and only then is anyone told, so the sweep and the hook can't both notify).
 */
async function returnToDrafts(mailboxId: string, messageId: string, reason: string, opts: { requireNoJob?: boolean; scheduledSendAt?: Date } = {}): Promise<boolean> {
  const db = getDb();
  const moved = await db.transaction(async (tx) => {
    const outbox = await folderByKind(tx, mailboxId, "outbox");
    const [msg] = await tx.select().from(m).where(and(eq(m.id, messageId), eq(m.mailboxId, mailboxId), eq(m.folderId, outbox.id))).for("update");
    if (!msg) return null;
    if (opts.scheduledSendAt && msg.scheduledSendAt?.getTime() !== opts.scheduledSendAt.getTime()) return null;
    if (opts.requireNoJob) {
      const job = await tx.query.jobs.findFirst({ where: and(eq(schema.jobs.queue, "mail.send"), eq(schema.jobs.dedupeKey, messageId), inArray(schema.jobs.status, ["pending", "running"])), columns: { id: true } });
      if (job) return null;
    }
    const drafts = await folderByKind(tx, mailboxId, "drafts");
    // Without the signature / disclaimer added at send time, so sending it again doesn't add them twice.
    const done = await tx.update(m).set({ folderId: drafts.id, direction: "local", scheduledSendAt: null, sendRepeat: null, ...withoutSendInserts(msg.htmlBody, msg.textBody, msg.sendAppendedText) })
      .where(and(eq(m.id, messageId), eq(m.folderId, outbox.id))).returning({ id: m.id });
    if (!done.length) return null;
    await tx.delete(schema.replyReminders).where(eq(schema.replyReminders.messageId, messageId));
    const owner = msg.sentByUserId ? { userId: msg.sentByUserId }
      : await tx.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
    // Fixed English templates (client/apps/server-messages.ts PATTERNS): the notification centre shows them translated.
    const title = sendFailedTitle(msg.subject);
    if (owner) {
      await tx.insert(schema.notifications).values({ userId: owner.userId, kind: "mail.send_failed", title, body: `It is back in Drafts. ${reason.slice(0, 900)}`, link: `message:${mailboxId}:${messageId}` });
    }
    return owner ? { userId: owner.userId, title } : { userId: null, title };
  });
  if (!moved) return false;
  await publish({ type: "mail.changed", mailboxId, messageIds: [messageId] });
  if (moved.userId) await publish({ type: "notification", userId: moved.userId, title: moved.title });
  return true;
}

const deliver: JobHandler = async (p, ctx) => {
  await deliverRemote({ messageId: str(p.messageId), deliveryIds: (p.deliveryIds as string[]) ?? [] }, ctx);
};

const deliverLocalJob: JobHandler = async (p, ctx) => {
  await deliverLocal({ messageId: str(p.messageId), deliveryIds: Array.isArray(p.deliveryIds) ? p.deliveryIds.map(String) : [], mailFrom: str(p.mailFrom) }, ctx);
};

const unsnooze: JobHandler = async (p) => {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, str(p.messageId)), eq(m.mailboxId, str(p.mailboxId))) });
  if (!msg?.snoozedUntil || msg.snoozedUntil.getTime() > Date.now() + 1000) return; // re-snoozed or already returned
  const inbox = await folderByKind(db, msg.mailboxId, "inbox");
  await db.update(m).set({ folderId: msg.snoozeReturnFolderId ?? inbox.id, snoozedUntil: null, snoozeReturnFolderId: null, receivedAt: new Date() }).where(eq(m.id, msg.id));
  await publish({ type: "mail.new", mailboxId: msg.mailboxId, messageId: msg.id, folderId: msg.snoozeReturnFolderId ?? inbox.id, subject: msg.subject, from: msg.fromName ?? msg.fromAddress ?? "" });
};

const compose = composeMime;

/**
 * The Message-ID of an automatic message, fixed for the job that sends it: a retried job sends the same message,
 * so local recipients and the Sent copy see a duplicate instead of getting it twice.
 */
const jobMessageId = (jobId: string, from: string) => `<auto-${jobId}@${domainOf(from) || "localhost"}>`;

const forward: JobHandler = async (p, ctx) => {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, str(p.messageId)), eq(m.mailboxId, str(p.mailboxId))) });
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, str(p.mailboxId)) });
  if (!msg?.rawBlobKey || !mailbox) return;
  const to = str(p.to).toLowerCase();
  // Never to itself, and not round and round: the loop header travels on each forwarded copy, as with account forwarding.
  if ((await mailboxAddressSet(mailbox)).some((a) => a.toLowerCase() === to)) return;
  const hops = loopHops((msg.headers ?? []).map(([key, line]) => ({ key, line })));
  if (hops.length >= MAX_LOOP_HOPS || hops.includes(mailbox.address.toLowerCase())) return;
  const internal = (await orgDomainNames(mailbox.orgId)).has(domainOf(to));
  const { rules } = await policyForMailbox(mailbox.id);
  if (!rules.externalForwarding && !internal) return; // blocked by mail policy
  // Outside the organization only to an address the owner confirmed (Settings → Forwarding), so a filter
  // set up by someone else (or a leaked token) can't quietly send mail away.
  if (!internal) {
    const ok = await db.query.forwardingAddresses.findFirst({ where: and(eq(schema.forwardingAddresses.mailboxId, mailbox.id), eq(schema.forwardingAddresses.address, to), isNotNull(schema.forwardingAddresses.verifiedAt)) });
    if (!ok) { console.warn(`[forward] ${mailbox.address}: ${to} isn't a confirmed forwarding address; not forwarded`); return; }
  }
  const blocked = await forwardContentBlock(mailbox.id, msg, [to]);
  if (blocked) {
    // The owner is told (a delivery report in their mailbox), so a filter that keeps being stopped is noticed.
    console.warn(`[forward] ${mailbox.address}: not forwarded to ${to}: ${blocked}`);
    await queueBounce(undefined, mailbox.id, msg, [{ address: to, response: `Not forwarded: ${blocked}` }]);
    return;
  }
  const original = await blobStore().get(msg.rawBlobKey);
  // Forward as an attached message/rfc822 to preserve the original intact (avoids SPF/DMARC breakage of re-sending as the sender).
  const raw = await compose({
    from: mailbox.address, to: str(p.to), subject: `Fwd: ${msg.subject}`, messageId: jobMessageId(ctx.jobId, mailbox.address),
    text: `Automatically forwarded message from ${msg.fromAddress ?? "unknown sender"}.`,
    headers: { "Auto-Submitted": "auto-forwarded", [LOOP_HEADER]: [...hops, mailbox.address.toLowerCase()].join(", ") },
    attachments: [{ filename: "forwarded.eml", contentType: "message/rfc822", content: original }],
  });
  await sendSystemMessage(mailbox.id, raw, mailbox.address, [str(p.to)]);
};

/**
 * Where an automatic reply goes (RFC 3834 4: the envelope sender, recorded as Return-Path when the message
 * arrived), or null when none may be sent. A forged From (spam that wasn't caught) then doesn't get the person it
 * names a reply they never asked for (backscatter); mail with an empty envelope sender (bounces) gets none.
 */
function autoReplyTarget(msg: { fromAddress: string | null; headers: Array<[string, string]> | null; authResults?: Record<string, string> | null }, own: string): string | null {
  if (!shouldAutoReply(msg, own)) return null;
  if (msg.authResults?.dmarc === "fail" && !msg.authResults.dmarcOverride) return null; // the From is likely forged
  const rp = (msg.headers ?? []).find(([k]) => k.toLowerCase() === "return-path");
  if (!rp) return msg.fromAddress; // older messages, and mail that arrived before the envelope sender was recorded
  const envelope = /<([^<>\s]*)>/.exec(rp[1])?.[1] ?? rp[1].replace(/^[^:]*:\s*/, "").trim();
  if (!envelope || !envelope.includes("@") || envelope.toLowerCase() === own.toLowerCase()) return null;
  if (BOUNCE_LOCAL.test(envelope)) return null;
  return envelope.toLowerCase();
}

/** Addresses that only process bounces (or take no mail at all): never sent an automatic reply. */
const BOUNCE_LOCAL = /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounces?|bounce[-+._][^@]*|return[-+._][^@]*)@/i;

/**
 * Who "once per sender" counts for. Usually the address replied to; but bulk and transactional senders use a
 * new envelope address for every message (VERP: bounces+1a2b3c@…, SRS-rewritten forwards), which would make each
 * message a new "sender": then it is the From address, so the limit still holds.
 */
export function replyKey(to: string, from: string | null): string {
  const local = to.split("@")[0] ?? "";
  const variable = /[+=]/.test(local) || /[0-9a-f]{10,}/i.test(local) || /^srs[01][=+-]/i.test(local);
  return (variable && from ? from : to).toLowerCase();
}

function shouldAutoReply(msg: { fromAddress: string | null; headers: Array<[string, string]> | null }, own: string) {
  if (!msg.fromAddress || msg.fromAddress === own) return false;
  const h = new Map((msg.headers ?? []).map(([k, v]) => [k.toLowerCase(), v.toLowerCase()]));
  // RFC 3834: never auto-reply to automated mail, lists, or bounces.
  if ((h.get("auto-submitted") ?? "auto-submitted: no").replace(/^auto-submitted:\s*/, "") !== "no") return false;
  if (h.has("list-id") || h.has("list-unsubscribe")) return false;
  if (/(bulk|junk|list)/.test(h.get("precedence") ?? "")) return false;
  if (/^(mailer-daemon|postmaster|no-?reply)@/i.test(msg.fromAddress)) return false;
  return true;
}

/** Claims the next automatic reply to `sender` (atomically: parallel jobs can't both send), or null when none is due. */
async function claimReply(mailboxId: string, sender: string, due: ReturnType<typeof sql>, now: Date) {
  const db = getDb();
  const before = await db.query.vacationLog.findFirst({ where: and(eq(schema.vacationLog.mailboxId, mailboxId), eq(schema.vacationLog.sender, sender)) });
  const claimed = await db.insert(schema.vacationLog).values({ mailboxId, sender, lastSentAt: now })
    .onConflictDoUpdate({ target: [schema.vacationLog.mailboxId, schema.vacationLog.sender], set: { lastSentAt: now }, setWhere: due })
    .returning({ at: schema.vacationLog.lastSentAt });
  if (!claimed.length) return null;
  // Not sent after all: undo the claim (only if it is still ours), so the job's retry sends the reply instead of
  // finding it already "sent" and skipping it for the rest of the period.
  return async () => {
    const ours = and(eq(schema.vacationLog.mailboxId, mailboxId), eq(schema.vacationLog.sender, sender), eq(schema.vacationLog.lastSentAt, now));
    await (before
      ? db.update(schema.vacationLog).set({ lastSentAt: before.lastSentAt }).where(ours)
      : db.delete(schema.vacationLog).where(ours)
    ).catch((err: unknown) => console.error("[auto reply] couldn't undo the reply claim", err));
  };
}

const autoReply: JobHandler = async (p, ctx) => {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, str(p.messageId)), eq(m.mailboxId, str(p.mailboxId))) });
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, str(p.mailboxId)) });
  const to = msg && mailbox ? autoReplyTarget(msg, mailbox.address) : null;
  if (!msg || !mailbox || !to) return;
  // At most one filter reply a day to each sender (as the vacation reply does), so forged senders can't
  // turn this mailbox into a mail cannon.
  const now = new Date();
  const undo = await claimReply(mailbox.id, `filter:${replyKey(to, msg.fromAddress)}`, sql`${schema.vacationLog.lastSentAt} < now() - interval '1 day'`, now);
  if (!undo) return;
  try {
    const raw = await compose({
      from: mailbox.address, to, subject: str(p.subject) || `Re: ${msg.subject}`, text: str(p.body), messageId: jobMessageId(ctx.jobId, mailbox.address),
      inReplyTo: msg.messageIdHeader ?? undefined, references: msg.messageIdHeader ?? undefined, headers: { "Auto-Submitted": "auto-replied" },
    });
    await sendSystemMessage(mailbox.id, raw, mailbox.address, [to], { subject: str(p.subject) || `Re: ${msg.subject}` });
  } catch (e) { await undo(); throw e; }
};

/** Vacation responder: date window, audience (org/external/contacts), interval per sender. */
const vacation: JobHandler = async (p, ctx) => {
  const db = getDb();
  const mailboxId = str(p.mailboxId);
  const v = await db.query.vacationResponders.findFirst({ where: eq(schema.vacationResponders.mailboxId, mailboxId) });
  const now = new Date();
  if (!v) return;
  // On by the vacation settings (dates), or by an "Out of office" calendar event happening now.
  let periodStart: Date | null = v.startsAt;
  const byDates = v.enabled && !(v.startsAt && v.startsAt > now) && !(v.endsAt && v.endsAt < now);
  if (!byDates) {
    if (!v.calendarLinked) return;
    const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
    const away = owner ? await outOfOfficeNow(owner.userId, now) : null;
    if (!away) return;
    periodStart = away.startsAt; // "once per sender" counts per out-of-office event
  }
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, str(p.messageId)), eq(m.mailboxId, mailboxId)) });
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  const replyTo = msg && mailbox ? autoReplyTarget(msg, mailbox.address) : null;
  if (!msg || !mailbox || !replyTo) return;
  if (v.activeDays?.length && v.activeDays.length < 7) {
    // Day of the week on the owner's clock.
    const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
    if (!v.activeDays.includes(wallOf(now, (await regionFor(owner?.userId)).timeZone).dow)) return;
  }
  // Replied to at the envelope sender (replyTo); who it is from (inside the organization, a contact) is the From.
  const sender = replyTo;
  const author = msg.fromAddress!;
  if (v.directOnly) {
    const mine = new Set(await mailboxAddressSet(mailbox));
    if (!msg.toList.some((a) => mine.has(a.address.toLowerCase()))) return;
  }
  const senderOrgDomain = await db.query.domains.findFirst({ where: and(eq(schema.domains.name, domainOf(author)), eq(schema.domains.orgId, mailbox.orgId)) });
  const isInternal = Boolean(senderOrgDomain);
  if (isInternal && !v.replyToOrg) return;
  if (!isInternal) {
    if (!v.replyToExternal) return;
    if (v.externalScope !== "all") {
      const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
      // Addresses are compared without case: a contact saved as "Ann@Example.com" is the same person as ann@example.com.
      const known = owner ? await db.execute(sql`select 1 from contacts where owner_user_id = ${owner.userId} and deleted_at is null
        and exists (select 1 from jsonb_array_elements_text(emails) e where lower(e) = ${author.toLowerCase()}) limit 1`) : { rows: [] };
      const inContacts = known.rows.length > 0;
      if (v.externalScope === "contacts" && !inContacts) return;
      if (v.externalScope === "non_contacts" && inContacts) return;
    }
  }
  // Claimed first, atomically (as the filter auto-reply does): the row is only written when a reply is due,
  // so two workers handling mail from the same sender at once can't both reply.
  //   interval N days: due when the last reply is older than N days;
  //   once per period: due when the last reply was before this vacation period (or out-of-office event) began.
  const lastAt = schema.vacationLog.lastSentAt;
  const due = v.intervalDays > 0
    ? sql`${lastAt} < ${new Date(now.getTime() - v.intervalDays * 86400_000).toISOString()}::timestamptz`
    : periodStart ? sql`${lastAt} < ${periodStart.toISOString()}::timestamptz` : sql`false`;
  const undo = await claimReply(mailboxId, replyKey(sender, author), due, now);
  if (!undo) return;
  try {
    const body = !isInternal && v.externalBody ? v.externalBody : v.body;
    const subject = v.subject || `Out of office: ${msg.subject}`;
    const raw = await compose({
      from: mailbox.address, to: sender, subject, html: body, messageId: jobMessageId(ctx.jobId, mailbox.address),
      inReplyTo: msg.messageIdHeader ?? undefined, references: msg.messageIdHeader ?? undefined, headers: { "Auto-Submitted": "auto-replied" },
    });
    await sendSystemMessage(mailbox.id, raw, mailbox.address, [sender], { subject });
  } catch (e) { await undo(); throw e; }
};

/** "Delete after N days" filter action. */
const expire: JobHandler = async (p) => {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, str(p.messageId)), eq(m.mailboxId, str(p.mailboxId))) });
  if (!msg) return;
  const trash = await folderByKind(db, msg.mailboxId, "trash");
  if (msg.folderId === trash.id) return; // already in Trash (its own clock runs there)
  // Only where the filter left it: moved somewhere else since, it was kept on purpose.
  if (typeof p.folderId === "string" && p.folderId && msg.folderId !== p.folderId) return;
  // And only while one of the filters that set it still exists and is on. Turned off (perhaps only for a while): checked
  // again daily for a week, so turning a filter off and on again doesn't cancel its pending deletions; removed, it ends.
  const filterIds = Array.isArray(p.filterIds) ? p.filterIds.map(String) : [];
  if (filterIds.length) {
    const rows = await db.select({ enabled: schema.filters.enabled }).from(schema.filters)
      .where(and(inArray(schema.filters.id, filterIds), eq(schema.filters.mailboxId, msg.mailboxId)));
    if (!rows.length) return;
    if (!rows.some((r) => r.enabled)) {
      const checks = Number(p.offChecks ?? 0);
      if (checks < 7) await enqueue("mail.expire", { ...p, offChecks: checks + 1 }, { runAt: new Date(Date.now() + 86400_000) });
      return;
    }
  } else if (typeof p.folderId !== "string") {
    // Queued before the job recorded where the filter put the message: Inbox is where filters without a move
    // action leave mail, so a message elsewhere was moved on purpose.
    const inbox = await folderByKind(db, msg.mailboxId, "inbox");
    if (msg.folderId !== inbox.id) return;
  }
  await db.update(m).set({ folderId: trash.id, trashedAt: new Date(), trashedFromFolderId: msg.folderId }).where(eq(m.id, msg.id));
  await publish({ type: "mail.changed", mailboxId: msg.mailboxId, messageIds: [msg.id] });
};

/** Each part of maintenance runs on its own: one failing is logged and doesn't stop the others (or the hourly chain). */
async function runStep(name: string, fn: () => Promise<unknown>, signal?: AbortSignal) {
  // Past the job's time limit the run is abandoned and retried: stop here rather than run alongside the retry.
  if (signal?.aborted) throw new Error(`Maintenance stopped before "${name}": it ran past its time limit`);
  try {
    await fn();
  } catch (e) {
    console.error(`[maintenance] ${name} failed`, e);
  }
}

const maintenance: JobHandler = async (_p, ctx) => {
  const step = (name: string, fn: () => Promise<unknown>) => runStep(name, fn, ctx.signal);
  await step("trash cleanup", () => purgeOldTrash(30));
  await step("retention rules", () => runRetention());
  await step("finished jobs purge", () => getDb().execute(sql`delete from jobs where status in ('done') and finished_at < now() - interval '7 days'`));
  await step("expired sessions purge", () => getDb().execute(sql`delete from sessions where expires_at < now() - interval '7 days'`));
  await step("SAML cache purge", () => purgeSamlCache());
  await step("external account sync scheduling", () => ensureSyncScheduled());
  await step("storage counters", () => reconcileUsage()); // keep storage counters (used by quota checks) equal to the real totals
  await step("directory sync scheduling", () => ensureDirectorySyncScheduled());
  await step("domain DNS checks", () => recheckDomains());
  await step("preserved mail purge", async () => {
    const { rows } = await getDb().execute<{ raw_blob_key: string }>(sql`delete from preserved_messages where expires_at < now() returning raw_blob_key`);
    await releaseBlobs(rows.map((r) => r.raw_blob_key));
  });
  await step("contact trash purge", () => getDb().execute(sql`delete from contacts where deleted_at < now() - interval '30 days'`));
  await step("audit retention", () => purgeAuditLogs());
  await step("sign-in history purge", () => purgeLoginEvents());
  await step("auto-archive", () => runAutoArchive());
  await step("quarantine digests", () => sendQuarantineDigests());
  await step("scheduled reports", () => sendScheduledReports());
  await step("import cleanup", () => failStuckImports());
  await step("document text backfill", () => backfillDocumentText());
  await step("large file cleanup", () => cleanupLargeFiles());
  await step("BIMI logo cache prune", () => pruneBimiLogos());
  await step("IMAP vanished log prune", () => pruneVanished());
  await step("JMAP deletion log prune", () => pruneJmapDestroyed());
  await step("DMARC / TLS report purge", () => purgeOldReports());
  await step("MTA-STS policy cache prune", () => pruneStsCache());
  await step("CalDAV / CardDAV change log prune", () => pruneDavChanges());
  await step("webhook delivery history prune", () => pruneDeliveries());
  await step("mail log prune", async () => (await import("../mail/mail-log")).pruneMailLog()); // older than MAIL_LOG_RETENTION_DAYS
  await step("expired API tokens purge", () => purgeExpiredTokens());
  await step("service heartbeat prune", () => pruneHeartbeats());
  await step("once-only claims prune", () => pruneOnce());
  await step("expired sign-in links purge", () => purgeAuthTokens());
  await step("chat file drafts sweep", () => sweepChatFiles());
  await step("unsent uploads purge", async () => (await import("../mail/pending-uploads")).pruneUnattachedUploads()); // uploads no message took within a day
  await step("shared rate limit counters prune", async () => (await import("../platform/shared-rate-limit")).pruneRateLimits());
  await step("stuck Outbox messages", () => returnStuckOutbox());
  await step("smart views backfill", () => smartViewBackfillStep()); // older mail, a few batches per run until done once
  await step("smart views re-check", () => smartViewRecheckStep()); // newsletters sorted by older rules (migration 0110), once
  return { requeueAt: new Date(Date.now() + 3600_000) };
};

/** Daily: delete stored blobs (messages, attachments, files) that nothing references any more. */
export const BLOB_GC_QUEUE = "blob.gc";
const blobGc: JobHandler = async () => {
  const r = await sweepBlobs();
  if (r.deleted) console.log(`[blob.gc] deleted ${r.deleted} unreferenced blob(s) of ${r.scanned}`);
  return { requeueAt: new Date(Date.now() + 24 * 3600_000) };
};

/** Periodic jobs the worker makes sure exist (on start and every few minutes); a no-op when one is already queued or running. */
export async function ensurePeriodicJobs() {
  await enqueue("maintenance", {}, { dedupeKey: "maintenance" });
  await enqueue(BLOB_GC_QUEUE, {}, { dedupeKey: BLOB_GC_QUEUE, runAt: new Date(Date.now() + 3600_000) });
  // Nightly mailbox backups (admin/backups.ts), first one 10 minutes after the worker starts.
  await enqueue(BACKUP_QUEUE, {}, { dedupeKey: BACKUP_QUEUE, runAt: new Date(Date.now() + 10 * 60_000) });
  // Daily blocklist checks of the sending IPs and domains (mail/reputation.ts).
  await enqueue("reputation.check", {}, { dedupeKey: "reputation.check", runAt: new Date(Date.now() + 5 * 60_000) });
  // Daily TLS reports to domains we delivered to (mail/tls-report.ts).
  await enqueue("tlsrpt.send", {}, { dedupeKey: "tlsrpt.send", runAt: new Date(Date.now() + 15 * 60_000) });
}

export const handlers: Record<string, JobHandler> = {
  [RULE_COPY_QUEUE]: ruleCopyJob,
  "mail.send": send,
  "mail.deliver": deliver,
  [LOCAL_DELIVERY_QUEUE]: deliverLocalJob,
  [BOUNCE_QUEUE]: bounceJob,
  [BLOB_GC_QUEUE]: blobGc,
  "mail.unsnooze": unsnooze,
  "mail.forward": forward,
  "mail.auto_reply": autoReply,
  "mail.vacation": vacation,
  [BIMI_QUEUE]: async (p) => { await refreshBimiLogo(str(p.domain)); },
  "mail.expire": expire,
  "mail.to_app": mailToAppJob,
  [REPLY_REMINDER_QUEUE]: replyReminderJob,
  "note.reminder": noteReminderJob,
  "group.relay": (p) => deliverGroupRelay({ from: str(p.from), rawKey: str(p.rawKey), to: Array.isArray(p.to) ? p.to.map(String) : [], tries: Number(p.tries ?? 0),
    auth: (p.auth as Record<string, string> | undefined) ?? undefined, mailFrom: (p.mailFrom as string | null) ?? null, headerFrom: (p.headerFrom as string | null) ?? null }),
  maintenance,
  "calendar.reminder": reminderJob,
  "calendar.invite": inviteJob,
  "calendar.itip": itipJob,
  "task.reminder": taskReminderJob,
  [MIGRATION_QUEUE]: migrationJob,
  [PST_QUEUE]: pstImportJob,
  [EXPORT_QUEUE]: exportJob,
  [SYNC_QUEUE]: syncJob,
  [DIRECTORY_QUEUE]: directoryJob,
  [REDIRECT_QUEUE]: (p, ctx) => deliverRedirect({ mailboxId: str(p.mailboxId), messageId: str(p.messageId), to: Array.isArray(p.to) ? p.to.map(String) : [], tries: Number(p.tries ?? 0) }, ctx.attempt),
  [PUSH_QUEUE]: pushJob,
  [BACKUP_QUEUE]: backupJob,
  [MERGE_QUEUE]: mergeJob,
  "tlsrpt.send": tlsReportJob,
  "reputation.check": async () => { await runReputationChecks(); return { requeueAt: new Date(Date.now() + 24 * 3600_000) }; },
  [RESTORE_QUEUE]: restoreJob,
  [TRAIN_QUEUE]: trainJob,
  [JOURNAL_QUEUE]: journalJob,
  // A sent message whose journaling failed inside the send (see send): journal() claims each recipient once, so a retry never reports twice.
  [JOURNAL_RETRY_QUEUE]: async (p) => {
    await journal(str(p.orgId), { blobKey: str(p.blobKey) }, { sender: str(p.sender), recipients: Array.isArray(p.recipients) ? p.recipients.map(String) : [],
      subject: str(p.subject), messageId: typeof p.messageId === "string" ? p.messageId : null, direction: p.direction === "received" ? "received" : "sent" });
  },
  [INBOUND_DSN_QUEUE]: inboundDsnJob,
  [WEBHOOK_QUEUE]: webhookJob,
  [ACCOUNT_EMAIL_QUEUE]: (p, ctx) => deliverAccountEmail({ from: str(p.from), to: str(p.to), orgId: str(p.orgId) || null, rawEnc: str(p.rawEnc),
    notice: p.notice && typeof p.notice === "object" ? { messageId: str((p.notice as { messageId?: unknown }).messageId) } : null }, ctx.attempt, ctx.maxAttempts),
};

