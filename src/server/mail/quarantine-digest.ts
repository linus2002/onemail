/**
 * Quarantine digest: when an organization turns it on (Spam control), each mailbox
 * with newly quarantined mail gets at most one email a day listing it (sender,
 * subject, time, why), so people know to ask an administrator to release mail they need.
 * Runs from the hourly maintenance job.
 */
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { queueAccountEmail } from "../auth/recovery";
import { formatForUser } from "../settings/preferences";
import { parseSpamSettings } from "./policy";

const Q = schema.quarantinedMessages;
const DAY_MS = 24 * 3600_000;
/** A little under a day, so an hourly job doesn't drift a digest by an hour each day. */
const MIN_GAP_MS = 23 * 3600_000;
/** Older quarantined mail isn't listed (e.g. when the digest is first turned on). */
const LOOKBACK_MS = 7 * DAY_MS;
const MAX_LISTED = 50;

export async function sendQuarantineDigests(now = new Date()): Promise<number> {
  const db = getDb();
  const orgs = (await db.select({ id: schema.organizations.id, policies: schema.organizations.policies }).from(schema.organizations))
    .filter((o) => parseSpamSettings((o.policies as { spam?: unknown } | null)?.spam).quarantineDigest);
  if (!orgs.length) return 0;
  const since = new Date(now.getTime() - LOOKBACK_MS);
  // Mailboxes with mail not yet listed, and when they last got a digest.
  const due = await db.select({
    mailboxId: Q.mailboxId,
    lastDigest: sql<Date | null>`(select max(q2.digested_at) from quarantined_messages q2 where q2.mailbox_id = ${Q.mailboxId})`,
  }).from(Q)
    .where(and(inArray(Q.orgId, orgs.map((o) => o.id)), isNull(Q.digestedAt), gt(Q.createdAt, since)))
    .groupBy(Q.mailboxId);
  let sent = 0;
  for (const d of due) {
    if (d.lastDigest && now.getTime() - new Date(d.lastDigest).getTime() < MIN_GAP_MS) continue;
    if (await digestFor(d.mailboxId, since, now)) sent++;
  }
  return sent;
}

async function digestFor(mailboxId: string, since: Date, now: Date): Promise<boolean> {
  const db = getDb();
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  if (!mailbox) return false;
  const rows = await db.select().from(Q).where(and(eq(Q.mailboxId, mailboxId), isNull(Q.digestedAt), gt(Q.createdAt, since))).orderBy(Q.createdAt);
  if (!rows.length) return false;
  // Claim the rows first, so a second worker running the same hour doesn't send a duplicate.
  const claimed = await db.update(Q).set({ digestedAt: now }).where(and(inArray(Q.id, rows.map((r) => r.id)), isNull(Q.digestedAt))).returning({ id: Q.id });
  if (!claimed.length || mailbox.disabledAt) return false;
  const listed = rows.filter((r) => claimed.some((c) => c.id === r.id));
  const owner = await db.query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner")) });
  const lines = [
    `${listed.length} message${listed.length === 1 ? " was" : "s were"} held for ${mailbox.address} as likely spam and not delivered.`,
    "If you need one of them, ask your administrator to release it (Admin console → Spam control → Quarantine).",
    "",
  ];
  for (const r of listed.slice(0, MAX_LISTED)) {
    const when = await formatForUser(owner?.userId, r.createdAt);
    const from = r.fromName ? `${r.fromName} <${r.fromAddress ?? ""}>` : (r.fromAddress ?? r.mailFrom ?? "unknown sender");
    lines.push(`• ${when} — ${from}`, `  ${r.subject || "(no subject)"}`, ...(r.reason ? [`  Why: ${r.reason.slice(0, 160)}`] : []), "");
  }
  if (listed.length > MAX_LISTED) lines.push(`…and ${listed.length - MAX_LISTED} more.`, "");
  lines.push("You'll get at most one of these emails a day, and only when something new was held.");
  await queueAccountEmail(mailbox.orgId, mailbox.address, `Quarantine: ${listed.length} message${listed.length === 1 ? "" : "s"} held for you`, lines);
  return true;
}
