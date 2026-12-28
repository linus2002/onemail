/**
 * Email processing engine — the inbound pipeline shared by the SMTP service,
 * local (same-platform) delivery, and IMAP synchronization:
 *
 *   raw RFC 5322 bytes → authenticate (SPF/DKIM/DMARC) → parse MIME → store raw blob
 *   → per recipient mailbox: sender lists + spam verdict → quota → dedupe
 *   → thread → rules engine → persist message/attachments/tags → follow-up jobs → realtime event
 */
import { journalReceived } from "./journal";
import { categoryFor, classifyMessage, listPostDomain } from "./smart-views";
import { scoreFor, spamProbability, tokenize } from "./spam-learning";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { groupSpamThreshold } from "./group-policy";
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
import { forwardPlan, LOOP_HEADER, REDIRECT_QUEUE } from "./forwarding";
import { claimedOnce, claimOnce, releaseOnce } from "./once";
import { applyTagsAndHeaders, auditMatches, mailRuleOutcome, quarantineByRule, queueRuleCopies, type RuleMessage } from "./org-mail-rules";
import { relayedBy } from "./relay-tag";
import { createHash } from "node:crypto";
import { recordDetection, ScannerUnavailableError, scanFile, type ScanStatus, type ScanVerdict } from "../security/virus-scan";
import { arcFromMailauth, type ArcInfo } from "./arc";
import { addressedOnlyTo } from "./mute";
import { mailboxAddressSet } from "./domain-alias";
import { readAttachmentText } from "./attachment-text";
import { expandGroup, holdForGroup, queueRelay } from "./group-delivery";
import { regionFor } from "../settings/preferences";
import { logoEligible, queueBimiLookup } from "./bimi";
import { activeArchiveOf } from "./group-archive";
import { ingestReportMail, reportKindOf, type ReportKind } from "../admin/mail-reports";
import { queueWebhooks } from "../platform/webhooks";
import { looksLikeSmime, unwrapIncoming, type SmimeStatus } from "./smime";
import { collectAutocrypt, looksLikePgp, unwrapIncomingPgp, type PgpStatus } from "./pgp";
import { recordInbound } from "./mail-log";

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
  /** Effective DMARC policy of the From domain (reject / quarantine / none), when its record was found. */
  dmarcPolicy?: string;
  /** Domain whose DMARC record supplied that policy. */
  dmarcDomain?: string;
  /** ARC chain validation and its hops, for trusted-forwarder overrides. */
  arc?: ArcInfo;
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
  /**
   * External accounts: an imported message also gets spam scoring, sender lists and incoming
   * filters. It stays in importToFolderId unless it is spam or a filter moves it. Refusals and
   * quarantine become Spam (the mail is the person's own), and filter actions that send mail don't run.
   */
  importRules?: boolean;
  /** A moderator approved this message for that group: deliver without moderation or posting checks. */
  approvedGroupId?: string;
  /** Internal: one recipient's part of a split delivery (encrypted mail); the outer call journals the whole message. */
  skipJournal?: boolean;
  /**
   * The receiving server's trace header (RFC 5321 4.4 Received: line, no line ending), added on top of the message
   * as it is stored. Resends of the same message get a different one, so duplicates are recognised by the content
   * without it (contentKey).
   */
  received?: string;
  /** Internal: the identity of the message's content without our trace header (set when `received` was added). */
  contentKey?: string;
}

/** More Received lines than this: the message is going round in a loop (RFC 5321 6.3). */
const MAX_RECEIVED = 60;

export interface ImportMeta {
  receivedAt?: Date;
  isRead?: boolean;
  flagged?: boolean;
  answered?: boolean;
  direction?: "inbound" | "outbound";
  /** Don't publish a realtime "new mail" event (bulk imports). */
  silent?: boolean;
}

export type RecipientResult = {
  address: string; mailboxId?: string; status: "delivered" | "duplicate" | "spam" | "quarantined" | "rejected" | "unknown" | "over_quota"; messageId?: string; reason?: string;
  /** Delivered as a group member (the address is the group's): its outcome isn't the sender's to hear about. */
  viaGroup?: boolean;
  /** Quarantined already on an earlier attempt (an SMTP resend): not held, or counted, a second time. */
  repeat?: boolean;
  /** The envelope sender is verified (SPF pass): it may be sent a delivery report (smtp-inbound). */
  senderVerified?: boolean;
};

export type GroupTarget = { id: string; orgId: string; access: "public" | "org" | "members" | "moderators"; address: string; moderated: boolean; archiveMailboxId?: string | null };
export type ResolvedRecipient = { mailboxIds: string[]; group?: GroupTarget; /** Group members outside the organization. */ external?: string[]; /** A Streams group's posting address. */ stream?: { groupId: string; orgId: string };
  /** A domain's DMARC / TLS report address (admin/mail-reports.ts), when nothing else uses it. */ reports?: { kind: ReportKind; domainId: string } };

/**
 * Resolve an envelope recipient: exact address, alias, group (fan-out to members),
 * then the domain: a domain alias re-resolves name@target, otherwise the catch-all.
 * An address that exists but is turned off resolves to nothing (never to the catch-all).
 * Domain aliases and catch-alls only apply once the domain's ownership is verified.
 */
export async function resolveRecipient(address: string, opts: RecipientScope = {}): Promise<ResolvedRecipient | null> {
  const addr = normalizeEmail(address);
  if (opts.senderOrgId !== undefined && !(await locallyDeliverable(addr, opts.senderOrgId))) return null;
  return resolveAddress(addr, false);
}

/**
 * Who is sending, for local-vs-remote decisions. When set (null = not on behalf of any
 * organization, e.g. account email), an unverified domain only receives locally from its
 * own organization: anyone can add a domain they don't own, so without this another
 * tenant could add gmail.com and catch mail this server's people send to Gmail.
 * Inbound SMTP leaves it unset (the internet's MX routing already chose this server).
 */
export type RecipientScope = { senderOrgId?: string | null };

async function locallyDeliverable(addr: string, senderOrgId: string | null): Promise<boolean> {
  const domain = await getDb().query.domains.findFirst({ where: eq(schema.domains.name, domainOf(addr)) });
  return !domain || Boolean(domain.verifiedAt) || domain.orgId === senderOrgId;
}

async function resolveAddress(addr: string, viaDomainAlias: boolean): Promise<ResolvedRecipient | null> {
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, addr) });
  // Group archives are filled only by their group's delivery, never addressed directly.
  if (mb) return mb.disabledAt || mb.kind === "group" ? null : { mailboxIds: [mb.id] };
  const alias = await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, addr) });
  if (alias) {
    const owner = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, alias.mailboxId) });
    return owner && !owner.disabledAt ? { mailboxIds: [owner.id] } : null;
  }
  const group = await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.address, addr) });
  if (group) {
    // Members, members of groups inside it, and outside members.
    const { mailboxIds, external } = await expandGroup(group.id);
    const archiveMailboxId = group.archiveMailboxId ? await activeArchiveOf(group.id) : null;
    return { mailboxIds, external, group: { id: group.id, orgId: group.orgId, access: group.access, address: group.address, moderated: group.moderated, archiveMailboxId } };
  }
  const stream = await db.query.streamGroups.findFirst({ where: eq(schema.streamGroups.postAddress, addr), columns: { id: true, orgId: true } });
  if (stream) return { mailboxIds: [], stream: { groupId: stream.id, orgId: stream.orgId } };
  const domain = await db.query.domains.findFirst({ where: eq(schema.domains.name, domainOf(addr)) });
  if (!domain?.verifiedAt) return null;
  const reportKind = viaDomainAlias ? null : reportKindOf(addr.slice(0, addr.lastIndexOf("@")));
  if (reportKind) return { mailboxIds: [], reports: { kind: reportKind, domainId: domain.id } };
  if (domain.aliasOfDomainId) {
    if (viaDomainAlias) return null; // aliases never chain
    const target = await db.query.domains.findFirst({ where: and(eq(schema.domains.id, domain.aliasOfDomainId), eq(schema.domains.orgId, domain.orgId)) });
    return target ? resolveAddress(`${addr.slice(0, addr.lastIndexOf("@"))}@${target.name}`, true) : null;
  }
  if (domain.catchAllMailboxId) {
    const target = await db.query.mailboxes.findFirst({ where: and(eq(schema.mailboxes.id, domain.catchAllMailboxId), eq(schema.mailboxes.orgId, domain.orgId), isNull(schema.mailboxes.disabledAt)) });
    if (target) return { mailboxIds: [target.id] };
  }
  return null;
}

/** The mailbox owner's time zone (for filters on when mail arrives). */
async function ownerTimeZone(tx: Tx, mailboxId: string): Promise<string> {
  const owner = await tx.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
  return (await regionFor(owner?.userId)).timeZone;
}

/** Find the mailbox that owns an address (primary address or alias). */
async function mailboxForAddress(address: string) {
  const db = getDb();
  const addr = normalizeEmail(address);
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, addr) });
  if (mb) return mb;
  const alias = await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, addr) });
  if (alias) return db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, alias.mailboxId) });
  // name@alias-domain is name@target (verified alias domains only, no chains).
  const domain = await db.query.domains.findFirst({ where: eq(schema.domains.name, domainOf(addr)) });
  if (!domain?.verifiedAt || !domain.aliasOfDomainId) return undefined;
  const target = await db.query.domains.findFirst({ where: and(eq(schema.domains.id, domain.aliasOfDomainId), eq(schema.domains.orgId, domain.orgId)) });
  if (!target || target.aliasOfDomainId) return undefined;
  const real = `${addr.slice(0, addr.lastIndexOf("@"))}@${target.name}`;
  const realBox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, real) });
  if (realBox) return realBox;
  const realAlias = await db.query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, real) });
  return realAlias ? db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, realAlias.mailboxId) }) : undefined;
}

/**
 * Group posting policy. Anything stricter than "public" needs an
 * authenticated internal sender: mail from the internet that merely claims
 * an internal From address is refused.
 */
export async function groupAllowsSender(group: Pick<GroupTarget, "id" | "orgId" | "access">, sender: string, trustedLocal: boolean): Promise<boolean> {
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

/** SPF / DKIM / DMARC / ARC through mailauth. `resolver` replaces DNS (tests). */
export const createMailauthAuthenticator = (opts: { resolver?: (name: string, rr: string) => Promise<unknown> } = {}): Authenticator => async (raw, env) => {
  const { authenticate } = await import("mailauth");
  const res = (await authenticate(raw, {
    ip: env.remoteIp, helo: env.heloHost, sender: env.mailFrom, mta: process.env.SMTP_HOSTNAME || "mx.localhost",
    ...(opts.resolver ? { resolver: opts.resolver } : {}),
  } as Parameters<typeof authenticate>[1])) as unknown as {
    spf?: { status?: { result?: string } } | false;
    dkim?: { results?: { status?: { result?: string } }[] };
    dmarc?: { status?: { result?: string }; policy?: string; policyDomain?: string; domain?: string } | false;
    headers?: string;
  };
  const dkimResults = res.dkim?.results ?? [];
  return {
    spf: res.spf ? res.spf.status?.result : undefined,
    dkim: dkimResults.some((r) => r.status?.result === "pass") ? "pass" : dkimResults.length ? dkimResults[0]?.status?.result : "none",
    dmarc: res.dmarc ? res.dmarc.status?.result : undefined,
    dmarcPolicy: res.dmarc ? res.dmarc.policy : undefined,
    dmarcDomain: res.dmarc ? res.dmarc.policyDomain ?? res.dmarc.domain : undefined,
    arc: arcFromMailauth((res as { arc?: unknown }).arc),
    header: res.headers,
  };
};

export const mailauthAuthenticator: Authenticator = createMailauthAuthenticator();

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

/** The organization's spam settings; a threshold set on one of the recipient's groups replaces the organization's (the lowest, if several). */
async function spamPolicyFor<T extends { threshold: number }>(mailboxId: string, settings: T): Promise<T> {
  const t = await groupSpamThreshold(mailboxId);
  return t === null ? settings : { ...settings, threshold: t };
}

/** The people (and their organizations) a message is delivered to: whose S/MIME keys may open it. */
async function smimeRecipients(envelope: Envelope, opts: IngestOptions): Promise<{ userIds: string[]; orgIds: string[] }> {
  const mailboxIds = new Set<string>();
  if (opts.importMailboxId) mailboxIds.add(opts.importMailboxId);
  else for (const rcpt of envelope.rcptTo) for (const id of (await resolveRecipient(rcpt))?.mailboxIds ?? []) mailboxIds.add(id);
  if (!mailboxIds.size) return { userIds: [], orgIds: [] };
  const rows = await getDb().select({ userId: schema.mailboxAccess.userId, orgId: schema.mailboxes.orgId }).from(schema.mailboxAccess)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailboxAccess.mailboxId))
    .where(and(inArray(schema.mailboxAccess.mailboxId, [...mailboxIds]), eq(schema.mailboxAccess.permission, "owner")));
  const userIds = [...new Set(rows.map((r) => r.userId))];
  // Only one person's keys may open a message: with several owners (a group address) nobody's are used, so one
  // recipient can never read what was encrypted for another.
  return { userIds: userIds.length === 1 ? userIds : [], orgIds: [...new Set(rows.map((r) => r.orgId))] };
}

/**
 * Whether an ingest failure is about our side being unreachable (scanner or database connection down)
 * rather than the message itself. Importers (account sync, migration) retry such a message later instead
 * of skipping it for good; anything else (a message we can't store) is skipped so it can't block the rest.
 * Failures that one particular message can cause (clamd's error reply about an attachment, a statement
 * timeout while storing it) are not transient: retrying would hit them again.
 *
 * drizzle wraps a failed query in DrizzleQueryError (no code, message "Failed query: …") with the pg error
 * in `.cause`, so the whole cause chain is checked, not just the outer error.
 */
export function isTransientIngestError(e: unknown): boolean {
  let cur: unknown = e;
  // Bounded: a cause chain is a few levels deep; a cycle must not loop forever.
  for (let depth = 0; depth < 8 && cur != null; depth++) {
    if (cur instanceof ScannerUnavailableError) {
      // clamd answered with an error for this file: about the file, not the scanner. A timeout ("no reply
      // within") is not: the socket timeout also covers connecting, so an unreachable or stalled clamd looks
      // the same. It counts as transient; a file that really hangs clamd is given up on after
      // MAX_MESSAGE_ATTEMPTS runs (importers count an attempt only when the scanner answers a probe), or after
      // MAX_UNCOUNTED_ATTEMPTS when it takes clamd down with it (see importFailureKind).
      return !/unexpected reply/i.test(cur.message);
    }
    const err = cur as { code?: unknown; message?: unknown; query?: unknown; cause?: unknown };
    const code = typeof err.code === "string" ? err.code : "";
    // Postgres: connection (08), serialization failure / deadlock (40001, 40P01), resources (53), server
    // shutting down (57P0x), system error (58). Not 57014 (statement timeout): one huge message causes that.
    if (/^(08[0-9A-Z]{3}|40001|40P01|53[0-9A-Z]{3}|57P0[0-9]|58[0-9A-Z]{3})$/.test(code)) return true;
    if (/^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENOSPC|EMFILE|EBUSY)$/.test(code)) return true;
    // A DrizzleQueryError's message carries the query and its parameters (the message's own text), which must
    // not decide this: only the driver's own messages are matched.
    const message = typeof err.message === "string" && typeof err.query !== "string" ? err.message : "";
    if (/Connection terminated|connection.*(closed|ended|refused)|timeout exceeded when trying to connect/i.test(message)) return true;
    if (typeof cur !== "object" || !("cause" in cur) || err.cause === cur) break;
    cur = err.cause;
  }
  return false;
}

/**
 * Right after a transient ingest failure: whether our side is working (database answers `select 1`, the blob
 * store takes and removes a tiny file, and the virus scanner, if configured, scans one). Importers count the
 * failure against the message only when it is, so an outage (database down, disk full, clamd unreachable or
 * stalled) never uses up a message's MAX_MESSAGE_ATTEMPTS and gets good mail skipped for good; a message that
 * fails while everything else works (e.g. an attachment that hangs clamd) still is given up on after the cap.
 */
export async function importInfrastructureWorking(): Promise<boolean> {
  try {
    await getDb().execute(sql`select 1`);
    // Unique content, so this really writes a file (an existing blob would only be touched); nothing references it.
    const { key } = await blobStore().put(Buffer.from(`relaymail health probe ${Date.now()} ${Math.random()}\r\n`));
    await blobStore().delete(key);
    await scanFile(Buffer.from("relaymail health probe\r\n"));
    return true;
  } catch {
    return false;
  }
}

/** The error and its causes (bounded: a cause chain is a few levels deep, and a cycle must not loop forever). */
function causeChain(e: unknown): { code: string; message: string }[] {
  const out: { code: string; message: string }[] = [];
  let cur: unknown = e;
  for (let depth = 0; depth < 8 && cur != null; depth++) {
    const err = cur as { code?: unknown; message?: unknown; query?: unknown; cause?: unknown };
    // A DrizzleQueryError's message carries the query's parameters (the message's own text): not matched.
    out.push({ code: typeof err.code === "string" ? err.code : "", message: typeof err.message === "string" && typeof err.query !== "string" ? err.message : "" });
    if (typeof cur !== "object" || !("cause" in cur) || err.cause === cur) break;
    cur = err.cause;
  }
  return out;
}

/** Our own disk is full or we ran out of file handles: about the server, never about one message. */
function isLocalResourceError(e: unknown): boolean {
  return causeChain(e).some((c) => /^(ENOSPC|EMFILE|ENFILE)$/.test(c.code) || /\b(ENOSPC|EMFILE|ENFILE)\b/.test(c.message));
}

/** We couldn't even reach the scanner or database: it was already down, so the message never got to it. */
function couldNotConnect(e: unknown): boolean {
  return causeChain(e).some((c) => /^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND)$/.test(c.code)
    || /\b(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND)\b|timeout exceeded when trying to connect/i.test(c.message));
}

/** After any failure of an import job: whether it is an outage on our side (transient, and our side isn't working). */
export async function importOutage(e: unknown): Promise<boolean> {
  return isTransientIngestError(e) && (isLocalResourceError(e) || !(await importInfrastructureWorking()));
}

/**
 * After a transient ingest failure: how importers record it against the message.
 * - "counted": the rest of our side works, so the message itself is the likely cause (MAX_MESSAGE_ATTEMPTS).
 * - "uncounted": our side isn't working right now, but the message reached it (e.g. clamd dropped the connection
 *   while scanning it and is restarting): possibly a file that crashes clamd, so these are tallied separately
 *   (MAX_UNCOUNTED_ATTEMPTS) and the message is given up on eventually instead of being retried forever.
 * - null: a plain outage (disk full, out of file handles, scanner or database unreachable): nothing is counted.
 */
export async function importFailureKind(e: unknown): Promise<"counted" | "uncounted" | null> {
  if (isLocalResourceError(e)) return null;
  if (await importInfrastructureWorking()) return "counted";
  return couldNotConnect(e) ? null : "uncounted";
}

/**
 * How many runs in a row importers retry the same message after transient failures before giving up on it
 * (logged and counted as skipped), so one message that keeps failing can't stop an import for good.
 */
export const MAX_MESSAGE_ATTEMPTS = 3;
/** The same, for failures while our side wasn't working but the message did reach it (see importFailureKind). */
export const MAX_UNCOUNTED_ATTEMPTS = 12;

/** A message's failure record (`count`: "counted" failures, `tries`: "uncounted" ones), after one more failure. */
export function nextImportFailure(same: { count?: number; tries?: number } | null, kind: "counted" | "uncounted"): { count: number; tries: number } {
  return { count: (same?.count ?? 0) + (kind === "counted" ? 1 : 0), tries: (same?.tries ?? 0) + (kind === "uncounted" ? 1 : 0) };
}

/** Whether importers give up on a message with this failure record. */
export function importGivenUp(f: { count?: number; tries?: number } | null | undefined): boolean {
  return Boolean(f) && ((f!.count ?? 0) >= MAX_MESSAGE_ATTEMPTS || (f!.tries ?? 0) >= MAX_UNCOUNTED_ATTEMPTS);
}

/** Thrown inside a delivery's transaction when the mailbox turns out to be full: rolls it back. */
class OverQuota extends Error {}

/** Headers read later (automatic replies, forwarding loops, smart views) are always kept, however many come before them. */
const KEPT_HEADERS = new Set(["return-path", "auto-submitted", "list-id", "list-unsubscribe", "list-unsubscribe-post", "list-post", "feedback-id", "precedence", "x-auto-response-suppress", LOOP_HEADER]);
const MAX_STORED_HEADERS = 200;

/**
 * The headers stored with a message (the first 200, plus the ones automatic replies and forwarding check, which can
 * come after a long Received chain). `mailFrom`: the envelope sender of mail arriving now, recorded as Return-Path
 * (RFC 5321 4.4), replacing any the message brought; null for imports, which keep theirs.
 */
export function storedHeaders(lines: readonly { key: string; line: string }[], mailFrom: string | null): [string, string][] {
  const own = mailFrom === null ? lines : lines.filter((h) => h.key.toLowerCase() !== "return-path");
  const kept = own.filter((h, i) => i >= MAX_STORED_HEADERS && KEPT_HEADERS.has(h.key.toLowerCase())).slice(0, 50);
  const out: [string, string][] = [...own.slice(0, MAX_STORED_HEADERS), ...kept].map((h) => [h.key, h.line.slice(0, 4000)]);
  if (mailFrom !== null) out.unshift(["return-path", `Return-Path: <${mailFrom.replace(/[\r\n<>]/g, "")}>`]);
  return out;
}

/** A bounce or other delivery report (RFC 3464 / 6522 multipart/report). */
function isDeliveryReport(headers: Map<string, string>): boolean {
  return /^content-type:\s*multipart\/report\b/i.test(headers.get("content-type") ?? "");
}

export async function ingestRaw(raw: Buffer, envelope: Envelope, opts: IngestOptions = {}): Promise<RecipientResult[]> {
  // Our trace header on top (services/smtp-inbound), with the content's identity taken without it first.
  if (opts.received) {
    const contentKey = createHash("sha256").update(raw).digest("hex");
    const head = raw.subarray(0, 2000).toString("latin1");
    const eol = /\r\n/.test(head) || !/\n/.test(head) ? "\r\n" : "\n";
    raw = Buffer.concat([Buffer.from(`${opts.received.replace(/\r?\n(?![ \t])/g, " ")}${eol}`, "latin1"), raw]);
    opts = { ...opts, received: undefined, contentKey };
  }
  // S/MIME (mail/smime.ts): decrypt with the recipients' keys and check signatures, then parse the inner message.
  // The original bytes are what is stored (raw blob) and what mail apps get.
  let smimeStatus: SmimeStatus | null = null;
  let parseRaw = raw;
  // Who the message is for (S/MIME, OpenPGP, Autocrypt): resolved once per message, not once per use.
  let recipientsMemo: ReturnType<typeof smimeRecipients> | null = null;
  const recipientsOnce = () => (recipientsMemo ??= smimeRecipients(envelope, opts));
  // Each recipient's copy is decrypted with that recipient's keys alone: adding yourself to the envelope of
  // mail encrypted for someone else must not hand you the plaintext.
  if ((looksLikeSmime(raw) || looksLikePgp(raw)) && !opts.importMailboxId && envelope.rcptTo.length > 1) {
    const out: RecipientResult[] = [];
    // The per-recipient deliveries don't journal: the message is journaled once below, with every recipient.
    for (const rcpt of envelope.rcptTo) out.push(...await ingestRaw(raw, { ...envelope, rcptTo: [rcpt] }, { ...opts, skipJournal: true }));
    if (!opts.trustedLocal && !opts.importToFolderId && !opts.skipJournal) {
      const end = raw.indexOf("\r\n\r\n");
      const head = await simpleParser(end >= 0 ? raw.subarray(0, end + 4) : raw, { skipImageLinks: true, skipTextToHtml: true }).catch(() => null);
      await journalReceived(raw, out, { sender: envelope.mailFrom || (head?.from?.value[0]?.address ?? ""), subject: head?.subject ?? "", messageId: head?.messageId ?? null,
        ...(head?.messageId ? {} : { onceKey: opts.contentKey }) })
        .catch((e: unknown) => console.error("[journal] couldn't queue a report", e));
    }
    return out;
  }
  if (looksLikeSmime(raw)) {
    const r = await unwrapIncoming(raw, await recipientsOnce()).catch((e: unknown) => { console.error("[smime] unwrapping failed", e); return null; });
    if (r) { parseRaw = r.parseRaw; smimeStatus = r.status; }
  }
  // Sender authentication first: an Autocrypt key is collected (and so known to check this message's signature)
  // only when the From passed DMARC.
  const auth: AuthResults = opts.trustedLocal || opts.importToFolderId
    ? {}
    : await (opts.authenticator ?? mailauthAuthenticator)(raw, envelope).catch((e: unknown) => {
      // Not a verdict on the message (mailauth reports DNS trouble as temperror itself): logged, so a check that keeps
      // failing (and so isn't enforcing DMARC) is noticed.
      console.error("[auth] sender authentication failed; delivering without SPF / DKIM / DMARC results", e);
      return {};
    });
  // Autocrypt (mail/pgp.ts): the sender's OpenPGP key, kept when the From passed DMARC.
  if (!opts.importToFolderId) await collectAutocrypt(raw, (await recipientsOnce()).orgIds, auth.dmarc === "pass").catch(() => undefined);
  // OpenPGP (mail/pgp.ts): the same, for PGP/MIME and inline PGP.
  let pgpStatus: PgpStatus | null = null;
  let pgpConsumed: string[] = [];
  if (!smimeStatus && looksLikePgp(raw)) {
    const r = await unwrapIncomingPgp(raw, await recipientsOnce()).catch((e: unknown) => { console.error("[pgp] unwrapping failed", e); return null; });
    if (r) { parseRaw = r.parseRaw; pgpStatus = r.status; pgpConsumed = r.consumed; }
  }
  const parsed = await simpleParser(parseRaw, { skipImageLinks: true, skipTextToHtml: true });
  // The signature / encrypted-message parts aren't attachments for the reader.
  if (smimeStatus) parsed.attachments = parsed.attachments.filter((a) => !/^application\/(x-)?pkcs7-(signature|mime)$/i.test(a.contentType ?? ""));
  // OpenPGP: only the parts used up while unwrapping (version, encrypted data, detached signature) are left out;
  // a key or signature file someone attached on purpose stays an attachment.
  if (pgpConsumed.length) {
    const gone = new Set(pgpConsumed.map((s) => s.trim()).filter(Boolean));
    parsed.attachments = parsed.attachments.filter((a) => !gone.has(a.content.toString("latin1").trim()));
  }
  const rawBlob = await blobStore().put(raw);
  // What the message is, for recognising it when handled again: the content without our trace header.
  const contentKey = opts.contentKey ?? rawBlob.key;

  // Malware scan, once per message. Throws ScannerUnavailableError when the scanner is configured but down:
  // the SMTP service answers 451 (sender retries) and jobs retry, so nothing is delivered unscanned.
  const verdicts: (ScanVerdict | null)[] = [];
  for (const a of parsed.attachments) verdicts.push(await scanFile(a.content));
  const infected = verdicts.find((v): v is Extract<ScanVerdict, { status: "infected" }> => v?.status === "infected");

  // Attachments are stored once (content-addressed) and referenced per mailbox.
  const storedAttachments = await Promise.all(parsed.attachments.map(async (a, i) => {
    const { key } = await blobStore().put(a.content);
    return {
      filename: (a.filename ?? "attachment").slice(0, 255), contentType: a.contentType || "application/octet-stream",
      sizeBytes: a.size ?? a.content.length, blobKey: key, contentId: a.cid ?? null,
      isInline: a.contentDisposition === "inline" && Boolean(a.cid),
      scanStatus: (verdicts[i]?.status ?? "unscanned") as ScanStatus,
      // Read while the sending server waits (SMTP DATA): a PDF gets a short budget here; what's left unread is not
      // retried (backfill only takes attachments never read).
      // Not read to the end in that time: left unread (null), so the hourly backfill reads it in full later
      // (search, and content rules on forwards, which read the rest then: policy.ts).
      textContent: verdicts[i]?.status === "infected" ? null : await readAttachmentText(a.content, a.contentType || "", a.filename ?? "", { pdfBudgetMs: opts.importToFolderId ? undefined : 5_000 })
        .then((r) => (r.complete ? r.text : null)),
    };
  }));

  const text = parsed.text ?? (parsed.html ? htmlToText(parsed.html) : "");
  const from = addrs(parsed.from)[0] ?? { address: normalizeEmail(envelope.mailFrom || "unknown@invalid") };
  const to = addrs(parsed.to), cc = addrs(parsed.cc), replyTo = addrs(parsed.replyTo);
  const messageIdHeader = normalizeMessageId(parsed.messageId);
  const references = parseReferencesHeader(parsed.references as string | string[] | undefined);
  const inReplyTo = normalizeMessageId(parsed.inReplyTo);
  const headerPairs = storedHeaders(parsed.headerLines, opts.importToFolderId ? null : envelope.mailFrom ?? "");
  const headerMap = new Map(parsed.headerLines.map((h) => [h.key.toLowerCase(), h.line]));
  // Smart views (smart-views.ts): newsletter / notification, decided from the headers once per message.
  // Calendar invitations / replies (a text/calendar part) never are.
  // The subject as parsed (RFC 2047 decoded): the raw header may be encoded, or past the headers kept.
  const smartCategory = classifyMessage(headerPairs, from.address, { subject: parsed.subject ?? "", calendar: storedAttachments.some((a) => /^(text\/calendar|application\/ics)/i.test(a.contentType) || /\.ics$/i.test(a.filename)) });
  const smartListDomain = listPostDomain(headerPairs);
  const subject = (parsed.subject ?? "").slice(0, 998);
  // The message for side effects that must happen once (stream post, held copy, relay): by its Message-ID with its
  // sender when it has one (a copy through a backup MX differs in its trace headers), else by its content.
  const onceId = messageIdHeader ? `${messageIdHeader}|${from.address.toLowerCase()}` : contentKey;
  // A sender's verified envelope domain: it may be told about a recipient that couldn't take the message.
  const senderVerified = auth.spf === "pass" && Boolean(envelope.mailFrom);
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
  // Going round in a loop (each pass adds a Received line): refused, so it stops here.
  if (!opts.trustedLocal && parsed.headerLines.filter((h) => h.key.toLowerCase() === "received").length > MAX_RECEIVED) {
    return envelope.rcptTo.map((address) => ({ address, status: "rejected" as const, reason: "554 5.4.6 Too many hops: the message is going round in a loop" }));
  }
  const seen = new Set<string>();
  for (const rcpt of envelope.rcptTo) {
    const target = await resolveRecipient(rcpt);
    if (!target) { results.push({ address: rcpt, status: "unknown" }); continue; }
    // A Streams group's posting address: the message becomes a post by the (proven) member who sent it.
    if (target.stream) {
      if (opts.importToFolderId) { results.push({ address: rcpt, status: "unknown" }); continue; }
      if (seen.has(`stream:${target.stream.groupId}`)) continue;
      seen.add(`stream:${target.stream.groupId}`);
      if (infected) { results.push({ address: rcpt, status: "rejected", reason: `550 5.7.1 Message rejected: it contains a virus (${infected.signature})` }); continue; }
      const senderBox = await mailboxForAddress(from.address);
      const ownBox = senderBox && !senderBox.disabledAt && senderBox.orgId === target.stream.orgId ? senderBox.id : null;
      const { postFromMail } = await import("../apps/stream-email");
      // Posted once: the same message sent again (an SMTP retry) doesn't post twice. The claim commits with the post.
      const r = await postFromMail(target.stream.groupId, parsed, ownBox, Boolean(opts.trustedLocal) || auth.dmarc === "pass", `stream:${target.stream.groupId}:${onceId}`);
      results.push(r.ok ? { address: rcpt, status: "delivered" } : !r.ok && r.duplicate ? { address: rcpt, status: "duplicate" } : { address: rcpt, status: "rejected", reason: r.reason });
      continue;
    }
    // DMARC / TLS reports: stored for the admin console, not delivered to a mailbox. Never refused (that
    // would only make the reporter retry); anything that isn't a report for the domain is dropped.
    if (target.reports) {
      if (opts.importToFolderId) { results.push({ address: rcpt, status: "unknown" }); continue; }
      if (seen.has(`reports:${target.reports.kind}:${target.reports.domainId}`)) continue;
      seen.add(`reports:${target.reports.kind}:${target.reports.domainId}`);
      const once = `report:${target.reports.kind}:${target.reports.domainId}:${onceId}`;
      if (!infected && await claimOnce(once)) {
        await ingestReportMail(target.reports.kind, target.reports.domainId, parsed)
          .catch(async (e: unknown) => { console.error("[reports] storing a report failed", e); await releaseOnce(once).catch(() => undefined); });
      }
      results.push({ address: rcpt, status: "delivered" });
      continue;
    }
    // A bounce or delivery report sent to a group (e.g. from an outside member's server, about a copy relayed to them):
    // accepted and dropped. Shown to every member and relayed again it would bounce again, round and round.
    if (target.group && !envelope.mailFrom && !opts.trustedLocal && !opts.importToFolderId && isDeliveryReport(headerMap)) {
      console.warn(`[group] dropped a delivery report sent to ${target.group.address}`);
      results.push({ address: rcpt, status: "delivered" });
      continue;
    }
    const approved = Boolean(target.group && opts.approvedGroupId === target.group.id);
    if (target.group && !approved && !(await groupAllowsSender(target.group, from.address, Boolean(opts.trustedLocal)))) {
      results.push({ address: rcpt, status: "rejected", reason: "550 5.7.1 You are not allowed to send messages to this group" });
      if (!opts.importToFolderId) await recordStat(target.group.orgId, null, "rejected");
      continue;
    }
    // Moderated group: anyone but a moderator waits for approval (accepted, then held).
    if (target.group?.moderated && !approved && !opts.importToFolderId
      && !(await groupAllowsSender({ ...target.group, access: "moderators" }, from.address, Boolean(opts.trustedLocal)))) {
      // Held once: the same message sent again (an SMTP retry) isn't held a second time. The claim and the held copy
      // commit together, so a crash between them can't leave one without the other.
      const group = target.group;
      await getDb().transaction(async (tx) => {
        if (await claimOnce(`hold:${group.id}:${onceId}`, tx)) {
          await holdForGroup(group, rawBlob.key, { mailFrom: envelope.mailFrom || null, from: from.address, subject: parsed.subject ?? "", snippet: makeSnippet(parsed.text ?? "") }, tx);
        }
      });
      results.push({ address: rcpt, status: "quarantined", reason: "held for the group's moderators" });
      continue;
    }
    for (const mailboxId of target.mailboxIds) {
      if (seen.has(mailboxId)) continue; // alias + primary address, or a group plus a member, in one envelope → one copy
      seen.add(mailboxId);
      const r = await deliverToMailbox(mailboxId, rcpt);
      if (target.group) r.viaGroup = true;
      results.push(r);
      if (!opts.importToFolderId && !r.repeat) await countResult(mailboxId, r.status);
    }
    // Outside members get it relayed (never back to the sender), once per message (the claim, which commits together
    // with the queued relay), not for mail without a sender (bounces, some automatic replies), and not for a copy this
    // group relayed itself coming back (an outside member forwarding to the group, or a list that contains it): that
    // would go round forever. Whether members here already had it doesn't matter: they may have got it another way.
    if (target.group && target.external?.length && !opts.importToFolderId && envelope.mailFrom
      && !relayedBy(parsed.headerLines, target.group.address, messageIdHeader)) {
      const group = target.group;
      const to = target.external.filter((e) => e !== from.address.toLowerCase());
      const seal = { auth: Object.fromEntries(Object.entries({ spf: auth.spf, dkim: auth.dkim, dmarc: auth.dmarc, arc: auth.arc?.result }).filter(([, v]) => v)) as Record<string, string>, mailFrom: envelope.mailFrom || null, headerFrom: from.address };
      await getDb().transaction(async (tx) => {
        if (await claimOnce(`relay:${group.id}:${onceId}`, tx)) await queueRelay(group.address, rawBlob.key, to, seal, tx);
      });
    }
    // The group's archive keeps a copy (marked read; not counted, not part of the SMTP answer).
    const archiveId = target.group?.archiveMailboxId;
    if (archiveId && !opts.importToFolderId && !seen.has(archiveId)) {
      seen.add(archiveId);
      const r = await deliverToMailbox(archiveId, rcpt).catch((e: unknown) => { console.error("[group archive] copy failed", e); return null; });
      if (r?.messageId) await getDb().update(schema.messages).set({ isRead: true }).where(eq(schema.messages.id, r.messageId));
    }
  }
  // Journaling (mail/journal.ts): mail from outside, once per organization. Local delivery of mail sent here
  // (trustedLocal: web sending, mail apps, system mail) was journaled when it was sent; imports aren't new mail.
  // Journal reports are delivered as trusted local mail, so they never come through here; a header claiming to be
  // a report counts only with the server's keyed marker (journal.ts isReport).
  if (!opts.trustedLocal && !opts.importToFolderId && !opts.skipJournal) {
    await journalReceived(raw, results, { sender: envelope.mailFrom || (parsed.from?.value[0]?.address ?? ""), subject: parsed.subject ?? "", messageId: parsed.messageId ?? null,
      ...(parsed.messageId ? {} : { onceKey: contentKey }) })
      .catch((e: unknown) => console.error("[journal] couldn't queue a report", e));
  }
  // Admin console → Mail log (mail-log.ts): each recipient's outcome, for mail from outside (not local deliveries or imports).
  if (!opts.trustedLocal && !opts.importToFolderId) {
    await recordInbound({ envelope, from: from.address, subject, messageIdHeader, rawKey: rawBlob.key, results,
      auth: { spf: auth.spf, dkim: auth.dkim, dmarc: auth.dmarc, dmarcPolicy: auth.dmarcPolicy, arc: auth.arc?.result },
      released: opts.bypassSpam ? "quarantine" : opts.approvedGroupId ? "moderator" : undefined });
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

  /**
   * The organization's mail rules (org-mail-rules.ts) for one recipient: refuse, hold, deliver elsewhere, or deliver
   * here with tags / headers / compliance copies. null: no rule applies (delivered as usual). Not for imports, mail
   * released from quarantine, or the organization's own mail (its outgoing rules applied when it was sent).
   */
  async function applyInboundRules(mailboxId: string, rcpt: string): Promise<RecipientResult | null> {
    const box = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } });
    if (!box) return null;
    if (opts.trustedLocal && (await domainsFor(box.orgId)).has(domainOf(from.address))) return null;
    const m: RuleMessage = { senders: [...new Set([from.address, envelope.mailFrom ?? ""].filter(Boolean).map((a) => a.toLowerCase()))], recipients: [rcpt.toLowerCase()], subject };
    const o = await mailRuleOutcome(box.orgId, "inbound", m).catch((e: unknown) => { console.error("[mail rules] couldn't read the rules; delivering as usual", e); return null; });
    if (!o) return null;
    await auditMatches(box.orgId, "inbound", o, m);
    if (o.reject) return { address: rcpt, mailboxId, status: "rejected", reason: `550 5.7.1 ${o.reject.message}` };
    if (o.quarantine) {
      await quarantineByRule(o.quarantine, { orgId: box.orgId, mailboxId, onceId, rawBlobKey: rawBlob.key, mailFrom: envelope.mailFrom || null, fromAddress: from.address, fromName: from.name ?? null,
        subject, snippet: makeSnippet(text), remoteIp: envelope.remoteIp ?? null, sizeBytes: raw.length });
      return { address: rcpt, mailboxId, status: "quarantined", reason: `held by the mail rule ${o.quarantine.name}` };
    }
    let r: RecipientResult | null = null;
    if (o.redirect) {
      const target = await resolveRecipient(o.redirect.address);
      for (const id of target?.mailboxIds ?? []) { const one = await deliverToMailbox(id, rcpt, true); r ??= { ...one, address: rcpt }; }
      if (!r) console.warn(`[mail rules] ${o.redirect.rule.name}: ${o.redirect.address} isn't a mailbox here; delivered to the original recipient`);
    }
    r ??= await deliverToMailbox(mailboxId, rcpt, true);
    if (r.messageId && r.mailboxId && (o.tags.length || o.headers.length)) {
      await applyTagsAndHeaders(r.mailboxId, r.messageId, o.tags, o.headers).catch((e: unknown) => console.error("[mail rules] couldn't tag the message", e));
    }
    // One compliance copy per message and address, however many recipients matched.
    if (o.bcc.length && (r.status === "delivered" || r.status === "spam")) {
      const fresh: string[] = [];
      for (const a of o.bcc) if (await claimOnce(`rulecopy:${box.orgId}:${onceId}:${a}`)) fresh.push(a);
      await queueRuleCopies(box.orgId, rawBlob.key, fresh).catch((e: unknown) => console.error("[mail rules] couldn't queue a compliance copy", e));
    }
    return r;
  }

  async function deliverToMailbox(mailboxId: string, rcpt: string, skipRules = false): Promise<RecipientResult> {
    if (!skipRules && !opts.importToFolderId && !opts.bypassSpam) {
      const ruled = await applyInboundRules(mailboxId, rcpt);
      if (ruled) return ruled;
    }
    const db = getDb();
    // Everything read from other tables is read before the transaction: inside it, its connection is held (with the
    // lock below), and waiting there for a second one from the pool could use up the pool when many messages arrive
    // at once (each holding one connection, waiting for another).
    const box = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { id: true, orgId: true, address: true } });
    if (!box) return { address: rcpt, status: "unknown" };
    const importOnly = Boolean(opts.importToFolderId && !opts.importRules);
    const scoring = !importOnly && !opts.bypassSpam;
    const [policy, internalDomains, mailboxAddresses, org, learned] = await Promise.all([
      opts.importToFolderId ? null : policyForMailbox(mailboxId),
      opts.trustedLocal ? domainsFor(box.orgId) : null,
      mailboxAddressSet(box),
      scoring ? spamFor(box.orgId) : null,
      scoring ? spamProbability(box.orgId, tokenize({ subject, text, html: parsed.html || null, from: from.address })).catch(() => null) : null,
    ]);
    const spamPolicy = org ? await spamPolicyFor(mailboxId, org.settings) : null;
    // Content claims (mail_once) for mail without a Message-ID: recognised by its content, not by a scan of the mailbox.
    const contentClaim = !messageIdHeader && !opts.importToFolderId ? `delivered:${mailboxId}:${contentKey}` : null;
    let detected = false;
    const outcome = await db.transaction(async (tx) => {
      const mailbox = await tx.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
      if (!mailbox) return { status: "unknown" as const };

      // Two deliveries of the same message at once (an SMTP retry while the first is still being processed, or the
      // immediate local delivery and its safety-net job) wait for each other here, so the second sees the first's copy.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${mailboxId}), hashtext(${messageIdHeader ?? contentKey}))`);
      // Imports dedupe per folder (the same message may legitimately sit in two source folders); deliveries per mailbox.
      // The same Message-ID from the same sender is the same message (a different sender's mail claiming an earlier
      // Message-ID isn't hidden as a "duplicate"). Without a Message-ID: the same content (a claim recorded with the
      // delivery; imports compare the stored bytes within the folder).
      if (contentClaim) {
        if (await claimedOnce(contentClaim, tx)) return { status: "duplicate" as const };
      } else {
        const scope = opts.importToFolderId ? eq(schema.messages.folderId, opts.importToFolderId) : eq(schema.messages.direction, "inbound");
        const dupe = await tx.select({ id: schema.messages.id }).from(schema.messages)
          .where(and(eq(schema.messages.mailboxId, mailboxId), scope, messageIdHeader
            ? and(eq(schema.messages.messageIdHeader, messageIdHeader), eq(schema.messages.fromAddress, from.address))
            : and(isNull(schema.messages.messageIdHeader), eq(schema.messages.rawBlobKey, rawBlob.key))))
          .limit(1);
        if (dupe[0]) return { status: "duplicate" as const, messageId: dupe[0].id };
      }
      if (mailbox.usedBytes + raw.length > mailbox.quotaBytes) return { status: "over_quota" as const };

      // Infected mail is refused for every recipient, even released quarantine. Imports (external accounts,
      // migration, IMAP APPEND) keep the message; the infected attachment is marked and can't be downloaded.
      // (The detection is logged after the transaction, on its own connection.)
      if (infected) detected = true;
      if (infected && !opts.importToFolderId) {
        return { status: "rejected" as const, reason: `550 5.7.1 Message rejected: it contains a virus (${infected.signature})` };
      }

      // Organization mail policy: who this mailbox may receive from, and blocked file types.
      if (policy) {
        const { rules } = policy;
        const internalSender = Boolean(internalDomains?.has(domainOf(from.address)));
        if (!internalSender && !addressInScope(rules.receiving, from.address, new Set())) {
          return { status: "rejected" as const, reason: "550 5.7.1 The recipient's organization does not accept mail from this sender" };
        }
        const bad = blockedFile(rules, storedAttachments.map((a) => a.filename));
        if (bad) return { status: "rejected" as const, reason: `552 5.7.1 The recipient's organization does not accept this type of file: ${bad}` };
      }

      let folderId: string;
      let spamScore: number | null = null;
      let isSpam = false;
      let arcOverride: string | undefined;
      let plan: RulePlan = emptyPlan();

      const importRules = Boolean(opts.importToFolderId && opts.importRules);
      if (opts.importToFolderId && !importRules) {
        folderId = opts.importToFolderId;
      } else {
        if (org && spamPolicy) {
          const sender = from.address;
          const orgBlocked = listMatch(org.block, sender, envelope.remoteIp) || (envelope.mailFrom && listMatch(org.block, envelope.mailFrom));
          if (orgBlocked && !importRules) {
            return { status: "rejected" as const, reason: "550 5.7.1 Sender blocked by the recipient's organization" };
          }
          const lists = await loadSenderLists(tx, mailboxId);
          const verdict = await classifier.classify({
            from: sender, subject, text, html: parsed.html || null, headers: headerMap, auth,
            recipientCount: to.length + cc.length, lists, policy: spamPolicy,
            orgAllowed: Boolean(listMatch(org.allow.filter((e) => e.kind !== "ip"), sender)),
            orgAllowedByIp: Boolean(envelope.remoteIp && listMatch(org.allow.filter((e) => e.kind === "ip"), "", envelope.remoteIp)), learned: scoreFor(learned),
          });
          if (importRules) {
            isSpam = Boolean(orgBlocked) || verdict.action !== "deliver";
            spamScore = verdict.score;
          } else if (verdict.action === "reject") return { status: "rejected" as const, reason: verdict.smtpReason ?? "550 5.7.1 Message rejected as spam" };
          else if (verdict.action === "quarantine") {
            // Once per message: an SMTP resend (after a temporary failure for another recipient) isn't held twice.
            if (!(await claimOnce(`quarantine:${mailboxId}:${onceId}`, tx))) return { status: "quarantined" as const, repeat: true };
            await tx.insert(schema.quarantinedMessages).values({
              orgId: mailbox.orgId, mailboxId, rawBlobKey: rawBlob.key, mailFrom: envelope.mailFrom || null, fromAddress: sender, fromName: from.name ?? null,
              subject, snippet: makeSnippet(text), reason: verdict.reasons.join("; ").slice(0, 1000), score: verdict.score,
              remoteIp: envelope.remoteIp ?? null, sizeBytes: raw.length,
            });
            return { status: "quarantined" as const };
          }
          if (!importRules) {
            spamScore = verdict.score;
            isSpam = verdict.action === "spam";
            arcOverride = verdict.arcOverride;
          }
        }

        const filterRows = await tx.select().from(schema.filters)
          .where(and(eq(schema.filters.mailboxId, mailboxId), eq(schema.filters.direction, "incoming"), eq(schema.filters.enabled, true)));
        plan = evaluateFilters(filterRows.map((f): RuleFilter => ({
          id: f.id, enabled: f.enabled, position: f.position, match: f.match, pattern: f.pattern, stopProcessing: f.stopProcessing,
          conditions: f.conditions as Condition[], actions: f.actions as Action[],
        })), {
          from: from.address, to: to.map((a) => a.address), cc: cc.map((a) => a.address), bcc: [], deliveredTo: normalizeEmail(rcpt),
          subject, content: text.slice(0, 100_000), priority: priorityOf(parsed),
          attachments: storedAttachments.map((a) => ({ filename: a.filename, contentType: a.contentType })), mailboxAddresses,
          receivedAt: opts.importMeta?.receivedAt ?? new Date(), timeZone: await ownerTimeZone(tx, mailboxId),
        });
        if (plan.spam) isSpam = true;

        if (isSpam) folderId = (await folderByKind(tx, mailboxId, "spam")).id;
        else if (plan.delete) folderId = (await folderByKind(tx, mailboxId, "trash")).id;
        else if (plan.moveToFolderId) {
          const f = await tx.query.folders.findFirst({ where: and(eq(schema.folders.id, plan.moveToFolderId), eq(schema.folders.mailboxId, mailboxId)) });
          folderId = f?.id ?? opts.importToFolderId ?? (await folderByKind(tx, mailboxId, "inbox")).id;
        } else folderId = opts.importToFolderId ?? (await folderByKind(tx, mailboxId, "inbox")).id;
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
      // A muted conversation (mail/mute.ts): mail that would land in the Inbox is archived and read instead,
      // unless it is to this mailbox alone.
      let muted = false;
      if (!conversationId) {
        const [conv] = await tx.insert(schema.conversations).values({ mailboxId, subjectKey, lastMessageAt: receivedAt }).returning();
        conversationId = conv!.id;
      } else {
        const [conv] = await tx.update(schema.conversations).set({ lastMessageAt: sql`greatest(${schema.conversations.lastMessageAt}, ${receivedAt})` })
          .where(eq(schema.conversations.id, conversationId)).returning({ mutedAt: schema.conversations.mutedAt });
        muted = Boolean(conv?.mutedAt) && !isSpam && !opts.importToFolderId && !addressedOnlyTo(to, cc, mailboxAddresses)
          && folderId === (await folderByKind(tx, mailboxId, "inbox")).id;
      }

      const cidMap = new Map(storedAttachments.filter((a) => a.contentId).map((a) => [a.contentId!, a.blobKey]));
      const html = parsed.html ? sanitizeEmailHtml(parsed.html, { allowRemoteImages: true, resolveCid: (cid) => (cidMap.has(cid) ? `cid:${cid}` : undefined) }).html : null;
      const isSnoozed = !isSpam && plan.snoozeMinutes && !forwardTrashedFrom;
      const snoozedFolder = isSnoozed ? await folderByKind(tx, mailboxId, "snoozed") : null;
      const authResults: Record<string, string> = {};
      if (auth.spf) authResults.spf = auth.spf;
      if (auth.dkim) authResults.dkim = auth.dkim;
      if (auth.dmarc) authResults.dmarc = auth.dmarc;
      if (auth.dmarcPolicy) authResults.dmarcPolicy = auth.dmarcPolicy;
      if (auth.arc && auth.arc.result !== "none") authResults.arc = auth.arc.result;
      if (arcOverride) authResults.dmarcOverride = `arc:${arcOverride}`;
      const [msg] = await tx.insert(schema.messages).values({
        mailboxId, folderId: snoozedFolder?.id ?? folderId, conversationId, direction: meta?.direction ?? "inbound",
        messageIdHeader, inReplyTo, references, subject, fromAddress: from.address, fromName: from.name ?? null,
        toList: to, ccList: cc, replyTo, snippet: makeSnippet(text), textBody: text.slice(0, 2_000_000), htmlBody: html,
        sizeBytes: raw.length, rawBlobKey: rawBlob.key, sentAt: parsed.date ?? null, receivedAt,
        isRead: muted || (importRules ? Boolean(meta?.isRead || plan.read) : meta?.isRead ?? (forward && forward.mode !== "keep" ? true : plan.read ?? false)), flag: meta?.flagged ? "important" : plan.flag ?? "none", isAnswered: meta?.answered ?? false, priority: priorityOf(parsed), hasAttachments: storedAttachments.some((a) => !a.isInline),
        isArchived: muted || (plan.archive ?? false), spamScore, authResults, headers: headerPairs,
        category: await categoryFor(tx, mailboxId, smartCategory, from.address, meta?.direction ?? "inbound", smartListDomain),
        readReceiptRequested: headerMap.has("disposition-notification-to"),
        smime: smimeStatus ? { status: smimeStatus } : null,
        pgp: pgpStatus ? { status: pgpStatus } : null,
        snoozedUntil: isSnoozed ? new Date(Date.now() + plan.snoozeMinutes! * 60_000) : null,
        snoozeReturnFolderId: isSnoozed ? folderId : null,
        trashedAt: plan.delete || forwardTrashedFrom ? receivedAt : null, trashedFromFolderId: forwardTrashedFrom,
      }).returning({ id: schema.messages.id });
      const messageId = msg!.id;
      if (contentClaim) await claimOnce(contentClaim, tx);

      if (storedAttachments.length) await tx.insert(schema.attachments).values(storedAttachments.map((a) => ({ ...a, messageId, mailboxId })));
      if (plan.tagIds.length) {
        const validTags = await tx.select({ id: schema.tags.id }).from(schema.tags).where(and(eq(schema.tags.mailboxId, mailboxId), inArray(schema.tags.id, plan.tagIds)));
        if (validTags.length) await tx.insert(schema.messageTags).values(validTags.map((t) => ({ messageId, tagId: t.id })));
      }
      // Counted atomically against the quota: deliveries running at the same time can't take the mailbox past it
      // (the check above read the counter before they committed). Over it, the whole delivery is rolled back.
      const counted = await tx.update(schema.mailboxes).set({ usedBytes: sql`${schema.mailboxes.usedBytes} + ${raw.length}` })
        .where(and(eq(schema.mailboxes.id, mailboxId), sql`${schema.mailboxes.usedBytes} + ${raw.length} <= ${schema.mailboxes.quotaBytes}`)).returning({ id: schema.mailboxes.id });
      if (!counted.length) throw new OverQuota();

      for (const m of plan.matched) {
        await tx.insert(schema.filterRuns).values({ filterId: m.filterId, messageId, actions: m.actions });
        await tx.update(schema.filters).set({ matchCount: sql`${schema.filters.matchCount} + 1` }).where(eq(schema.filters.id, m.filterId));
      }
      if (forward) await enqueue(REDIRECT_QUEUE, { mailboxId, messageId, to: forward.to }, { tx, maxAttempts: 10 });
      if (!isSpam && !opts.importToFolderId) {
        for (const to of plan.forwardTo) await enqueue("mail.forward", { mailboxId, messageId, to }, { tx });
        for (const r of plan.autoReplies) await enqueue("mail.auto_reply", { mailboxId, messageId, subject: r.subject, body: r.body }, { tx });
        // Never for automatic mail (RFC 3834 Auto-Submitted), e.g. our own task reminders: a filter matching
        // its own reminder would otherwise create a new task with a new reminder, forever.
        const autoSubmitted = (headerMap.get("auto-submitted") ?? "").replace(/^auto-submitted:\s*/i, "").trim().toLowerCase();
        if ((plan.tasks.length || plan.note) && (!autoSubmitted || autoSubmitted.startsWith("no"))) {
          await enqueue("mail.to_app", { mailboxId, messageId, tasks: plan.tasks, note: Boolean(plan.note) }, { tx });
        }
        await enqueue("mail.vacation", { mailboxId, messageId }, { tx });
        if (logoEligible(auth) && org?.settings.senderLogos) await queueBimiLookup(domainOf(from.address), tx);
      }
      // Calendar invitations / replies / cancellations (iTIP) are applied by a follow-up job.
      if (!isSpam && !opts.importToFolderId && storedAttachments.some((a) => /^(text\/calendar|application\/ics)/i.test(a.contentType) || /\.ics$/i.test(a.filename))) {
        await enqueue("calendar.itip", { mailboxId, messageId }, { tx });
      }
      if (plan.deleteAfterDays) {
        // With where it was put and by which filters, so a message moved since (or a filter removed) is left alone.
        await enqueue("mail.expire", { mailboxId, messageId, folderId, filterIds: plan.matched.map((x) => x.filterId) }, { tx, runAt: new Date(Date.now() + plan.deleteAfterDays * 86400_000) });
      }
      if (isSnoozed) await enqueue("mail.unsnooze", { mailboxId, messageId }, { tx, runAt: new Date(Date.now() + plan.snoozeMinutes! * 60_000) });

      // Webhooks (platform/webhooks.ts): new mail, with metadata only. Not for imports.
      if (!opts.importToFolderId) {
        const folder = await tx.query.folders.findFirst({ where: eq(schema.folders.id, snoozedFolder?.id ?? folderId), columns: { kind: true, name: true } });
        await queueWebhooks("message.received", mailboxId, {
          messageId, messageIdHeader, conversationId, subject, from: { name: from.name ?? null, address: from.address }, to, cc, snippet: makeSnippet(text),
          folder: folder ?? null, hasAttachments: storedAttachments.some((a) => !a.isInline), spam: isSpam, receivedAt,
          authentication: { spf: auth.spf ?? null, dkim: auth.dkim ?? null, dmarc: auth.dmarc ?? null },
        }, tx);
      }
      if (muted) await publish({ type: "mail.changed", mailboxId, messageIds: [messageId] }, tx);
      else if (!meta?.silent) await publish({ type: "mail.new", mailboxId, messageId, folderId, subject: subject.slice(0, 200), from: from.name ?? from.address }, tx);
      return { status: isSpam ? ("spam" as const) : ("delivered" as const), messageId };
    }).catch((e: unknown) => { if (e instanceof OverQuota) return { status: "over_quota" as const }; throw e; });
    if (detected && infected) {
      const i = verdicts.indexOf(infected);
      await recordDetection({ orgId: box.orgId, mailboxId, source: opts.importToFolderId ? "import" : "inbound", signature: infected.signature,
        filename: parsed.attachments[i]?.filename ?? null, sender: envelope.mailFrom || addrs(parsed.from)[0]?.address || null, subject: parsed.subject ?? null });
    }
    return { address: rcpt, mailboxId, ...outcome, ...(outcome.status === "over_quota" ? { senderVerified } : {}) };
  }
}
