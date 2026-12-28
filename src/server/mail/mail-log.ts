/**
 * Mail log recording (Admin console → Mail log, admin/mail-log.ts). Writes the events that aren't stored anywhere
 * else into mail_log_events (migration 0118): what happened to each recipient of incoming mail, refusals while the
 * sending server was connected, and each attempt to hand outgoing mail to a remote server. Metadata only.
 *
 * Recording never gets in the way of mail: every function here catches its own errors (a database without the table
 * yet is skipped quietly), and callers run it outside their transactions.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray, lt } from "drizzle-orm";
import { getDb, schema } from "../db";
import { numEnv } from "../env";
import { domainOf } from "./address";

type NewEvent = typeof schema.mailLogEvents.$inferInsert;

/** Days the log keeps (MAIL_LOG_RETENTION_DAYS, 30 by default, at least 1); searches don't reach further back. */
export const mailLogRetentionDays = () => numEnv("MAIL_LOG_RETENTION_DAYS", 30, { min: 1 });

const clip = (s: string | null | undefined, n: number) => (s == null ? null : String(s).slice(0, n));

async function write(rows: NewEvent[]) {
  if (!rows.length) return;
  try {
    await getDb().insert(schema.mailLogEvents).values(rows.map((r) => ({
      ...r, subject: (r.subject ?? "").slice(0, 300), mailFrom: clip(r.mailFrom, 320), fromAddress: clip(r.fromAddress, 320),
      recipient: clip(r.recipient, 320), messageIdHeader: clip(r.messageIdHeader, 500), remoteIp: clip(r.remoteIp, 64), helo: clip(r.helo, 255),
    })));
  } catch (e) {
    // Not migrated yet (42P01): nothing to log into. Anything else is logged and mail carries on.
    const code = (e as { code?: string; cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code;
    if (code !== "42P01") console.error("[mail-log] couldn't record", e);
  }
}

/** The organization of each address's domain (hosted domains and alias domains), lower-case address → org id. */
async function orgsByDomain(addresses: string[]): Promise<Map<string, string>> {
  const names = [...new Set(addresses.map((a) => domainOf(a)).filter(Boolean))];
  if (!names.length) return new Map();
  const rows = await getDb().select({ name: schema.domains.name, orgId: schema.domains.orgId }).from(schema.domains).where(inArray(schema.domains.name, names));
  const byName = new Map(rows.map((r) => [r.name.toLowerCase(), r.orgId]));
  const out = new Map<string, string>();
  for (const a of addresses) { const o = byName.get(domainOf(a)); if (o) out.set(a.toLowerCase(), o); }
  return out;
}

/** One recipient's outcome from ingestRaw (the fields used here). */
export type InboundOutcome = { address: string; mailboxId?: string; status: string; messageId?: string; reason?: string; viaGroup?: boolean; repeat?: boolean };

/** The status shown in the log for an ingest outcome. */
export function inboundStatus(r: Pick<InboundOutcome, "status" | "reason">): string {
  switch (r.status) {
    case "delivered": case "duplicate": return "delivered";
    case "spam": return "spam";
    // Held for a group's moderators is accepted and waiting, not spam control.
    case "quarantined": return /moderator/i.test(r.reason ?? "") ? "queued" : "quarantined";
    case "over_quota": return "bounced";
    default: return "rejected";
  }
}

/**
 * Incoming mail (ingestRaw, not local deliveries or imports): one row per recipient, with the connection, the
 * envelope and the sender checks. Rows for organizations whose recipients weren't found (unknown) are skipped.
 */
export async function recordInbound(m: {
  envelope: { mailFrom: string; remoteIp?: string; heloHost?: string };
  from: string; subject: string; messageIdHeader: string | null; rawKey: string;
  auth: { spf?: string; dkim?: string; dmarc?: string; dmarcPolicy?: string; arc?: string };
  results: InboundOutcome[];
  /** An administrator released it from quarantine, or a moderator approved it for a group. */
  released?: "quarantine" | "moderator";
}): Promise<void> {
  try {
    const results = m.results.filter((r) => r.status !== "unknown" && !r.repeat);
    if (!results.length) return;
    const boxIds = [...new Set(results.map((r) => r.mailboxId).filter((x): x is string => Boolean(x)))];
    const boxes = boxIds.length ? await getDb().select({ id: schema.mailboxes.id, orgId: schema.mailboxes.orgId }).from(schema.mailboxes).where(inArray(schema.mailboxes.id, boxIds)) : [];
    const orgOfBox = new Map(boxes.map((b) => [b.id, b.orgId]));
    const byDomain = await orgsByDomain(results.filter((r) => !r.mailboxId).map((r) => r.address));
    const traceId = randomUUID();
    const auth = Object.fromEntries(Object.entries(m.auth).filter(([, v]) => typeof v === "string" && v));
    const rows: NewEvent[] = [];
    for (const r of results) {
      const orgId = (r.mailboxId && orgOfBox.get(r.mailboxId)) || byDomain.get(r.address.toLowerCase());
      if (!orgId) continue;
      rows.push({
        orgId, traceId, event: "received", status: inboundStatus(r), mailFrom: m.envelope.mailFrom || null, fromAddress: m.from || null,
        recipient: r.address, subject: m.subject, messageIdHeader: m.messageIdHeader, remoteIp: m.envelope.remoteIp ?? null, helo: m.envelope.heloHost ?? null,
        messageId: r.messageId ?? null, mailboxId: r.mailboxId ?? null,
        detail: {
          outcome: r.status, ...(r.reason ? { reason: r.reason.slice(0, 500) } : {}), ...(Object.keys(auth).length ? { auth } : {}),
          ...(r.viaGroup ? { viaGroup: true } : {}), ...(m.released ? { released: m.released } : {}),
          // Finds the quarantined copy (quarantined_messages.raw_blob_key) for its reasons; never shown.
          ...(r.status === "quarantined" ? { rawKey: m.rawKey } : {}),
        },
      });
    }
    await write(rows);
  } catch (e) { console.error("[mail-log] couldn't record incoming mail", e); }
}

/**
 * Refused while the sending server was connected (smtp-inbound): unknown recipient, mailbox full, message too large,
 * a temporary failure. Logged for recipients on a hosted domain only (anything else isn't an organization's mail).
 */
export async function recordSmtpRefusal(m: {
  recipients: string[]; code: number; reason: string; stage: "rcpt" | "data";
  mailFrom?: string | null; remoteIp?: string | null; helo?: string | null; subject?: string; messageIdHeader?: string | null;
}): Promise<void> {
  try {
    const byDomain = await orgsByDomain(m.recipients);
    const traceId = randomUUID();
    const rows: NewEvent[] = [];
    for (const r of m.recipients) {
      const orgId = byDomain.get(r.toLowerCase());
      if (!orgId) continue;
      rows.push({
        orgId, traceId, event: "smtp_rejected", status: "rejected", mailFrom: m.mailFrom || null, recipient: r, subject: m.subject ?? "",
        messageIdHeader: m.messageIdHeader ?? null, remoteIp: m.remoteIp ?? null, helo: m.helo ?? null,
        detail: { code: m.code, reason: m.reason.slice(0, 500), stage: m.stage, temporary: m.code >= 400 && m.code < 500 },
      });
    }
    await write(rows);
  } catch (e) { console.error("[mail-log] couldn't record a refusal", e); }
}

/**
 * One attempt to hand an outgoing message to remote servers (mail/delivery.ts deliverRemote), once its outcome is
 * stored: each delivery's new state and the receiving server's answer.
 */
export async function recordRelayAttempt(m: { mailboxId: string; messageId: string; attempt: number; via: "relay" | "direct" | "own_smtp"; deliveryIds: string[] }): Promise<void> {
  try {
    if (!m.deliveryIds.length) return;
    const db = getDb();
    const box = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, m.mailboxId), columns: { orgId: true } });
    if (!box) return;
    const D = schema.deliveries;
    const rows = await db.select({ id: D.id, recipient: D.recipient, state: D.state, remoteResponse: D.remoteResponse, lastError: D.lastError }).from(D).where(inArray(D.id, m.deliveryIds));
    const traceId = randomUUID();
    await write(rows.filter((d) => ["sent", "bounced", "failed", "deferred"].includes(d.state)).map((d) => ({
      orgId: box.orgId, traceId, event: "relay_attempt", status: d.state === "sent" ? "delivered" : d.state === "deferred" ? "queued" : "bounced",
      recipient: d.recipient, messageId: m.messageId, mailboxId: m.mailboxId, deliveryId: d.id,
      detail: { attempt: m.attempt, outcome: d.state, response: ((d.state === "deferred" ? d.lastError : d.remoteResponse) ?? d.lastError ?? "").slice(0, 500), via: m.via },
    })));
  } catch (e) { console.error("[mail-log] couldn't record a delivery attempt", e); }
}

/** Maintenance: delete log rows older than the retention, in batches. */
export async function pruneMailLog(): Promise<number> {
  const cutoff = new Date(Date.now() - mailLogRetentionDays() * 86400_000);
  const T = schema.mailLogEvents;
  let n = 0;
  for (let i = 0; i < 100; i++) {
    const res = await getDb().delete(T).where(inArray(T.id, getDb().select({ id: T.id }).from(T).where(lt(T.createdAt, cutoff)).limit(10_000))).returning({ id: T.id });
    n += res.length;
    if (res.length < 10_000) break;
  }
  return n;
}
