/**
 * Admin console → Status: is mail flowing? Which services are running, how far behind the job queue
 * is, the organization's deliveries in the last day (and what's stuck), storage, backups and DNS, with
 * plain-language problems at the top. Platform-wide figures (services, queue, disk) are health only;
 * everything about mail is limited to the admin's own organization.
 */
import { statfs } from "node:fs/promises";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { env } from "../env";
import { relayConfigProblem } from "../mail/delivery";
import { ADMIN_RELAY_HELD } from "../mail/sending-alerts";
import { SERVICE_KINDS, STALE_MS } from "../platform/heartbeat";
import { backupHealth } from "./backups";
import { listingsFor } from "../mail/reputation";
import type { AdminCtx } from "./admin";

export type Problem = { level: "critical" | "warning"; text: string; /** Translatable template of `text`, filled with `vars`. */ key?: string; vars?: Record<string, string | number> };

const SERVICE_LABEL: Record<string, string> = { worker: "Worker (sending, reminders, backups)", smtp: "Incoming mail (SMTP)", "mail-access": "Mail apps (IMAP, POP, SMTP submission)", dav: "Calendar and contacts sync (CalDAV / CardDAV)" };

export async function systemStatus(ctx: AdminCtx, now = new Date()) {
  const db = getDb();
  const problems: Problem[] = [];
  /**
   * A problem with numbers or names in it: `key` is a fixed English template ({placeholders}) the admin console
   * translates and fills with `vars`; `text` is the same in English for anything else that reads it.
   */
  const say = (level: "critical" | "warning", key: string, vars: Record<string, string | number> = {}) =>
    problems.push({ level, key, vars, text: key.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? "")) });

  // ---------------- services
  const beats = await db.select().from(schema.serviceHeartbeats);
  const services = SERVICE_KINDS.map((kind) => {
    const mine = beats.filter((b) => b.kind === kind);
    const live = mine.filter((b) => now.getTime() - b.lastSeenAt.getTime() < STALE_MS);
    const lastSeenAt = mine.reduce<Date | null>((a, b) => (!a || b.lastSeenAt > a ? b.lastSeenAt : a), null);
    // Inbound SMTP running without TLS (its certificate can't be read): "unreadable" or "not-configured"; dav refusing
    // every request (no TLS, no trusted proxy): "dav-insecure".
    const tlsProblem = live.find((b) => b.tlsProblem)?.tlsProblem ?? null;
    return { kind, label: SERVICE_LABEL[kind]!, running: live.length, lastSeenAt, hosts: [...new Set(live.map((b) => b.host))], tlsProblem };
  });
  const worker = services.find((s) => s.kind === "worker")!;
  if (!worker.running) {
    if (worker.lastSeenAt) say("critical", "The worker stopped (last seen {when}): outgoing mail, reminders and backups are waiting.", { when: worker.lastSeenAt.toISOString() });
    else say("critical", "No worker is running: outgoing mail, reminders and backups wait until one is started (npm run worker).");
  }
  const smtp = services.find((s) => s.kind === "smtp")!;
  if (!smtp.running && smtp.lastSeenAt) problems.push({ level: "critical", text: "The incoming mail service stopped: senders' servers will retry for a while, then bounce." });
  if (smtp.tlsProblem) {
    problems.push({ level: "critical", text: smtp.tlsProblem === "unreadable"
      ? "Incoming mail (SMTP) is running without TLS: its certificate (SMTP_TLS_KEY / SMTP_TLS_CERT) can't be read. Senders that require TLS can't deliver; MTA-STS policies are served as \"testing\" until it's fixed. See the smtp log and DEPLOYMENT.md → TLS certificates."
      : "Incoming mail (SMTP) is running without TLS: no certificate is set (SMTP_TLS_KEY / SMTP_TLS_CERT). Senders that require TLS can't deliver; MTA-STS policies are served as \"testing\" until it's fixed. See DEPLOYMENT.md → TLS certificates." });
  }

  const dav = services.find((s) => s.kind === "dav")!;
  if (dav.tlsProblem === "dav-insecure") {
    problems.push({ level: "critical", text: "Calendar and contacts sync refuses every app: it has no TLS certificate and no trusted HTTPS proxy in front. Set DAV_PUBLIC_URL to its https:// address behind your proxy (or TRUSTED_PROXIES, or DAV_TLS_KEY / DAV_TLS_CERT) and restart dav. See DEPLOYMENT.md." });
  }

  // ---------------- job queue (platform)
  const [q] = (await db.execute<{ due: number; oldest: string | null; running: number; failed24: number }>(sql`
    select count(*) filter (where status = 'pending' and run_at <= now())::int as due,
      min(run_at) filter (where status = 'pending' and run_at <= now()) as oldest,
      count(*) filter (where status = 'running')::int as running,
      count(*) filter (where status = 'failed' and finished_at > now() - interval '24 hours')::int as failed24
    from jobs`)).rows;
  // The queue is shared by every organization on the server: counts only, never the error text (it can name
  // other organizations' addresses).
  const failedByQueue = (await db.execute<{ queue: string; n: number; last_error: null }>(sql`
    select queue, count(*)::int as n, null as last_error
    from jobs where status = 'failed' and finished_at > now() - interval '24 hours' group by queue order by n desc limit 6`)).rows;
  const backlogMinutes = q?.oldest ? Math.round((now.getTime() - new Date(q.oldest).getTime()) / 60_000) : 0;
  if (worker.running && backlogMinutes >= 10) say(backlogMinutes >= 60 ? "critical" : "warning", "The job queue is {minutes} minutes behind ({jobs} jobs waiting). Add workers or check the worker log.", { minutes: backlogMinutes, jobs: q!.due });

  // ---------------- deliveries (this organization)
  // Deliveries of this organization's mail; "waiting since" is when the message was sent.
  const [dl] = (await db.execute<{ sent: number; bounced: number; failed: number; deferred: number; oldest_deferred: string | null }>(sql`
    select count(*) filter (where d.state = 'sent' and d.updated_at > now() - interval '24 hours')::int as sent,
      count(*) filter (where d.state = 'bounced' and d.updated_at > now() - interval '24 hours')::int as bounced,
      count(*) filter (where d.state = 'failed' and d.updated_at > now() - interval '24 hours')::int as failed,
      count(*) filter (where d.state in ('queued', 'deferred', 'sending'))::int as deferred,
      min(coalesce(m.sent_at, m.received_at)) filter (where d.state in ('queued', 'deferred', 'sending')) as oldest_deferred
    from deliveries d join messages m on m.id = d.message_id join mailboxes b on b.id = m.mailbox_id where b.org_id = ${ctx.orgId}`)).rows;
  const stuckReasons = (await db.execute<{ reason: string; n: number }>(sql`
    select coalesce(left(d.last_error, 160), 'waiting') as reason, count(*)::int as n
    from deliveries d join messages m on m.id = d.message_id join mailboxes b on b.id = m.mailbox_id
    where d.state = 'deferred' and b.org_id = ${ctx.orgId} group by 1 order by 2 desc limit 5`)).rows;
  // Outgoing mail held by the server (its relay settings, or the relay refusing its login): the plain note only. The
  // details are the operator's (server log, OPERATOR_EMAIL): on a shared server this admin is a tenant.
  const { relayRefusing } = await import("../mail/relay-breaker");
  if (relayConfigProblem() || (await relayRefusing().catch(() => false))) problems.push({ level: "critical", text: ADMIN_RELAY_HELD });
  const stuckHours = dl?.oldest_deferred ? (now.getTime() - new Date(dl.oldest_deferred).getTime()) / 3600_000 : 0;
  if (stuckHours >= 1) {
    const one = dl!.deferred === 1, why = stuckReasons[0]?.reason;
    const key = one ? (why ? "1 outgoing message is waiting to be delivered, for {hours} hours ({reason})." : "1 outgoing message is waiting to be delivered, for {hours} hours.")
      : why ? "{n} outgoing messages are waiting to be delivered, the oldest for {hours} hours ({reason})." : "{n} outgoing messages are waiting to be delivered, the oldest for {hours} hours.";
    say(stuckHours >= 6 ? "critical" : "warning", key, { n: dl!.deferred, hours: Math.round(stuckHours), ...(why ? { reason: why } : {}) });
  }
  const total = (dl?.sent ?? 0) + (dl?.bounced ?? 0) + (dl?.failed ?? 0);
  if (total >= 20 && ((dl!.bounced + dl!.failed) / total) > 0.1) say("warning", "{percent}% of outgoing deliveries in the last day bounced or failed. Check Domains (SPF, DKIM) and the bounce reasons.", { percent: Math.round(((dl!.bounced + dl!.failed) / total) * 100) });

  // ---------------- storage
  const [st] = (await db.execute<{ used: string; quota: string; full: number }>(sql`
    select coalesce(sum(used_bytes), 0)::text as used, coalesce(sum(quota_bytes), 0)::text as quota,
      count(*) filter (where used_bytes >= quota_bytes * 0.95)::int as full from mailboxes where org_id = ${ctx.orgId} and disabled_at is null`)).rows;
  let diskFree: number | null = null, diskTotal: number | null = null;
  try { const s = await statfs(path.resolve(env().STORAGE_LOCAL_DIR)); diskFree = s.bavail * s.bsize; diskTotal = s.blocks * s.bsize; } catch { /* unknown */ }
  if (diskFree !== null && diskTotal && diskFree / diskTotal < 0.05) say("critical", "The mail storage disk is almost full ({gb} GB free).", { gb: Math.round(diskFree / 1024 ** 3) });
  else if (diskFree !== null && diskTotal && diskFree / diskTotal < 0.15) say("warning", "The mail storage disk is getting full ({percent}% free).", { percent: Math.round((diskFree / diskTotal) * 100) });
  if (st && st.full > 0) {
    if (st.full === 1) say("warning", "1 mailbox is at least 95% full; new mail to it will soon be refused.");
    else say("warning", "{n} mailboxes are at least 95% full; new mail to them will soon be refused.", { n: st.full });
  }

  // ---------------- backups
  const backups = await backupHealth();
  const backupAgeH = backups.lastSnapshotAt ? (now.getTime() - new Date(backups.lastSnapshotAt).getTime()) / 3600_000 : null;
  if (!backups.enabled) problems.push({ level: "warning", text: "Mailbox backups are turned off on this server (BACKUP=off)." });
  else if (backupAgeH !== null && backupAgeH > 36) say("warning", "The last mailbox backup was {hours} hours ago.", { hours: Math.round(backupAgeH) });

  // ---------------- directory sync saved without encryption, which production now refuses (directory/sync.ts)
  const dir = await db.query.directoryConfigs.findFirst({ where: eq(schema.directoryConfigs.orgId, ctx.orgId), columns: { url: true, startTls: true } });
  if (dir) {
    const { plaintextBlocked, DIRECTORY_PLAINTEXT_BLOCKED } = await import("../directory/sync");
    if (plaintextBlocked(dir)) problems.push({ level: "critical", text: DIRECTORY_PLAINTEXT_BLOCKED });
  }

  // ---------------- domains
  const domains = await db.select({ name: schema.domains.name, verifiedAt: schema.domains.verifiedAt, check: schema.domains.lastDnsCheck, dkim: schema.domains.dkimVerifiedAt })
    .from(schema.domains).where(and(eq(schema.domains.orgId, ctx.orgId), sql`${schema.domains.aliasOfDomainId} is null`));
  const domainIssues = domains.flatMap((d) => {
    const details = ((d.check as { details?: Record<string, { status: string }> } | null)?.details) ?? {};
    const bad = Object.entries(details).filter(([, v]) => v.status === "missing" || v.status === "wrong").map(([k]) => k);
    return !d.verifiedAt ? [{ name: d.name, issue: "not verified" }] : bad.length ? [{ name: d.name, issue: `DNS records need attention: ${bad.join(", ")}` }] : !d.dkim ? [{ name: d.name, issue: "outgoing mail isn't DKIM-signed" }] : [];
  });
  for (const d of domainIssues.slice(0, 3)) {
    if (d.issue === "not verified") say("warning", "{domain}: not verified.", { domain: d.name });
    else if (d.issue.startsWith("DNS records")) say("warning", "{domain}: DNS records need attention: {records}.", { domain: d.name, records: d.issue.slice("DNS records need attention: ".length) });
    else say("warning", "{domain}: outgoing mail isn't DKIM-signed.", { domain: d.name });
  }

  // ---------------- blocklists
  const listings = await listingsFor(ctx.orgId);
  for (const l of listings) {
    if (l.listedSince) say("critical", "{target} is on the {list} blocklist since {since}: some receivers will refuse or junk its mail. Find the cause (a compromised account, a bulk send), stop it, then ask {list} to delist it.", { target: l.target, list: l.list, since: l.listedSince.toISOString().slice(0, 10) });
    else say("critical", "{target} is on the {list} blocklist: some receivers will refuse or junk its mail. Find the cause (a compromised account, a bulk send), stop it, then ask {list} to delist it.", { target: l.target, list: l.list });
  }

  const [dbSize] = (await db.execute<{ size: string }>(sql`select pg_database_size(current_database())::text as size`)).rows;
  problems.sort((a, b) => (a.level === b.level ? 0 : a.level === "critical" ? -1 : 1));
  return {
    checkedAt: now.toISOString(), overall: problems.some((p) => p.level === "critical") ? "critical" : problems.length ? "warning" : "ok",
    problems, services,
    queue: { due: q?.due ?? 0, backlogMinutes, running: q?.running ?? 0, failed24h: q?.failed24 ?? 0, failedByQueue },
    deliveries: { sent24h: dl?.sent ?? 0, bounced24h: dl?.bounced ?? 0, failed24h: dl?.failed ?? 0, waiting: dl?.deferred ?? 0, oldestWaitingAt: dl?.oldest_deferred ?? null, waitingReasons: stuckReasons, outboundMode: env().OUTBOUND_MODE },
    storage: { usedBytes: Number(st?.used ?? 0), quotaBytes: Number(st?.quota ?? 0), nearlyFull: st?.full ?? 0, diskFreeBytes: diskFree, diskTotalBytes: diskTotal, databaseBytes: Number(dbSize?.size ?? 0) },
    backups: { enabled: backups.enabled, lastSnapshotAt: backups.lastSnapshotAt, freeBytes: backups.freeBytes },
    domains: domainIssues,
    blocklists: listings.map((l) => ({ target: l.target, list: l.list, since: l.listedSince, detail: l.detail })),
  };
}
