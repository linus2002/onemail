/**
 * Compliance journaling: a copy of the organization's mail goes to an archive address (an outside archiving
 * service, or a mailbox here), as a journal report: a short note with the real sender, subject, Message-ID and
 * every recipient (Bcc included, which the message itself doesn't show), and the original attached unchanged.
 *
 * Mail people send is journaled once at sending (covering colleagues and outsiders); mail from outside once
 * when it arrives. Scope "external" leaves out mail that stays inside the organization. Reports themselves are
 * never journaled. Admin → Retention sets the address and scope.
 */
import { timingSafeEqual } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { keyedHash } from "../security/crypto";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { claimOnce } from "./once";
import { blobStore } from "../platform/storage";
import { enqueue } from "../platform/jobs";
import { orgDomainNames } from "./policy";
import { domainOf } from "./address";
import { env } from "../env";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { lockOrgPolicies, setOrgPolicy } from "../platform/org-policies";

export const JOURNAL_QUEUE = "mail.journal";
/** A sent message whose journaling failed inside the send transaction (jobs/handlers.ts send). */
export const JOURNAL_RETRY_QUEUE = "mail.journal_retry";
export const JOURNAL_HEADER = "X-Relaymail-Journal";
/** Delivery attempts for a report: with the job engine's backoff (capped at 6 hours) about a day and a half. */
export const JOURNAL_ATTEMPTS = 16;

export const journalSettingsSchema = z.object({
  address: z.string().trim().toLowerCase().email("Enter the archive's email address").nullable().default(null),
  scope: z.enum(["all", "external"]).default("all"),
});
export type JournalSettings = z.output<typeof journalSettingsSchema>;

export async function journalSettings(orgId: string): Promise<JournalSettings> {
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId), columns: { policies: true } });
  const r = journalSettingsSchema.safeParse((org?.policies as { journal?: unknown } | undefined)?.journal ?? {});
  return r.success ? r.data : journalSettingsSchema.parse({});
}

/**
 * Whoever sets the archive address reads all of the organization's mail (Bcc included), as with eDiscovery: so
 * choosing or changing it needs the eDiscovery permission (the super admin, or a role the super admin gave it to).
 * Turning journaling off and changing which mail is copied need only Retention. The super admin is told about
 * every change of address.
 */
export const mayChangeJournalAddress = (ctx: { permissions?: ReadonlySet<string> }) => Boolean(ctx.permissions?.has("ediscovery"));
export const JOURNAL_ADDRESS_FORBIDDEN = "Only the super admin (or an admin role with eDiscovery) can choose where journaled mail goes";

export async function setJournalSettings(ctx: { orgId: string; userId?: string; permissions?: ReadonlySet<string> }, raw: unknown) {
  const v = journalSettingsSchema.parse(raw);
  // Under a lock on the organization's settings: the address compared is the one being replaced.
  const previous = await getDb().transaction(async (tx) => {
    const policies = await lockOrgPolicies(tx, ctx.orgId);
    const before = journalSettingsSchema.safeParse((policies as { journal?: unknown } | null)?.journal ?? {});
    const previous = before.success ? before.data.address : null;
    if (v.address && v.address !== previous && !mayChangeJournalAddress(ctx)) throw new AppError("forbidden", JOURNAL_ADDRESS_FORBIDDEN);
    await setOrgPolicy(tx, ctx.orgId, "journal", v);
    // Recorded with the change, before the super admin is told (which may fail on its own).
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId ?? null, action: "admin.journal.update", targetType: "org", targetId: ctx.orgId, meta: v }, tx);
    return previous;
  });
  if (v.address !== previous) {
    const { alertSuperAdmins } = await import("../admin/super-alert");
    await alertSuperAdmins(ctx.orgId, v.address
      ? { kind: "admin.journal_changed", template: "journalOn", values: { address: v.address }, actorUserId: ctx.userId }
      : { kind: "admin.journal_changed", template: "journalOff", values: { address: previous ?? "" }, actorUserId: ctx.userId })
      .catch((e: unknown) => console.error("[journal] couldn't tell the super admin about a journaling change:", e));
  }
  return v;
}

/** The marker a report carries: bound to its Message-ID with the server's key, so nobody outside can forge it. */
const reportTag = (messageId: string) => keyedHash("journal-report", messageId.trim().toLowerCase()).slice(0, 32);

/**
 * Whether these bytes are a journal report made here. Only the keyed marker counts: anyone outside can add a bare
 * X-Relaymail-Journal header to keep their mail out of the journal, so that header alone is ignored. (Reports are
 * delivered as trusted local mail, which is never journaled on arrival; the marker catches one that comes back from
 * outside, e.g. an archive that forwards.)
 */
export function isReport(raw: Buffer): boolean {
  const head = (raw.subarray(0, 64 * 1024).toString("latin1").split(/\r?\n\r?\n/)[0] ?? "").replace(/\r?\n[ \t]+/g, " ");
  const tag = new RegExp(`^${JOURNAL_HEADER}:\\s*report;\\s*t=([0-9a-f]{32})\\s*$`, "im").exec(head)?.[1];
  const mid = /^message-id:\s*(<[^>\r\n]+>)/im.exec(head)?.[1];
  if (!tag || !mid) return false;
  const want = Buffer.from(reportTag(mid));
  return timingSafeEqual(Buffer.from(tag), want);
}

/**
 * Queues a journal report for one organization, when it journals and the message is in scope.
 * `raw` is the message as sent or received; recipients are the envelope recipients (Bcc included).
 */
export async function journal(orgId: string, raw: Buffer | { blobKey: string }, m: { sender: string; recipients: string[]; subject: string; messageId: string | null; direction: "sent" | "received"; onceKey?: string }, tx?: DBOrTx) {
  const s = await journalSettings(orgId);
  if (!s.address || !m.recipients.length) return;
  const bytes = Buffer.isBuffer(raw) ? raw : null;
  if (bytes && isReport(bytes)) return;
  if (m.recipients.every((r) => r.toLowerCase() === s.address)) return; // mail to the archive itself
  if (s.scope === "external") {
    const own = await orgDomainNames(orgId);
    const outside = [m.sender, ...m.recipients].some((a) => a && !own.has(domainOf(a.toLowerCase())));
    if (!outside) return;
  }
  const blobKey = bytes ? (await blobStore().put(bytes)).key : (raw as { blobKey: string }).blobKey;
  // Each recipient is journaled once per message, also when the message is handled again (an SMTP client resending
  // after a failure for another recipient, a retried job): the claims commit together with the queued report.
  // Received mail is identified by its Message-ID together with its sender (or its content): the Message-ID alone is
  // chosen by whoever sends it, and reusing an earlier one must not keep a message out of the archive.
  const { onceKey, ...entry } = m;
  const id = onceKey ?? (m.messageId ? (m.direction === "received" ? `${m.messageId}|${m.sender.toLowerCase()}` : m.messageId) : blobKey);
  const queue = async (t: DBOrTx) => {
    const fresh: string[] = [];
    for (const r of m.recipients) if (await claimOnce(`journal:${orgId}:${m.direction}:${id}:${r.toLowerCase()}`, t)) fresh.push(r);
    if (fresh.length) await enqueue(JOURNAL_QUEUE, { orgId, blobKey, ...entry, recipients: fresh, to: s.address }, { maxAttempts: JOURNAL_ATTEMPTS, tx: t });
  };
  await (tx ? queue(tx) : getDb().transaction(queue));
}

/** The journal report: an explanatory note plus the original as message/rfc822. */
export async function buildReport(original: Buffer, m: { sender: string; recipients: string[]; subject: string; messageId: string | null; direction: string; from: string; to: string }): Promise<Buffer> {
  const boundary = `----=_journal_${crypto.randomUUID()}`;
  const safe = (s: string) => s.replace(/[\r\n]+/g, " ").slice(0, 900);
  const note = [
    `Sender: ${safe(m.sender || "<>")}`, `Subject: ${safe(m.subject)}`, `Message-Id: ${safe(m.messageId ?? "")}`,
    `Recipients: ${m.recipients.map(safe).join(", ")}`, `Direction: ${m.direction}`, `Journaled: ${new Date().toUTCString()}`,
  ].join("\r\n");
  const messageId = `<${crypto.randomUUID()}@${env().SMTP_HOSTNAME}>`;
  const head = [
    `From: Bishnoi journal <${m.from}>`, `To: <${m.to}>`, `Subject: Journal: ${safe(m.subject || "(no subject)")}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`, `${JOURNAL_HEADER}: report; t=${reportTag(messageId)}`, "X-MS-Journal-Report:", "Auto-Submitted: auto-generated",
    "MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ].join("\r\n");
  return Buffer.concat([
    Buffer.from(`${head}\r\n\r\n--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${note}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\nContent-Disposition: attachment; filename="original.eml"\r\n\r\n`, "utf8"),
    original,
    Buffer.from(`\r\n--${boundary}--\r\n`, "latin1"),
  ]);
}

/**
 * Job: builds and delivers one report (to a mailbox here, or outside). Retried for the queue's whole allowance
 * (JOURNAL_ATTEMPTS, about a day and a half), so an archive that is down for a while still gets every report;
 * a report given up on is recorded in the audit log (Admin → Audit) for the administrators.
 */
export async function journalJob(p: Record<string, unknown>, ctx: { attempt: number; maxAttempts?: number }) {
  const orgId = String(p.orgId ?? "");
  const original = await blobStore().get(String(p.blobKey ?? ""));
  const domains = await getDb().select({ name: schema.domains.name, isPrimary: schema.domains.isPrimary }).from(schema.domains).where(eq(schema.domains.orgId, orgId));
  const fromDomain = domains.find((d) => d.isPrimary)?.name ?? domains[0]?.name ?? env().SMTP_HOSTNAME;
  const from = `postmaster@${fromDomain}`;
  const to = String(p.to ?? "");
  const report = await buildReport(original, {
    sender: String(p.sender ?? ""), recipients: (p.recipients as string[]) ?? [], subject: String(p.subject ?? ""), messageId: (p.messageId as string | null) ?? null,
    direction: String(p.direction ?? ""), from, to,
  });
  const { deliverSystemRaw } = await import("./delivery");
  await deliverSystemRaw({ from, to, orgId, raw: report }, ctx.attempt, {
    maxAttempts: ctx.maxAttempts ?? JOURNAL_ATTEMPTS,
    onFinalFailure: async (reason) => {
      console.error(`[journal] gave up on a report to ${to}: ${reason}`);
      const { audit } = await import("../platform/audit");
      await audit({ orgId, action: "mail.journal_failed", targetType: "journal", targetId: String(p.messageId ?? "").slice(0, 200) || undefined,
        meta: { to, subject: String(p.subject ?? "").slice(0, 300), messageId: p.messageId ?? null, direction: p.direction ?? null, reason: reason.slice(0, 500) } });
    },
  });
}

/** After delivery from outside: one report per organization, listing its recipients who got it. */
export async function journalReceived(raw: Buffer, results: { address: string; mailboxId?: string; status: string }[], m: { sender: string; subject: string; messageId: string | null; onceKey?: string }) {
  // "duplicate": a recipient who got the message on an earlier attempt that failed before journaling (journal()
  // reports each recipient once, so nobody is journaled twice).
  const delivered = results.filter((r) => r.mailboxId && ["delivered", "spam", "quarantined", "duplicate"].includes(r.status));
  if (!delivered.length || isReport(raw)) return;
  const boxes = await getDb().select({ id: schema.mailboxes.id, orgId: schema.mailboxes.orgId }).from(schema.mailboxes).where(inArray(schema.mailboxes.id, [...new Set(delivered.map((d) => d.mailboxId!))]));
  const orgOf = new Map(boxes.map((b) => [b.id, b.orgId]));
  const byOrg = new Map<string, string[]>();
  for (const d of delivered) { const o = orgOf.get(d.mailboxId!); if (o) byOrg.set(o, [...new Set([...(byOrg.get(o) ?? []), d.address])]); }
  let key: string | null = null;
  for (const [orgId, recipients] of byOrg) {
    if (!(await journalSettings(orgId)).address) continue;
    key ??= (await blobStore().put(raw)).key;
    await journal(orgId, { blobKey: key }, { ...m, recipients, direction: "received" });
  }
}
