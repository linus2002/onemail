/**
 * Sending reputation.
 *
 * Warm-up: a new domain (or a new server IP) that suddenly sends a lot looks like a spammer to Gmail and
 * Microsoft. With warm-up on (Admin console → Domains), mail from the domain to outside recipients is
 * capped per day: startPerDay (default 50) on the first day, doubling every day, until the cap passes
 * 10,000 (about a week and a half), when warm-up ends by itself. Mail inside the organization isn't counted.
 *
 * Blocklists: the daily maintenance looks up the server's sending IPs (OUTBOUND_IPS, comma-separated;
 * needed in direct mode, a relay's IPs are the relay's business) and every verified domain in the
 * common DNS blocklists. A new listing notifies the organization's admins; Admin console → Status shows it.
 * Spamhaus refuses lookups through public resolvers (it answers 127.255.255.x): those are shown as "couldn't
 * check" rather than listed. Use your own resolver (DNS_SERVERS) or a Spamhaus DQS key in SPAMHAUS_DQS_KEY.
 */
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { dnsResolver } from "../platform/dns";
import { publish } from "../platform/realtime";
import { domainOf, normalizeEmail } from "./address";
import { orgDomainNames } from "./policy";

// ---------------------------------------------------------------- warm-up

export const WARMUP_DONE_AT = 10_000;
/** Today's cap for a domain warming up, or null when there is none (never started, or finished). */
export function warmupCap(w: { startedAt: string; startPerDay: number } | null | undefined, now = new Date()): number | null {
  if (!w) return null;
  const days = Math.max(0, Math.floor((now.getTime() - new Date(w.startedAt).getTime()) / 86400_000));
  const cap = w.startPerDay * 2 ** Math.min(days, 30);
  return cap >= WARMUP_DONE_AT ? null : cap;
}

/** Refuses a message that would take the From domain over today's warm-up cap for outside recipients. */
export async function assertWarmup(orgId: string, from: string, recipients: string[]) {
  const db = getDb();
  const domain = domainOf(normalizeEmail(from));
  const d = await db.query.domains.findFirst({ where: and(eq(schema.domains.orgId, orgId), eq(schema.domains.name, domain)) });
  const cap = warmupCap(d?.warmup);
  if (!d || cap === null) return;
  const internal = await orgDomainNames(orgId);
  const outside = recipients.filter((r) => !internal.has(domainOf(normalizeEmail(r)))).length;
  if (!outside) return;
  const [{ n }] = (await db.execute<{ n: number }>(sql`
    select count(*)::int as n from deliveries x join messages m on m.id = x.message_id join mailboxes b on b.id = m.mailbox_id
    where b.org_id = ${orgId} and m.from_address like ${`%@${domain.replace(/[\\%_]/g, "\\$&")}`} and m.sent_at > now() - interval '24 hours'
      and lower(split_part(x.recipient, '@', 2)) not in (${sql.join([...internal].map((x) => sql`${x}`), sql`, `)})`)).rows as [{ n: number }];
  // Sends scheduled for the next 24 hours count too (a merge schedules its batch ahead), so the cap isn't
  // overshot by mail that has no delivery yet.
  const [{ n: queued }] = (await db.execute<{ n: number }>(sql`
    select count(*)::int as n from messages m join mailboxes b on b.id = m.mailbox_id, jsonb_array_elements(m.to_list || m.cc_list || m.bcc_list) a
    where b.org_id = ${orgId} and m.from_address like ${`%@${domain.replace(/[\\%_]/g, "\\$&")}`} and m.sent_at is null
      and m.scheduled_send_at is not null and m.scheduled_send_at < now() + interval '24 hours'
      and lower(split_part(a->>'address', '@', 2)) not in (${sql.join([...internal].map((x) => sql`${x}`), sql`, `)})`)).rows as [{ n: number }];
  if (n + queued + outside > cap) {
    throw new AppError("rate_limited", `${domain} is warming up its sending reputation: it can send to ${cap} outside recipients today and has used ${n + queued}. Try again tomorrow, when the limit doubles.`);
  }
}

export async function setWarmup(ctx: { orgId: string; userId: string }, domainId: string, on: boolean, startPerDay = 50) {
  const db = getDb();
  const d = await db.query.domains.findFirst({ where: and(eq(schema.domains.id, domainId), eq(schema.domains.orgId, ctx.orgId)) });
  if (!d) throw notFound("Domain");
  const warmup = on ? { startedAt: new Date().toISOString(), startPerDay: Math.max(10, Math.min(1000, Math.round(startPerDay))) } : null;
  await db.update(schema.domains).set({ warmup }).where(eq(schema.domains.id, d.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.warmup", targetType: "domain", targetId: d.id, meta: { name: d.name, on } });
  return { warmup, capToday: warmupCap(warmup) };
}

// ---------------------------------------------------------------- blocklists

type List = { name: string; zone: string; kind: "ip" | "domain" };
const dqs = () => process.env.SPAMHAUS_DQS_KEY?.trim();
export function blocklists(): List[] {
  const key = dqs();
  return [
    { name: "Spamhaus ZEN", zone: key ? `${key}.zen.dq.spamhaus.net` : "zen.spamhaus.org", kind: "ip" },
    { name: "Barracuda", zone: "b.barracudacentral.org", kind: "ip" },
    { name: "SpamCop", zone: "bl.spamcop.net", kind: "ip" },
    { name: "Spamhaus DBL", zone: key ? `${key}.dbl.dq.spamhaus.net` : "dbl.spamhaus.org", kind: "domain" },
    { name: "SURBL", zone: "multi.surbl.org", kind: "domain" },
  ];
}

export type Lookup = (name: string) => Promise<string[]>;
const systemLookup: Lookup = (name) => dnsResolver().resolve4(name);

/** One blocklist lookup: listed (with the answer), not listed, or couldn't check. */
export async function checkListing(target: string, list: List, lookup: Lookup = systemLookup): Promise<{ listed: boolean; detail: string | null; checked: boolean }> {
  const query = list.kind === "ip" ? `${target.split(".").reverse().join(".")}.${list.zone}` : `${target}.${list.zone}`;
  try {
    const answers = await lookup(query);
    // 127.255.255.x (Spamhaus) and 127.0.0.1 (SURBL "blocked") mean the query was refused, not a listing.
    const real = answers.filter((a) => a.startsWith("127.") && !a.startsWith("127.255.255.") && !(list.zone.endsWith("surbl.org") && a === "127.0.0.1"));
    if (answers.length && !real.length) return { listed: false, detail: `The list refused the lookup (${answers[0]}); use your own DNS resolver`, checked: false };
    return { listed: real.length > 0, detail: real.join(", ") || null, checked: true };
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA") return { listed: false, detail: null, checked: true };
    return { listed: false, detail: `Lookup failed (${code ?? "error"})`, checked: false };
  }
}

/** Daily: every sending IP and verified domain against every list; admins hear about new listings. */
export async function runReputationChecks(lookup: Lookup = systemLookup, now = new Date()) {
  const db = getDb();
  const ips = (process.env.OUTBOUND_IPS ?? "").split(",").map((s) => s.trim()).filter((s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s));
  const domains = await db.select({ name: schema.domains.name, orgId: schema.domains.orgId }).from(schema.domains).where(isNotNull(schema.domains.verifiedAt));
  const targets: { target: string; kind: "ip" | "domain"; orgIds: string[] }[] = [
    ...ips.map((ip) => ({ target: ip, kind: "ip" as const, orgIds: [] })),
    ...domains.map((d) => ({ target: d.name.toLowerCase(), kind: "domain" as const, orgIds: [d.orgId] })),
  ];
  const newly: { target: string; list: string; orgIds: string[] }[] = [];
  for (const t of targets) {
    for (const list of blocklists().filter((l) => l.kind === t.kind)) {
      const r = await checkListing(t.target, list, lookup);
      if (!r.checked && !r.detail) continue;
      const prev = await db.query.reputationChecks.findFirst({ where: and(eq(schema.reputationChecks.target, t.target), eq(schema.reputationChecks.list, list.name)) });
      const listedSince = r.listed ? prev?.listedSince ?? now : null;
      await db.insert(schema.reputationChecks).values({ target: t.target, list: list.name, kind: t.kind, listed: r.listed, detail: r.detail, listedSince, checkedAt: now })
        .onConflictDoUpdate({ target: [schema.reputationChecks.target, schema.reputationChecks.list], set: { listed: r.listed, detail: r.detail, listedSince, checkedAt: now } });
      if (r.listed && !prev?.listed) newly.push({ target: t.target, list: list.name, orgIds: t.orgIds });
    }
  }
  for (const n of newly) {
    const orgIds = n.orgIds.length ? n.orgIds : (await db.select({ id: schema.organizations.id }).from(schema.organizations)).map((o) => o.id);
    const admins = await db.select({ userId: schema.orgMembers.userId }).from(schema.orgMembers)
      .where(and(inArray(schema.orgMembers.orgId, orgIds), inArray(schema.orgMembers.role, ["super_admin", "admin"]), eq(schema.orgMembers.status, "active")));
    const title = `${n.target} was added to the ${n.list} blocklist: mail from it may be rejected or go to spam`;
    for (const a of admins) {
      await db.insert(schema.notifications).values({ userId: a.userId, kind: "admin.blocklisted", title, body: "See Admin console → Status for what to do.", link: null });
      await publish({ type: "notification", userId: a.userId, title });
    }
  }
  return { checked: targets.length, newlyListed: newly.length };
}

/** Listings that matter to an organization: its domains, and the server's IPs. */
export async function listingsFor(orgId: string) {
  const domains = [...(await orgDomainNames(orgId))];
  const r = schema.reputationChecks;
  return getDb().select().from(r).where(and(eq(r.listed, true), sql`(${r.kind} = 'ip' or ${r.target} in (${sql.join((domains.length ? domains : [""]).map((d) => sql`${d}`), sql`, `)}))`));
}
