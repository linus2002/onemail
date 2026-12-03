/**
 * Admin console reports: mail traffic (from the daily counters), per-user
 * activity and storage, top outside senders and recipients, and sign-ins.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../db";
import { adminContext, type AdminCtx } from "./admin";
import type { RouteRegistrar } from "../api/router";

const METRICS = ["received", "spam", "quarantined", "rejected", "sent", "external_recipients", "bounced"] as const;
type Metric = (typeof METRICS)[number];
type Counts = Record<Metric, number>;
const zero = (): Counts => Object.fromEntries(METRICS.map((m) => [m, 0])) as Counts;
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

export async function orgReport(ctx: AdminCtx, days: number) {
  const db = getDb();
  const start = new Date(Date.now() - (days - 1) * 86400_000);
  const since = dayKey(start);
  const sinceTs = new Date(`${since}T00:00:00Z`);
  const org = ctx.orgId;

  const stat = await db.execute(sql`select day, metric, mailbox_id, sum(count)::int as n from mail_stats_daily
    where org_id = ${org} and day >= ${since} group by day, metric, mailbox_id`);
  const daily = new Map<string, Counts>();
  for (let i = 0; i < days; i++) daily.set(dayKey(new Date(start.getTime() + i * 86400_000)), zero());
  const totals = zero();
  const perMailbox = new Map<string, Counts>();
  for (const r of stat.rows as { day: string; metric: Metric; mailbox_id: string | null; n: number }[]) {
    if (!METRICS.includes(r.metric)) continue;
    const d = daily.get(r.day);
    if (d) d[r.metric] += r.n;
    totals[r.metric] += r.n;
    if (r.mailbox_id) {
      const c = perMailbox.get(r.mailbox_id) ?? zero();
      c[r.metric] += r.n;
      perMailbox.set(r.mailbox_id, c);
    }
  }

  const mailboxes = (await db.execute(sql`select id, address, display_name, used_bytes, quota_bytes, disabled_at is not null as disabled
    from mailboxes where org_id = ${org} and kind = 'user' order by display_name`)).rows as { id: string; address: string; display_name: string; used_bytes: string | number; quota_bytes: string | number; disabled: boolean }[];
  const users = mailboxes.map((m) => {
    const c = perMailbox.get(m.id) ?? zero();
    return { mailboxId: m.id, address: m.address, displayName: m.display_name, disabled: m.disabled, usedBytes: Number(m.used_bytes), quotaBytes: Number(m.quota_bytes), received: c.received, spam: c.spam, sent: c.sent, bounced: c.bounced };
  });

  const topSenders = (await db.execute(sql`
    select msg.from_address as address, count(*)::int as n from messages msg join mailboxes mb on mb.id = msg.mailbox_id
    where mb.org_id = ${org} and msg.direction = 'inbound' and msg.received_at >= ${sinceTs} and msg.from_address is not null
      and split_part(msg.from_address::text, '@', 2) not in (select name::text from domains where org_id = ${org})
    group by msg.from_address order by n desc limit 10`)).rows as { address: string; n: number }[];
  const topRecipients = (await db.execute(sql`
    select d.recipient as address, count(*)::int as n from deliveries d join messages msg on msg.id = d.message_id join mailboxes mb on mb.id = msg.mailbox_id
    where mb.org_id = ${org} and coalesce(d.remote_response, '') <> 'local delivery' and coalesce(msg.sent_at, msg.received_at) >= ${sinceTs}
    group by d.recipient order by n desc limit 10`)).rows as { address: string; n: number }[];
  const [signIns] = (await db.execute(sql`
    select count(*) filter (where le.success)::int as ok, count(*) filter (where not le.success)::int as failed, count(distinct le.user_id) filter (where le.success)::int as people
    from login_events le join org_members om on om.user_id = le.user_id where om.org_id = ${org} and le.created_at >= ${sinceTs}`)).rows as { ok: number; failed: number; people: number }[];

  // Per domain: every mailbox (people and shared) counted under its domain.
  const allBoxes = (await db.execute(sql`select mb.id, d.name as domain from mailboxes mb left join domains d on d.id = mb.domain_id where mb.org_id = ${org}`)).rows as { id: string; domain: string | null }[];
  const domainOf = new Map(allBoxes.map((b) => [b.id, b.domain ?? "(no domain)"]));
  const byDomainMap = new Map<string, Counts & { mailboxes: number }>();
  for (const b of allBoxes) {
    const k = domainOf.get(b.id)!;
    const c = byDomainMap.get(k) ?? { ...zero(), mailboxes: 0 };
    c.mailboxes++;
    const m = perMailbox.get(b.id);
    if (m) for (const metric of METRICS) c[metric] += m[metric];
    byDomainMap.set(k, c);
  }
  const byDomain = [...byDomainMap.entries()].map(([domain, c]) => ({ domain, ...c })).sort((a, b) => b.received + b.sent - (a.received + a.sent) || a.domain.localeCompare(b.domain));

  // Per group: the mail of the group's direct members, added up (a person in two groups counts in both).
  const memberRows = (await db.execute(sql`select g.id, g.name, g.address, gm.mailbox_id from mail_groups g left join mail_group_members gm on gm.group_id = g.id
    where g.org_id = ${org} order by g.name`)).rows as { id: string; name: string; address: string; mailbox_id: string | null }[];
  const groups = new Map<string, { groupId: string; name: string; address: string; members: number } & Counts>();
  for (const r of memberRows) {
    const g = groups.get(r.id) ?? { groupId: r.id, name: r.name, address: r.address, members: 0, ...zero() };
    if (r.mailbox_id && domainOf.has(r.mailbox_id)) {
      g.members++;
      const m = perMailbox.get(r.mailbox_id);
      if (m) for (const metric of METRICS) g[metric] += m[metric];
    }
    groups.set(r.id, g);
  }
  const byGroup = [...groups.values()];

  return {
    days, since,
    totals,
    byDomain, byGroup,
    daily: [...daily.entries()].map(([day, c]) => ({ day, ...c })),
    users,
    topSenders, topRecipients,
    signIns: signIns ?? { ok: 0, failed: 0, people: 0 },
    storage: { used: users.reduce((n, u) => n + u.usedBytes, 0), quota: users.reduce((n, u) => n + u.quotaBytes, 0), mailboxes: users.length },
  };
}

export function registerReportRoutes(route: RouteRegistrar) {
  route("GET", "admin/reports", async ({ user, query }) => {
    const days = z.coerce.number().int().refine((d) => [7, 30, 90].includes(d)).catch(30).parse(query.get("days") ?? 30);
    return orgReport(await adminContext(user.userId), days);
  });
  // Scheduled email reports (see report-schedule.ts).
  route("GET", "admin/reports/schedule", async ({ user }) => (await import("./report-schedule")).getReportSchedule(await adminContext(user.userId)));
  route("PUT", "admin/reports/schedule", async ({ user, body }) => (await import("./report-schedule")).saveReportSchedule(await adminContext(user.userId), body));
  route("POST", "admin/reports/schedule/send-now", async ({ user, body }) => {
    const { days } = z.object({ days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(7) }).parse(body ?? {});
    return (await import("./report-schedule")).sendReportNow(await adminContext(user.userId), days);
  });
}
