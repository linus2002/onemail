/**
 * Email processing engine — the inbound pipeline shared by the SMTP service,
 * local (same-platform) delivery, and IMAP synchronization:
 *
 *   raw RFC 5322 bytes → authenticate (SPF/DKIM/DMARC) → parse MIME → store raw blob
 *   → per recipient mailbox: sender lists + spam verdict → quota → dedupe
 *   → thread → rules engine → persist message/attachments/tags → follow-up jobs → realtime event
 */
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import { getDb, schema, type Tx } from "../db";
import type { AddressJson } from "../db/schema";
import { blobStore } from "../platform/storage";
import { enqueue } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { folderByKind } from "../org/provisioning";
import { domainOf, normalizeEmail } from "./address";
import { htmlToText, makeSnippet, sanitizeEmailHtml } from "./sanitize";
import { normalizeMessageId, normalizeSubject, parseReferencesHeader, threadCandidateIds } from "./threading";
import { emptyPlan, evaluateFilters, type Action, type Condition, type RuleFilter, type RulePlan } from "./rules";
import { HeuristicClassifier, type Classifier } from "./spam";
import { recordStat } from "../reports/stats";
import { addressInScope, blockedFile, listMatch, orgDomainNames, orgSpam, policyForMailbox, type OrgSpam } from "./policy";
import { forwardPlan, REDIRECT_QUEUE } from "./forwarding";

export interface Envelope {
  mailFrom: string;
  rcptTo: string[];
  remoteIp?: string;
  heloHost?: string;
}

export interface AuthResults {
  spf?: string;
  dkim?: string;
  dmarc?: string;
  header?: string;
}

export type Authenticator = (raw: Buffer, env: Envelope) => Promise<AuthResults>;

export interface IngestOptions {
  authenticator?: Authenticator;
  classifier?: Classifier;
  /** Local/internal deliveries skip SPF/DKIM (the platform authenticated the sender). */
  trustedLocal?: boolean;
  /** For IMAP sync: deliver into this folder, skip spam + rules + autoresponders. */
  importToFolderId?: string;
  /** Quarantine release: an administrator approved this message, so skip spam control. */
  bypassSpam?: boolean;
  /** Migration: deliver to this mailbox directly (envelope recipients are ignored). Requires importToFolderId. */
  importMailboxId?: string;
  /** Migration: keep the source's date and state instead of treating the message as new mail. */
  importMeta?: ImportMeta;
}

export interface ImportMeta {
  receivedAt?: Date;
  isRead?: boolean;
  flagged?: boolean;
  answered?: boolean;
  direction?: "inbound" | "outbound";
  /** Don't publish a realtime "new mail" event (bulk imports). */
  silent?: boolean;
}

export type RecipientResult = { address: string; mailboxId?: string; status: "delivered" | "duplicate" | "spam" | "quarantined" | "rejected" | "unknown" | "over_quota"; messageId?: string; reason?: string };

export type GroupTarget = { id: string; orgId: string; access: "public" | "org" | "members" | "moderators" };
export type ResolvedRecipient = { mailboxIds: string[]; group?: GroupTarget };

/** Resolve an envelope recipient: exact address, alias, group (fan-out to members), then domain catch-all. */
export async function resolveRecipient(address: string): Promise<ResolvedRecipient | null> {
  const db = getDb();
  const addr = normalizeEmail(address);
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, addr) });
  if (mb && !mb.disabledAt) return { mailboxIds: [mb.id] };
  const alias = await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, addr) });
  if (alias) {
    const owner = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, alias.mailboxId) });
    if (owner && !owner.disabledAt) return { mailboxIds: [owner.id] };
  }
  const group = await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.address, addr) });
  if (group) {
    const members = await db.select({ id: schema.mailboxes.id }).from(schema.mailGroupMembers)
      .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailGroupMembers.mailboxId))
      .where(and(eq(schema.mailGroupMembers.groupId, group.id), isNull(schema.mailboxes.disabledAt)));
    return { mailboxIds: members.map((m) => m.id), group: { id: group.id, orgId: group.orgId, access: group.access } };
  }
  const domain = await db.query.domains.findFirst({ where: eq(schema.domains.name, domainOf(addr)) });
  if (domain?.catchAllMailboxId) return { mailboxIds: [domain.catchAllMailboxId] };
  return null;
}

/** Find the mailbox that owns an address (primary address or alias). */
async function mailboxForAddress(address: string) {
  const db = getDb();
  const addr = normalizeEmail(address);
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, addr) });
  if (mb) return mb;
  const alias = await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, addr) });
  return alias ? db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, alias.mailboxId) }) : undefined;
}

/**
 * Group posting policy. Anything stricter than "public" needs an
 * authenticated internal sender: mail from the internet that merely claims
 * an internal From address is refused.
 */
export async function groupAllowsSender(group: GroupTarget, sender: string, trustedLocal: boolean): Promise<boolean> {
  if (group.access === "public") return true;
  if (!trustedLocal) return false;
  const mb = await mailboxForAddress(sender);
  if (!mb || mb.disabledAt || mb.orgId !== group.orgId) return false;
  if (group.access === "org") return true;
  const member = await getDb().query.mailGroupMembers.findFirst({
    where: and(eq(schema.mailGroupMembers.groupId, group.id), eq(schema.mailGroupMembers.mailboxId, mb.id)),
  });
  if (!member) return false;
  return group.access === "members" || member.role === "moderator";
}

export const mailauthAuthenticator: Authenticator = async (raw, env) => {
  const { authenticate } = await import("mailauth");
  const res = (await authenticate(raw, {
    ip: env.remoteIp, helo: env.heloHost, sender: env.mailFrom, mta: process.env.SMTP_HOSTNAME ?? "mx.localhost",
  })) as unknown as {
    spf?: { status?: { result?: string } } | false;
    dkim?: { results?: { status?: { result?: string } }[] };
    dmarc?: { status?: { result?: string } } | false;
    headers?: string;
  };
  const dkimResults = res.dkim?.results ?? [];
  return {
    spf: res.spf ? res.spf.status?.result : undefined,
    dkim: dkimResults.some((r) => r.status?.result === "pass") ? "pass" : dkimResults.length ? dkimResults[0]?.status?.result : "none",
    dmarc: res.dmarc ? res.dmarc.status?.result : undefined,
    header: res.headers,
  };
};

function addrs(obj: AddressObject | AddressObject[] | undefined): AddressJson[] {
  if (!obj) return [];
  const list = Array.isArray(obj) ? obj : [obj];
  return list.flatMap((o) => o.value).filter((v) => v.address).map((v) => ({ name: v.name || undefined, address: normalizeEmail(v.address!) }));
}

/** X-Priority (1-2 high, 4-5 low), Importance, or Priority header. */
export function priorityFromHeaders(get: (name: string) => string | undefined): "high" | "normal" | "low" {
  const xp = get("x-priority");
  if (xp) {
    const n = parseInt(xp.replace(/^[^:]*:\s*/, ""), 10);
    if (n <= 2) return "high";
    if (n >= 4) return "low";
  }
  const imp = `${get("importance") ?? ""} ${get("priority") ?? ""}`.toLowerCase();
  if (/high|urgent/.test(imp)) return "high";
  if (/low|non-urgent/.test(imp)) return "low";
  return "normal";
}

function priorityOf(p: ParsedMail): "high" | "normal" | "low" {
  return priorityFromHeaders((name) => {
    const v = p.headers.get(name);
    return v === undefined || v === null ? undefined : String(v);
  });
}

async function loadSenderLists(tx: Tx, mailboxId: string) {
  const rows = await tx.select().from(schema.senderLists).where(eq(schema.senderLists.mailboxId, mailboxId));
  const lists = { allow: [] as string[], block: [] as string[], trusted: [] as string[], reject: [] as string[] };
  for (const r of rows) lists[r.listType].push(r.value);
  return lists;
}

async function findConversation(tx: Tx, mailboxId: string, candidates: string[], subjectKey: string, subjectGrouping: boolean) {
  if (candidates.length) {
    const hit = await tx.select({ conversationId: schema.messages.conversationId }).from(schema.messages)
      .where(and(eq(schema.messages.mailboxId, mailboxId), inArray(schema.messages.messageIdHeader, candidates)))
      .limit(1);
    if (hit[0]?.conversationId) return hit[0].conversationId;
  }
  if (subjectGrouping && subjectKey) {
    const conv = await tx.query.conversations.findFirst({
      where: and(eq(schema.conversations.mailboxId, mailboxId), eq(schema.conversations.subjectKey, subjectKey),
        sql`${schema.conversations.lastMessageAt} > now() - interval '30 days'`),
    });
    if (conv) return conv.id;
  }
  return null;
}

export async function ingestRaw(raw: Buffer, envelope: Envelope, opts: IngestOptions = {}): Promise<RecipientResult[]> {
  const parsed = await simpleParser(raw, { skipImageLinks: true, skipTextToHtml: true });
  const auth: AuthResults = opts.trustedLocal || opts.importToFolderId
    ? {}
    : await (opts.authenticator ?? mailauthAuthenticator)(raw, envelope).catch(() => ({}));
  const rawBlob = await blobStore().put(raw);

  // Attachments are stored once (content-addressed) and referenced per mailbox.
  const storedAttachments = await Promise.all(parsed.attachments.map(async (a) => {
    const { key } = await blobStore().put(a.content);
    return {
      filename: (a.filename ?? "attachment").slice(0, 255), contentType: a.contentType || "application/octet-stream",
      sizeBytes: a.size ?? a.content.length, blobKey: key, contentId: a.cid ?? null,
      isInline: a.contentDisposition === "inline" && Boolean(a.cid),
    };
  }));

  const text = parsed.text ?? (parsed.html ? htmlToText(parsed.html) : "");
  const from = addrs(parsed.from)[0] ?? { address: normalizeEmail(envelope.mailFrom || "unknown@invalid") };
  const to = addrs(parsed.to), cc = addrs(parsed.cc), replyTo = addrs(parsed.replyTo);
  const messageIdHeader = normalizeMessageId(parsed.messageId);
  const references = parseReferencesHeader(parsed.references as string | string[] | undefined);
  const inReplyTo = normalizeMessageId(parsed.inReplyTo);
  const headerPairs: [string, string][] = parsed.headerLines.slice(0, 200).map((h) => [h.key, h.line.slice(0, 4000)]);
  const headerMap = new Map(parsed.headerLines.map((h) => [h.key.toLowerCase(), h.line]));
  const subject = (parsed.subject ?? "").slice(0, 998);
  const classifier = opts.classifier ?? new HeuristicClassifier();
  // Per-organization settings, loaded once per message.
  const spamCache = new Map<string, Promise<OrgSpam>>();
  const domainCache = new Map<string, Promise<Set<string>>>();
  const spamFor = (orgId: string) => { if (!spamCache.has(orgId)) spamCache.set(orgId, orgSpam(orgId)); return spamCache.get(orgId)!; };
  const domainsFor = (orgId: string) => { if (!domainCache.has(orgId)) domainCache.set(orgId, orgDomainNames(orgId)); return domainCache.get(orgId)!; };

  const results: RecipientResult[] = [];
  if (opts.importMailboxId) {
    if (!opts.importToFolderId) throw new Error("importMailboxId requires importToFolderId");
    results.push(await deliverToMailbox(opts.importMailboxId, envelope.rcptTo[0] ?? ""));
    return results;
  }
  const seen = new Set<string>();
  for (const rcpt of envelope.rcptTo) {
    const target = await resolveRecipient(rcpt);
    if (!target) { results.push({ address: rcpt, status: "unknown" }); continue; }
    if (target.group && !(await groupAllowsSender(target.group, from.address, Boolean(opts.trustedLocal)))) {
      results.push({ address: rcpt, status: "rejected", reason: "550 5.7.1 You are not allowed to send messages to this group" });
      if (!opts.importToFolderId) await recordStat(target.group.orgId, null, "rejected");
      continue;
    }
    for (const mailboxId of target.mailboxIds) {
      if (seen.has(mailboxId)) continue; // alias + primary address, or a group plus a member, in one envelope → one copy
      seen.add(mailboxId);
      const r = await deliverToMailbox(mailboxId, rcpt);
      results.push(r);
      if (!opts.importToFolderId) await countResult(mailboxId, r.status);
    }
  }
  return results;

  /** Report counters (mail_stats_daily) for one delivery outcome. */
  async function countResult(mailboxId: string, status: RecipientResult["status"]) {
    const metrics: Partial<Record<RecipientResult["status"], ("received" | "spam" | "quarantined" | "rejected")[]>> = {
      delivered: ["received"], spam: ["received", "spam"], quarantined: ["quarantined"], rejected: ["rejected"],
    };
    const list = metrics[status];
    if (!list) return;
    const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } });
    for (const metric of list) await recordStat(mb?.orgId, mailboxId, metric);
  }

  async function deliverToMailbox(mailboxId: string, rcpt: string): Promise<RecipientResult> {
    const db = getDb();
    const outcome = await db.transaction(async (tx) => {
      const mailbox = await tx.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
      if (!mailbox) return { status: "unknown" as const };

      if (messageIdHeader) {
        // Imports dedupe per folder (the same message may legitimately sit in two source folders); deliveries per mailbox.
        const scope = opts.importToFolderId ? eq(schema.messages.folderId, opts.importToFolderId) : eq(schema.messages.direction, "inbound");
        const dupe = await tx.select({ id: schema.messages.id }).from(schema.messages)
          .where(and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.messageIdHeader, messageIdHeader), scope))
          .limit(1);
        if (dupe[0]) return { status: "duplicate" as const, messageId: dupe[0].id };
      }
      if (mailbox.usedBytes + raw.length > mailbox.quotaBytes) return { status: "over_quota" as const };

      // Organization mail policy: who this mailbox may receive from, and blocked file types.
      if (!opts.importToFolderId) {
        const { rules } = await policyForMailbox(mailboxId);
        const internalSender = Boolean(opts.trustedLocal) && (await domainsFor(mailbox.orgId)).has(domainOf(from.address));
        if (!internalSender && !addressInScope(rules.receiving, from.address, new Set())) {
          return { status: "rejected" as const, reason: "550 5.7.1 The recipient's organization does not accept mail from this sender" };
        }
        const bad = blockedFile(rules, storedAttachments.map((a) => a.filename));
        if (bad) return { status: "rejected" as const, reason: `552 5.7.1 The recipient's organization does not accept this type of file: ${bad}` };
      }

      let folderId: string;
      let spamScore: number | null = null;
      let isSpam = false;
      let plan: RulePlan = emptyPlan();

      const aliases = await tx.select({ address: schema.mailboxAliases.address }).from(schema.mailboxAliases).where(eq(schema.mailboxAliases.mailboxId, mailboxId));
      const mailboxAddresses = [mailbox.address, ...aliases.map((a) => a.address)];

      if (opts.importToFolderId) {
        folderId = opts.importToFolderId;
      } else {
        if (!opts.bypassSpam) {
          const org = await spamFor(mailbox.orgId);
          const sender = from.address;
          if (listMatch(org.block, sender, envelope.remoteIp) || (envelope.mailFrom && listMatch(org.block, envelope.mailFrom))) {
            return { status: "rejected" as const, reason: "550 5.7.1 Sender blocked by the recipient's organization" };
          }
          const lists = await loadSenderLists(tx, mailboxId);
          const verdict = await classifier.classify({
            from: sender, subject, text, html: parsed.html || null, headers: headerMap, auth,
            recipientCount: to.length + cc.length, lists, policy: org.settings,
            orgAllowed: Boolean(listMatch(org.allow, sender, envelope.remoteIp)),
          });
          if (verdict.action === "reject") return { status: "rejected" as const, reason: "550 5.7.1 Message rejected as spam" };
          if (verdict.action === "quarantine") {
            await tx.insert(schema.quarantinedMessages).values({
              orgId: mailbox.orgId, mailboxId, rawBlobKey: rawBlob.key, mailFrom: envelope.mailFrom || null, fromAddress: sender, fromName: from.name ?? null,
              subject, snippet: makeSnippet(text), reason: verdict.reasons.join("; ").slice(0, 1000), score: verdict.score,
              remoteIp: envelope.remoteIp ?? null, sizeBytes: raw.length,
            });
            return { status: "quarantined" as const };
          }
          spamScore = verdict.score;
          isSpam = verdict.action === "spam";
        }

        const filterRows = await tx.select().from(schema.filters)
          .where(and(eq(schema.filters.mailboxId, mailboxId), eq(schema.filters.direction, "incoming"), eq(schema.filters.enabled, true)));
        plan = evaluateFilters(filterRows.map((f): RuleFilter => ({
          id: f.id, enabled: f.enabled, position: f.position, match: f.match, stopProcessing: f.stopProcessing,
          conditions: f.conditions as Condition[], actions: f.actions as Action[],
        })), {
          from: from.address, to: to.map((a) => a.address), cc: cc.map((a) => a.address), bcc: [], deliveredTo: normalizeEmail(rcpt),
          subject, content: text.slice(0, 100_000), priority: priorityOf(parsed),
          attachments: storedAttachments.map((a) => ({ filename: a.filename, contentType: a.contentType })), mailboxAddresses,
        });
        if (plan.spam) isSpam = true;

        if (isSpam) folderId = (await folderByKind(tx, mailboxId, "spam")).id;
        else if (plan.delete) folderId = (await folderByKind(tx, mailboxId, "trash")).id;
        else if (plan.moveToFolderId) {
          const f = await tx.query.folders.findFirst({ where: and(eq(schema.folders.id, plan.moveToFolderId), eq(schema.folders.mailboxId, mailboxId)) });
          folderId = f?.id ?? (await folderByKind(tx, mailboxId, "inbox")).id;
        } else folderId = (await folderByKind(tx, mailboxId, "inbox")).id;
      }

      // Account forwarding (never for spam or imports). "trash" moves this copy to Trash; it is never deleted outright.
      const forward = !isSpam && !opts.importToFolderId ? await forwardPlan(tx, mailbox, parsed.headerLines) : null;
      let forwardTrashedFrom: string | null = null;
      if (forward?.mode === "trash") { forwardTrashedFrom = folderId; folderId = (await folderByKind(tx, mailboxId, "trash")).id; }

      const prefs = await tx.query.userPreferences.findFirst({
        where: sql`${schema.userPreferences.userId} = (select user_id from mailbox_access where mailbox_id = ${mailboxId} and permission = 'owner' limit 1)`,
      });
      const subjectGrouping = Boolean((prefs?.prefs as { conversation?: { subjectGrouping?: boolean } } | undefined)?.conversation?.subjectGrouping);
      const subjectKey = normalizeSubject(subject);
      let conversationId = await findConversation(tx, mailboxId, threadCandidateIds(inReplyTo, references), subjectKey, subjectGrouping);
      const meta = opts.importMeta;
      const receivedAt = meta?.receivedAt && !Number.isNaN(meta.receivedAt.getTime()) ? meta.receivedAt : new Date();
      if (!conversationId) {
        const [conv] = await tx.insert(schema.conversations).values({ mailboxId, subjectKey, lastMessageAt: receivedAt }).returning();
        conversationId = conv!.id;
      } else {
        await tx.update(schema.conversations).set({ lastMessageAt: sql`greatest(${schema.conversations.lastMessageAt}, ${receivedAt})` }).where(eq(schema.conversations.id, conversationId));
      }

      const cidMap = new Map(storedAttachments.filter((a) => a.contentId).map((a) => [a.contentId!, a.blobKey]));
      const html = parsed.html ? sanitizeEmailHtml(parsed.html, { allowRemoteImages: true, resolveCid: (cid) => (cidMap.has(cid) ? `cid:${cid}` : undefined) }).html : null;
      const isSnoozed = !isSpam && plan.snoozeMinutes && !forwardTrashedFrom;
      const snoozedFolder = isSnoozed ? await folderByKind(tx, mailboxId, "snoozed") : null;
      const authResults: Record<string, string> = {};
      if (auth.spf) authResults.spf = auth.spf;
      if (auth.dkim) authResults.dkim = auth.dkim;
      if (auth.dmarc) authResults.dmarc = auth.dmarc;
      const [msg] = await tx.insert(schema.messages).values({
        mailboxId, folderId: snoozedFolder?.id ?? folderId, conversationId, direction: meta?.direction ?? "inbound",
        messageIdHeader, inReplyTo, references, subject, fromAddress: from.address, fromName: from.name ?? null,
        toList: to, ccList: cc, replyTo, snippet: makeSnippet(text), textBody: text.slice(0, 2_000_000), htmlBody: html,
        sizeBytes: raw.length, rawBlobKey: rawBlob.key, sentAt: parsed.date ?? null, receivedAt,
        isRead: meta?.isRead ?? (forward && forward.mode !== "keep" ? true : plan.read ?? false), flag: meta?.flagged ? "important" : plan.flag ?? "none", isAnswered: meta?.answered ?? false, priority: priorityOf(parsed), hasAttachments: storedAttachments.some((a) => !a.isInline),
        isArchived: plan.archive ?? false, spamScore, authResults, headers: headerPairs,
        readReceiptRequested: headerMap.has("disposition-notification-to"),
        snoozedUntil: isSnoozed ? new Date(Date.now() + plan.snoozeMinutes! * 60_000) : null,
        snoozeReturnFolderId: isSnoozed ? folderId : null,
        trashedAt: plan.delete || forwardTrashedFrom ? receivedAt : null, trashedFromFolderId: forwardTrashedFrom,
      }).returning({ id: schema.messages.id });
      const messageId = msg!.id;

      if (storedAttachments.length) await tx.insert(schema.attachments).values(storedAttachments.map((a) => ({ ...a, messageId, mailboxId })));
      if (plan.tagIds.length) {
        const validTags = await tx.select({ id: schema.tags.id }).from(schema.tags).where(and(eq(schema.tags.mailboxId, mailboxId), inArray(schema.tags.id, plan.tagIds)));
        if (validTags.length) await tx.insert(schema.messageTags).values(validTags.map((t) => ({ messageId, tagId: t.id })));
      }
      await tx.update(schema.mailboxes).set({ usedBytes: sql`${schema.mailboxes.usedBytes} + ${raw.length}` }).where(eq(schema.mailboxes.id, mailboxId));

      for (const m of plan.matched) {
        await tx.insert(schema.filterRuns).values({ filterId: m.filterId, messageId, actions: m.actions });
        await tx.update(schema.filters).set({ matchCount: sql`${schema.filters.matchCount} + 1` }).where(eq(schema.filters.id, m.filterId));
      }
      if (forward) await enqueue(REDIRECT_QUEUE, { mailboxId, messageId, to: forward.to }, { tx, maxAttempts: 10 });
      if (!isSpam && !opts.importToFolderId) {
        for (const to of plan.forwardTo) await enqueue("mail.forward", { mailboxId, messageId, to }, { tx });
        for (const r of plan.autoReplies) await enqueue("mail.auto_reply", { mailboxId, messageId, subject: r.subject, body: r.body }, { tx });
        await enqueue("mail.vacation", { mailboxId, messageId }, { tx });
      }
      // Calendar invitations / replies / cancellations (iTIP) are applied by a follow-up job.
      if (!isSpam && !opts.importToFolderId && storedAttachments.some((a) => /^(text\/calendar|application\/ics)/i.test(a.contentType) || /\.ics$/i.test(a.filename))) {
        await enqueue("calendar.itip", { mailboxId, messageId }, { tx });
      }
      if (plan.deleteAfterDays) await enqueue("mail.expire", { mailboxId, messageId }, { tx, runAt: new Date(Date.now() + plan.deleteAfterDays * 86400_000) });
      if (isSnoozed) await enqueue("mail.unsnooze", { mailboxId, messageId }, { tx, runAt: new Date(Date.now() + plan.snoozeMinutes! * 60_000) });

      if (!meta?.silent) await publish({ type: "mail.new", mailboxId, messageId, folderId, subject: subject.slice(0, 200), from: from.name ?? from.address }, tx);
      return { status: isSpam ? ("spam" as const) : ("delivered" as const), messageId };
    });
    return { address: rcpt, mailboxId, ...outcome };
  }
}
