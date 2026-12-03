/**
 * Scheduled email reports: a weekly or monthly summary of the organization's mail traffic,
 * emailed to the people an administrator picks (only people in the organization, because the
 * report names senders, recipients and colleagues).
 *
 * Settings live in organizations.policies.reportSchedule. The hourly maintenance job sends a report
 * once a period is over: weekly covers the last 7 days, monthly the last 30. Each send is claimed
 * atomically (lastSentAt moves forward in one UPDATE … WHERE), so two workers never both send it.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { queueAccountEmail } from "../auth/recovery";
import type { AdminCtx } from "./admin";
import { orgReport } from "./reports";

export const MAX_REPORT_RECIPIENTS = 20;
const PERIOD_DAYS = { weekly: 7, monthly: 30 } as const;
/** An hour of slack, so an hourly job doesn't push the send time later every period. */
const SLACK_MS = 3600_000;

export const scheduleSchema = z.object({
  frequency: z.enum(["off", "weekly", "monthly"]).default("off"),
  recipients: z.array(z.string().trim().toLowerCase().email().max(320)).max(MAX_REPORT_RECIPIENTS).default([]),
});
export type ReportSchedule = z.infer<typeof scheduleSchema> & { lastSentAt: string | null };

function parseSchedule(raw: unknown): ReportSchedule {
  const v = scheduleSchema.safeParse(raw ?? {});
  const lastSentAt = raw && typeof raw === "object" && typeof (raw as { lastSentAt?: unknown }).lastSentAt === "string" ? (raw as { lastSentAt: string }).lastSentAt : null;
  return { ...(v.success ? v.data : { frequency: "off" as const, recipients: [] }), lastSentAt };
}

export async function getReportSchedule(ctx: AdminCtx): Promise<ReportSchedule & { nextAt: string | null }> {
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) });
  const s = parseSchedule((org?.policies as { reportSchedule?: unknown } | null)?.reportSchedule);
  return { ...s, nextAt: nextSendAt(s)?.toISOString() ?? null };
}

function nextSendAt(s: ReportSchedule, now = new Date()): Date | null {
  if (s.frequency === "off" || !s.recipients.length) return null;
  if (!s.lastSentAt) return now; // the next maintenance run
  return new Date(new Date(s.lastSentAt).getTime() + PERIOD_DAYS[s.frequency] * 86400_000);
}

/** Recipients must be active people in this organization. */
async function checkRecipients(orgId: string, emails: string[]) {
  if (!emails.length) return;
  const rows = await getDb().select({ email: schema.users.email }).from(schema.users)
    .innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.status, "active"), eq(schema.users.status, "active"), inArray(schema.users.email, emails)));
  const ok = new Set(rows.map((r) => r.email.toLowerCase()));
  const bad = emails.filter((e) => !ok.has(e));
  if (bad.length) throw new AppError("invalid_input", `Reports can only be sent to people in your organization: ${bad.join(", ")}`);
}

export async function saveReportSchedule(ctx: AdminCtx, raw: unknown) {
  const v = scheduleSchema.parse(raw);
  const recipients = [...new Set(v.recipients)];
  if (v.frequency !== "off" && !recipients.length) throw new AppError("invalid_input", "Add at least one person to send the report to");
  await checkRecipients(ctx.orgId, recipients);
  const db = getDb();
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) });
  const prev = parseSchedule((org?.policies as { reportSchedule?: unknown } | null)?.reportSchedule);
  // Turning it on (or changing how often) starts a new period now; the first report goes out at the next run.
  const lastSentAt = v.frequency !== "off" && v.frequency === prev.frequency ? prev.lastSentAt : null;
  const next = { frequency: v.frequency, recipients, lastSentAt };
  await db.execute(sql`update organizations set policies = coalesce(policies, '{}'::jsonb) || jsonb_build_object('reportSchedule', ${JSON.stringify(next)}::jsonb), updated_at = now() where id = ${ctx.orgId}`);
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.report_schedule_update", targetType: "organization", targetId: ctx.orgId, meta: { frequency: v.frequency, recipients } });
  return getReportSchedule(ctx);
}

const fmtN = (n: number) => n.toLocaleString("en-US");
function change(now: number, before: number) {
  if (!before) return now ? "new" : "no change";
  const pct = Math.round(((now - before) / before) * 100);
  return pct === 0 ? "no change" : `${pct > 0 ? "+" : ""}${pct}%`;
}

/** The report as plain text lines (also used by "Send now"). */
export async function reportLines(orgId: string, days: number): Promise<{ subject: string; lines: string[] }> {
  const ctx = { orgId } as AdminCtx;
  const [cur, prevPeriod] = await Promise.all([orgReport(ctx, days), orgReport(ctx, days * 2)]);
  const before = (k: keyof typeof cur.totals) => prevPeriod.totals[k] - cur.totals[k];
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) });
  const name = org?.name ?? "Your organization";
  const t = cur.totals;
  const lines = [
    `${name}: mail report for the last ${days} days (since ${cur.since}, UTC).`,
    "",
    "Traffic (change against the ${days} days before)".replace("${days}", String(days)),
    `  Received         ${fmtN(t.received).padStart(8)}   ${change(t.received, before("received"))}`,
    `  Sent             ${fmtN(t.sent).padStart(8)}   ${change(t.sent, before("sent"))}`,
    `  Sent outside     ${fmtN(t.external_recipients).padStart(8)}   recipients`,
    `  Spam             ${fmtN(t.spam).padStart(8)}   ${change(t.spam, before("spam"))}`,
    `  Quarantined      ${fmtN(t.quarantined).padStart(8)}   ${change(t.quarantined, before("quarantined"))}`,
    `  Refused          ${fmtN(t.rejected).padStart(8)}   ${change(t.rejected, before("rejected"))}`,
    `  Bounced          ${fmtN(t.bounced).padStart(8)}   ${change(t.bounced, before("bounced"))}`,
    "",
  ];
  if (cur.byDomain.length > 1) {
    lines.push("By domain");
    for (const d of cur.byDomain.slice(0, 10)) lines.push(`  ${d.domain}: ${fmtN(d.received)} received, ${fmtN(d.sent)} sent, ${fmtN(d.spam)} spam`);
    lines.push("");
  }
  const busyGroups = cur.byGroup.filter((g) => g.received + g.sent > 0).sort((a, b) => b.received + b.sent - (a.received + a.sent)).slice(0, 10);
  if (busyGroups.length) {
    lines.push("Busiest groups (their members' mail)");
    for (const g of busyGroups) lines.push(`  ${g.name} <${g.address}>: ${fmtN(g.received)} received, ${fmtN(g.sent)} sent`);
    lines.push("");
  }
  const busiest = [...cur.users].sort((a, b) => b.received + b.sent - (a.received + a.sent)).filter((u) => u.received + u.sent > 0).slice(0, 5);
  if (busiest.length) {
    lines.push("Busiest people");
    for (const u of busiest) lines.push(`  ${u.displayName} <${u.address}>: ${fmtN(u.received)} received, ${fmtN(u.sent)} sent`);
    lines.push("");
  }
  if (cur.topSenders.length) {
    lines.push("Top outside senders");
    for (const s of cur.topSenders.slice(0, 5)) lines.push(`  ${s.address}: ${fmtN(s.n)}`);
    lines.push("");
  }
  const nearFull = cur.users.filter((u) => !u.disabled && u.quotaBytes > 0 && u.usedBytes / u.quotaBytes >= 0.9);
  lines.push(`Sign-ins: ${fmtN(cur.signIns.ok)} successful by ${fmtN(cur.signIns.people)} people, ${fmtN(cur.signIns.failed)} failed.`);
  if (nearFull.length) lines.push(`Storage: ${nearFull.length} mailbox${nearFull.length === 1 ? " is" : "es are"} over 90% full (${nearFull.slice(0, 5).map((u) => u.address).join(", ")}${nearFull.length > 5 ? ", …" : ""}).`);
  lines.push("", "Full report: Admin console → Reports.", "You get this email because an administrator added you to the scheduled report. They can change it in Admin console → Reports → Email this report.");
  return { subject: `${name}: mail report, last ${days} days`, lines };
}

async function deliver(orgId: string, recipients: string[], days: number) {
  // Re-check at send time: someone may have left the organization since they were added.
  const valid = (await getDb().select({ email: schema.users.email }).from(schema.users)
    .innerJoin(schema.orgMembers, eq(schema.orgMembers.userId, schema.users.id))
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.status, "active"), eq(schema.users.status, "active"), inArray(schema.users.email, recipients.length ? recipients : ["-"])))).map((r) => r.email);
  if (!valid.length) return 0;
  const { subject, lines } = await reportLines(orgId, days);
  for (const to of valid) await queueAccountEmail(orgId, to, subject, lines);
  return valid.length;
}

/** "Send now" from the console: to the saved recipients, without moving the schedule. */
export async function sendReportNow(ctx: AdminCtx, days: number) {
  const s = await getReportSchedule(ctx);
  if (!s.recipients.length) throw new AppError("invalid_input", "Add at least one person to send the report to, and save");
  const n = await deliver(ctx.orgId, s.recipients, days);
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.report_send_now", targetType: "organization", targetId: ctx.orgId, meta: { days, recipients: n } });
  return { sent: n };
}

/** Maintenance: send every report whose period is over. Returns how many reports went out. */
export async function sendScheduledReports(now = new Date()): Promise<number> {
  const db = getDb();
  const orgs = await db.select({ id: schema.organizations.id, policies: schema.organizations.policies }).from(schema.organizations)
    .where(sql`${schema.organizations.policies} -> 'reportSchedule' ->> 'frequency' in ('weekly', 'monthly')`);
  let sent = 0;
  for (const o of orgs) {
    const s = parseSchedule((o.policies as { reportSchedule?: unknown } | null)?.reportSchedule);
    const due = nextSendAt(s, now);
    if (!due || due.getTime() - SLACK_MS > now.getTime() || s.frequency === "off") continue;
    // Claim: only the run that moves lastSentAt from the value we read sends the report.
    const claimed = await db.execute(sql`update organizations
      set policies = jsonb_set(policies, '{reportSchedule,lastSentAt}', to_jsonb(${now.toISOString()}::text))
      where id = ${o.id} and (policies -> 'reportSchedule' ->> 'lastSentAt') is not distinct from ${s.lastSentAt}
      returning id`);
    if (!claimed.rows.length) continue;
    try {
      if (await deliver(o.id, s.recipients, PERIOD_DAYS[s.frequency])) sent++;
    } catch (e) {
      console.error("[reports] scheduled report failed", o.id, e);
    }
  }
  return sent;
}
