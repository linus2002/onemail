/**
 * Job handlers executed by services/worker. Each handler is idempotent where
 * possible because the job engine guarantees at-least-once execution.
 */
import { pruneVanished } from "../access/imap-store";
import { and, eq, inArray, sql } from "drizzle-orm";
import MailComposer from "nodemailer/lib/mail-composer";
import { getDb, schema } from "../db";
import type { JobHandler } from "../platform/jobs";
import { enqueue } from "../platform/jobs";
import { blobStore } from "../platform/storage";
import { publish } from "../platform/realtime";
import { folderByKind } from "../org/provisioning";
import { domainOf } from "../mail/address";
import { normalizeSubject } from "../mail/threading";
import { buildMime, bumpRecipientStats } from "../mail/compose-service";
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
import { ACCOUNT_EMAIL_QUEUE, bounce, deliverAccountEmail, deliverGroupRelay, deliverRedirect, deliverRemote } from "../mail/delivery";
import { REDIRECT_QUEUE } from "../mail/forwarding";
import { REPLY_REMINDER_QUEUE, replyReminderJob } from "../mail/reply-reminders";
import { ingestRaw, resolveRecipient } from "../mail/ingest";
import { purgeOldTrash } from "../mail/mailbox-service";
import { orgDomainNames, policyForMailbox } from "../mail/policy";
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

const m = schema.messages;
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Outbox → Sent: build MIME, deliver locally or queue remote delivery. */
const send: JobHandler = async (p) => {
  const db = getDb();
  const mailboxId = str(p.mailboxId), messageId = str(p.messageId);
  const outbox = await folderByKind(db, mailboxId, "outbox");
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, messageId), eq(m.mailboxId, mailboxId)) });
  if (!msg || msg.folderId !== outbox.id) return; // cancelled (undo) or already processed
  const { raw, messageIdHeader, envelope } = await buildMime(messageId);
  const { key } = await blobStore().put(raw);

  const sender = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } });
  const local: string[] = [];
  const remote: string[] = [];
  for (const rcpt of envelope.to) ((await resolveRecipient(rcpt, { senderOrgId: sender?.orgId ?? null })) ? local : remote).push(rcpt);

  await db.transaction(async (tx) => {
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
    }).where(eq(m.id, messageId));
    await tx.update(schema.mailboxes).set({ usedBytes: sql`${schema.mailboxes.usedBytes} + ${raw.length}` }).where(eq(schema.mailboxes.id, mailboxId));
    const tagIds = Array.isArray(p.tagIds) ? (p.tagIds as string[]) : [];
    if (tagIds.length) {
      const valid = await tx.select({ id: schema.tags.id }).from(schema.tags).where(and(eq(schema.tags.mailboxId, mailboxId), inArray(schema.tags.id, tagIds)));
      if (valid.length) await tx.insert(schema.messageTags).values(valid.map((t) => ({ messageId, tagId: t.id }))).onConflictDoNothing();
    }
    if (remote.length) {
      const rows = await tx.insert(schema.deliveries).values(remote.map((recipient) => ({ messageId, recipient }))).returning({ id: schema.deliveries.id });
      await enqueue("mail.deliver", { messageId, deliveryIds: rows.map((r) => r.id) }, { tx, maxAttempts: 12 });
    }
    if (local.length) await tx.insert(schema.deliveries).values(local.map((recipient) => ({ messageId, recipient, state: "sent" as const, remoteResponse: "local delivery" })));
    const parentId = str(p.parentId);
    if (parentId) {
      await tx.update(m).set(p.replyMode === "forward" ? { isForwarded: true } : { isAnswered: true }).where(and(eq(m.id, parentId), eq(m.mailboxId, mailboxId)));
    }
    const owner = await tx.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
    if (owner) await bumpRecipientStats(tx, owner.userId, [...msg.toList, ...msg.ccList, ...msg.bccList]);
  });
  await recordStat(sender?.orgId, mailboxId, "sent");
  await recordStat(sender?.orgId, mailboxId, "external_recipients", remote.length);
  if (local.length) {
    const results = await ingestRaw(raw, { mailFrom: envelope.from, rcptTo: local }, { trustedLocal: true });
    // Refused local recipients (group posting rules, the recipient's mail policy or spam control) bounce back to the sender.
    const refused = new Map<string, string>();
    for (const r of results) if (r.status === "rejected" && !refused.has(r.address.toLowerCase())) refused.set(r.address.toLowerCase(), r.reason ?? "550 5.7.1 Message refused by the recipient's organization");
    for (const [address, response] of refused) {
      await db.update(schema.deliveries).set({ state: "bounced", remoteResponse: response })
        .where(and(eq(schema.deliveries.messageId, messageId), eq(schema.deliveries.recipient, address)));
    }
    if (refused.size) await bounce(mailboxId, { subject: msg.subject, fromAddress: msg.fromAddress, messageIdHeader }, [...refused].map(([address, response]) => ({ address, response })));
  }
  await publish({ type: "mail.changed", mailboxId, messageIds: [messageId] });
};

const deliver: JobHandler = async (p, ctx) => {
  await deliverRemote({ messageId: str(p.messageId), deliveryIds: (p.deliveryIds as string[]) ?? [] }, ctx.attempt);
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

const forward: JobHandler = async (p) => {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, str(p.messageId)), eq(m.mailboxId, str(p.mailboxId))) });
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, str(p.mailboxId)) });
  if (!msg?.rawBlobKey || !mailbox) return;
  const { rules } = await policyForMailbox(mailbox.id);
  if (!rules.externalForwarding && !(await orgDomainNames(mailbox.orgId)).has(domainOf(str(p.to)))) return; // blocked by mail policy
  const original = await blobStore().get(msg.rawBlobKey);
  // Forward as an attached message/rfc822 to preserve the original intact (avoids SPF/DMARC breakage of re-sending as the sender).
  const raw = await compose({
    from: mailbox.address, to: str(p.to), subject: `Fwd: ${msg.subject}`,
    text: `Automatically forwarded message from ${msg.fromAddress ?? "unknown sender"}.`,
    headers: { "Auto-Submitted": "auto-forwarded" },
    attachments: [{ filename: "forwarded.eml", contentType: "message/rfc822", content: original }],
  });
  await sendSystemMessage(mailbox.id, raw, mailbox.address, [str(p.to)]);
};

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

const autoReply: JobHandler = async (p) => {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, str(p.messageId)), eq(m.mailboxId, str(p.mailboxId))) });
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, str(p.mailboxId)) });
  if (!msg || !mailbox || !shouldAutoReply(msg, mailbox.address)) return;
  const raw = await compose({
    from: mailbox.address, to: msg.fromAddress!, subject: str(p.subject) || `Re: ${msg.subject}`, text: str(p.body),
    inReplyTo: msg.messageIdHeader ?? undefined, references: msg.messageIdHeader ?? undefined, headers: { "Auto-Submitted": "auto-replied" },
  });
  await sendSystemMessage(mailbox.id, raw, mailbox.address, [msg.fromAddress!]);
};

/** Vacation responder: date window, audience (org/external/contacts), interval per sender. */
const vacation: JobHandler = async (p) => {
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
  if (!msg || !mailbox || !shouldAutoReply(msg, mailbox.address)) return;
  if (v.activeDays?.length && v.activeDays.length < 7) {
    // Day of the week on the owner's clock.
    const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
    if (!v.activeDays.includes(wallOf(now, (await regionFor(owner?.userId)).timeZone).dow)) return;
  }
  const sender = msg.fromAddress!;
  if (v.directOnly) {
    const mine = new Set(await mailboxAddressSet(mailbox));
    if (!msg.toList.some((a) => mine.has(a.address.toLowerCase()))) return;
  }
  const senderOrgDomain = await db.query.domains.findFirst({ where: and(eq(schema.domains.name, domainOf(sender)), eq(schema.domains.orgId, mailbox.orgId)) });
  const isInternal = Boolean(senderOrgDomain);
  if (isInternal && !v.replyToOrg) return;
  if (!isInternal) {
    if (!v.replyToExternal) return;
    if (v.externalScope !== "all") {
      const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
      const known = owner ? await db.execute(sql`select 1 from contacts where owner_user_id = ${owner.userId} and deleted_at is null and emails ? ${sender} limit 1`) : { rows: [] };
      const inContacts = known.rows.length > 0;
      if (v.externalScope === "contacts" && !inContacts) return;
      if (v.externalScope === "non_contacts" && inContacts) return;
    }
  }
  const last = await db.query.vacationLog.findFirst({ where: and(eq(schema.vacationLog.mailboxId, mailboxId), eq(schema.vacationLog.sender, sender)) });
  if (last) {
    const sinceStart = !periodStart || last.lastSentAt >= periodStart;
    if (v.intervalDays === 0 && sinceStart) return; // once per vacation period
    if (v.intervalDays > 0 && now.getTime() - last.lastSentAt.getTime() < v.intervalDays * 86400_000) return;
  }
  await db.insert(schema.vacationLog).values({ mailboxId, sender, lastSentAt: now })
    .onConflictDoUpdate({ target: [schema.vacationLog.mailboxId, schema.vacationLog.sender], set: { lastSentAt: now } });
  const body = !isInternal && v.externalBody ? v.externalBody : v.body;
  const raw = await compose({
    from: mailbox.address, to: sender, subject: v.subject || `Out of office: ${msg.subject}`, html: body,
    inReplyTo: msg.messageIdHeader ?? undefined, references: msg.messageIdHeader ?? undefined, headers: { "Auto-Submitted": "auto-replied" },
  });
  await sendSystemMessage(mailbox.id, raw, mailbox.address, [sender]);
};

/** "Delete after N days" filter action. */
const expire: JobHandler = async (p) => {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(m.id, str(p.messageId)), eq(m.mailboxId, str(p.mailboxId))) });
  if (!msg) return;
  const trash = await folderByKind(db, msg.mailboxId, "trash");
  await db.update(m).set({ folderId: trash.id, trashedAt: new Date(), trashedFromFolderId: msg.folderId }).where(eq(m.id, msg.id));
  await publish({ type: "mail.changed", mailboxId: msg.mailboxId, messageIds: [msg.id] });
};

const maintenance: JobHandler = async () => {
  await purgeOldTrash(30);
  await runRetention();
  await getDb().execute(sql`delete from jobs where status in ('done') and finished_at < now() - interval '7 days'`);
  await getDb().execute(sql`delete from sessions where expires_at < now() - interval '7 days'`);
  await purgeSamlCache();
  await ensureSyncScheduled();
  await reconcileUsage();
  await ensureDirectorySyncScheduled(); // keep storage counters (used by quota checks) equal to the real totals
  await recheckDomains().catch((e: unknown) => console.error("[maintenance] domain DNS checks failed", e));
  await getDb().execute(sql`delete from preserved_messages where expires_at < now()`).catch((e: unknown) => console.error("[maintenance] preserved mail purge failed", e));
  await getDb().execute(sql`delete from contacts where deleted_at < now() - interval '30 days'`).catch((e: unknown) => console.error("[maintenance] contact trash purge failed", e));
  await purgeAuditLogs().catch((e: unknown) => console.error("[maintenance] audit retention failed", e));
  await runAutoArchive().catch((e: unknown) => console.error("[maintenance] auto-archive failed", e));
  await sendQuarantineDigests().catch((e: unknown) => console.error("[maintenance] quarantine digests failed", e));
  await sendScheduledReports().catch((e: unknown) => console.error("[maintenance] scheduled reports failed", e));
  await failStuckImports().catch((e: unknown) => console.error("[maintenance] import cleanup failed", e));
  await backfillDocumentText().catch((e: unknown) => console.error("[maintenance] document text backfill failed", e));
  await cleanupLargeFiles().catch((e: unknown) => console.error("[maintenance] large file cleanup failed", e));
  await pruneBimiLogos().catch((e: unknown) => console.error("[maintenance] BIMI logo cache prune failed", e));
  await pruneVanished().catch((e: unknown) => console.error("[maintenance] IMAP vanished log prune failed", e));
  return { requeueAt: new Date(Date.now() + 3600_000) };
};

export const handlers: Record<string, JobHandler> = {
  "mail.send": send,
  "mail.deliver": deliver,
  "mail.unsnooze": unsnooze,
  "mail.forward": forward,
  "mail.auto_reply": autoReply,
  "mail.vacation": vacation,
  [BIMI_QUEUE]: async (p) => { await refreshBimiLogo(str(p.domain)); },
  "mail.expire": expire,
  "mail.to_app": mailToAppJob,
  [REPLY_REMINDER_QUEUE]: replyReminderJob,
  "note.reminder": noteReminderJob,
  "group.relay": (p) => deliverGroupRelay({ from: str(p.from), rawKey: str(p.rawKey), to: Array.isArray(p.to) ? p.to.map(String) : [], tries: Number(p.tries ?? 0) }),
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
  [ACCOUNT_EMAIL_QUEUE]: (p, ctx) => deliverAccountEmail({ from: str(p.from), to: str(p.to), orgId: str(p.orgId) || null, rawEnc: str(p.rawEnc) }, ctx.attempt),
};

