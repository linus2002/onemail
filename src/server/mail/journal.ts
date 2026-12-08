/**
 * Compliance journaling: a copy of the organization's mail goes to an archive address (an outside archiving
 * service, or a mailbox here), as a journal report: a short note with the real sender, subject, Message-ID and
 * every recipient (Bcc included, which the message itself doesn't show), and the original attached unchanged.
 *
 * Mail people send is journaled once at sending (covering colleagues and outsiders); mail from outside once
 * when it arrives. Scope "external" leaves out mail that stays inside the organization. Reports themselves are
 * never journaled. Admin → Retention sets the address and scope.
 */
import { eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { blobStore } from "../platform/storage";
import { enqueue } from "../platform/jobs";
import { orgDomainNames } from "./policy";
import { domainOf } from "./address";
import { env } from "../env";

export const JOURNAL_QUEUE = "mail.journal";
export const JOURNAL_HEADER = "X-Relaymail-Journal";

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

export async function setJournalSettings(ctx: { orgId: string }, raw: unknown) {
  const v = journalSettingsSchema.parse(raw);
  const org = (await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) }))!;
  await getDb().update(schema.organizations).set({ policies: { ...org.policies, journal: v }, updatedAt: new Date() }).where(eq(schema.organizations.id, ctx.orgId));
  return v;
}

const isReport = (raw: Buffer) => new RegExp(`^${JOURNAL_HEADER}:`, "im").test(raw.subarray(0, 64 * 1024).toString("latin1").split(/\r?\n\r?\n/)[0] ?? "");

/**
 * Queues a journal report for one organization, when it journals and the message is in scope.
 * `raw` is the message as sent or received; recipients are the envelope recipients (Bcc included).
 */
export async function journal(orgId: string, raw: Buffer | { blobKey: string }, m: { sender: string; recipients: string[]; subject: string; messageId: string | null; direction: "sent" | "received" }) {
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
  await enqueue(JOURNAL_QUEUE, { orgId, blobKey, ...m, to: s.address }, { maxAttempts: 12 });
}

/** The journal report: an explanatory note plus the original as message/rfc822. */
export async function buildReport(original: Buffer, m: { sender: string; recipients: string[]; subject: string; messageId: string | null; direction: string; from: string; to: string }): Promise<Buffer> {
  const boundary = `----=_journal_${crypto.randomUUID()}`;
  const safe = (s: string) => s.replace(/[\r\n]+/g, " ").slice(0, 900);
  const note = [
    `Sender: ${safe(m.sender || "<>")}`, `Subject: ${safe(m.subject)}`, `Message-Id: ${safe(m.messageId ?? "")}`,
    `Recipients: ${m.recipients.map(safe).join(", ")}`, `Direction: ${m.direction}`, `Journaled: ${new Date().toUTCString()}`,
  ].join("\r\n");
  const head = [
    `From: Relaymail journal <${m.from}>`, `To: <${m.to}>`, `Subject: Journal: ${safe(m.subject || "(no subject)")}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${env().SMTP_HOSTNAME}>`, `${JOURNAL_HEADER}: report`, "X-MS-Journal-Report:", "Auto-Submitted: auto-generated",
    "MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ].join("\r\n");
  return Buffer.concat([
    Buffer.from(`${head}\r\n\r\n--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${note}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\nContent-Disposition: attachment; filename="original.eml"\r\n\r\n`, "utf8"),
    original,
    Buffer.from(`\r\n--${boundary}--\r\n`, "latin1"),
  ]);
}

/** Job: builds and delivers one report (to a mailbox here, or outside). */
export async function journalJob(p: Record<string, unknown>, ctx: { attempt: number }) {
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
  await deliverSystemRaw({ from, to, orgId, raw: report }, ctx.attempt);
}

/** After delivery from outside: one report per organization, listing its recipients who got it. */
export async function journalReceived(raw: Buffer, results: { address: string; mailboxId?: string; status: string }[], m: { sender: string; subject: string; messageId: string | null }) {
  const delivered = results.filter((r) => r.mailboxId && ["delivered", "spam", "quarantined"].includes(r.status));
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
