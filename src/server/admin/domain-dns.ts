/**
 * Domain DNS setup: the records an organization publishes for a domain, the live
 * check of those records, and DKIM keys.
 *
 * DKIM keys
 * - Outgoing mail is signed only once the active key's record has been found in DNS
 *   (dkimVerifiedAt), so receivers never see signatures they can't verify.
 * - Rotation creates a *next* key under a new selector. Mail stays signed with the
 *   active key until the next key's record is found; then the next key takes over
 *   and the old selector is reported as safe to remove a few days later.
 *
 * Checks run when an admin presses "Check DNS" and from the hourly maintenance job
 * (daily per domain, hourly while something is waiting on DNS).
 */
import { autoconfigRecords } from "../access/autoconfig";
import { generateKeyPairSync } from "node:crypto";
import { dnsResolver } from "../platform/dns";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { env } from "../env";
import { encryptSecret, keyedHash } from "../security/crypto";
import { bimiLogoUrl, bimiRecordFor, isBimiRecord, parseBimiRecord } from "../mail/bimi";
import { DEFAULT_MAX_AGE, fetchPolicyHttps, newPolicyId, parsePolicy, policyHost, servedPolicy, stsRecordId } from "../mail/mta-sts";
import { reportAddress } from "./mail-reports";

type Domain = typeof schema.domains.$inferSelect;
export type TxtResolver = (name: string) => Promise<string[][]>;
export type MxResolver = (name: string) => Promise<{ exchange: string; priority: number }[]>;
/** `policy` fetches https://mta-sts.<domain>/.well-known/mta-sts.txt (tests replace it). */
export type Resolvers = { txt: TxtResolver; mx: MxResolver; policy?: (domain: string) => Promise<string> };
// Through dnsResolver() so DNS_SERVERS applies (see platform/dns.ts).
const systemResolvers: Resolvers = {
  txt: (name) => dnsResolver().resolveTxt(name),
  mx: (name) => dnsResolver().resolveMx(name),
  policy: fetchPolicyHttps,
};

export type RecordKey = "ownership" | "mx" | "spf" | "dkim" | "dkimNext" | "dmarc" | "tlsrpt" | "mtaSts" | "mtaStsHost" | "bimi" | "autoconfig" | "autodiscover" | "srvImaps" | "srvSubmission";
/** ok: as recommended · warning: works, worth improving · missing · wrong: present but broken · error: lookup failed */
export type RecordStatus = "ok" | "warning" | "missing" | "wrong" | "error";
export type RecordCheck = { status: RecordStatus; note?: string };
export type DnsCheck = { [K in RecordKey]?: boolean } & { checkedAt: string; details: { [K in RecordKey]?: RecordCheck } };

/** A retired key's record can be removed this long after rotation (mail signed with it may still be in transit or re-checked). */
export const RETIRED_KEY_GRACE_MS = 7 * 24 * 3600_000;

const DKIM_BITS = 2048;
const NO_DATA = new Set(["ENODATA", "ENOTFOUND", "NXDOMAIN"]);

export function recordsFor(d: Domain) {
  const host = env().SMTP_HOSTNAME;
  const dkim = (selector: string, key: string) => ({ type: "TXT", name: `${selector}._domainkey.${d.name}`, value: `v=DKIM1; k=rsa; p=${key}` });
  return [
    { key: "ownership" as const, purpose: "Ownership verification", type: "TXT", name: d.name, value: d.verificationToken },
    { key: "mx" as const, purpose: "Receive mail", type: "MX", name: d.name, value: `10 ${host}` },
    { key: "spf" as const, purpose: "Sender policy (SPF)", type: "TXT", name: d.name, value: `v=spf1 mx a:${host} -all` },
    ...(d.dkimPublicKey ? [{ key: "dkim" as const, purpose: "Signing key (DKIM)", ...dkim(d.dkimSelector, d.dkimPublicKey) }] : []),
    ...(d.dkimNextSelector && d.dkimNextPublicKey ? [{ key: "dkimNext" as const, purpose: "New signing key (DKIM)", ...dkim(d.dkimNextSelector, d.dkimNextPublicKey) }] : []),
    { key: "dmarc" as const, purpose: "Reporting policy (DMARC)", type: "TXT", name: `_dmarc.${d.name}`, value: `v=DMARC1; p=quarantine; rua=mailto:${reportAddress("dmarc", d.name)}` },
    { key: "tlsrpt" as const, purpose: "TLS reporting (TLS-RPT)", type: "TXT", name: `_smtp._tls.${d.name}`, value: `v=TLSRPTv1; rua=mailto:${reportAddress("tls", d.name)}` },
    ...(d.mtaSts ? [
      { key: "mtaSts" as const, purpose: "Encryption policy (MTA-STS)", type: "TXT", name: `_mta-sts.${d.name}`, value: `v=STSv1; id=${d.mtaSts.id}` },
      { key: "mtaStsHost" as const, purpose: "MTA-STS policy address", type: "CNAME", name: `mta-sts.${d.name}`, value: policyHost() },
    ] : []),
    ...(bimiRecordFor(d) ? [{ key: "bimi" as const, purpose: "Brand logo (BIMI)", ...bimiRecordFor(d)! }] : []),
    // Optional: let mail apps set themselves up from an address (access/autoconfig.ts).
    ...autoconfigRecords(d.name),
  ];
}

/** The mailto: addresses of a reporting record's rua= tag, lowercased. */
export function ruaAddresses(record: string): string[] {
  const rua = /(?:^|;)\s*rua\s*=\s*([^;]*)/i.exec(record)?.[1] ?? "";
  return rua.split(",").map((u) => u.trim()).filter((u) => /^mailto:/i.test(u)).map((u) => u.slice(7).replace(/!.*$/, "").toLowerCase());
}

function checkTlsRpt(found: Lookup<string>, d: Domain): RecordCheck {
  if (found.error) return failed(found.error);
  const records = found.records.filter((r) => /^v=TLSRPTv1\s*(;|$)/.test(r.trim()));
  if (!records.length) return { status: "missing" };
  if (records.length > 1) return { status: "wrong", note: "There is more than one TLS-RPT record, so senders ignore them. Keep one." };
  const rua = ruaAddresses(records[0]!);
  if (!/(?:^|;)\s*rua\s*=/i.test(records[0]!)) return { status: "wrong", note: "The record has no rua= address, so nobody receives the reports." };
  return rua.includes(reportAddress("tls", d.name)) ? { status: "ok" }
    : { status: "ok", note: `Reports go to ${rua.join(", ") || "another address"}. Add mailto:${reportAddress("tls", d.name)} to see them under Reports.` };
}

/** MTA-STS: the TXT record carries the current policy id, and the policy file is served at mta-sts.<domain>. */
async function checkMtaSts(found: Lookup<string>, d: Domain, fetchPolicy: (domain: string) => Promise<string>): Promise<{ txt: RecordCheck; host: RecordCheck }> {
  const sts = d.mtaSts!;
  const stsRecords = found.records.filter((r) => /^v=STSv1/.test(r.trim()));
  const txt: RecordCheck = found.error ? failed(found.error)
    : !stsRecords.length ? { status: "missing" }
      : stsRecords.length > 1 ? { status: "wrong", note: "There is more than one MTA-STS record, so senders ignore the policy. Keep one." }
        : stsRecordId(stsRecords) === sts.id ? { status: "ok" }
          : { status: "wrong", note: `The record has ${stsRecordId(stsRecords) ? `id=${stsRecordId(stsRecords)}` : "no valid id"}. Publish id=${sts.id}, or senders keep using the old policy.` };
  let host: RecordCheck;
  try {
    const policy = parsePolicy(await fetchPolicy(d.name));
    const expected = await servedPolicy(sts);
    const mx = env().SMTP_HOSTNAME.toLowerCase();
    host = !policy ? { status: "wrong", note: `https://mta-sts.${d.name}/.well-known/mta-sts.txt doesn't hold a valid policy.` }
      : policy.mode !== expected.mode || !policy.mx.includes(mx) ? { status: "warning", note: "The policy served there isn't Bishnoi's current one. Point the name at this server only." }
        : expected.mode !== sts.mode ? { status: "warning", note: "Served as \"testing\" while incoming mail (SMTP) runs without a TLS certificate. It goes back to \"enforce\" once TLS works (Admin console → Status)." }
          : { status: "ok" };
  } catch (e) {
    host = { status: "missing", note: `Couldn't fetch https://mta-sts.${d.name}/.well-known/mta-sts.txt (${(e as Error).message}). Point the name at ${policyHost()} and give the web server a TLS certificate for it.` };
  }
  return { txt, host };
}

/** What the admin console shows about signing. */
export function dkimState(d: Domain) {
  return {
    selector: d.dkimSelector,
    status: !d.dkimPublicKey ? "none" as const : d.dkimVerifiedAt ? "signing" as const : "waiting" as const,
    nextSelector: d.dkimNextSelector,
    retired: d.dkimRetiredSelector && d.dkimRetiredAt
      ? { selector: d.dkimRetiredSelector, name: `${d.dkimRetiredSelector}._domainkey.${d.name}`, removableAfter: new Date(d.dkimRetiredAt.getTime() + RETIRED_KEY_GRACE_MS) }
      : null,
  };
}

// ---------------------------------------------------------------- checking
type Lookup<T> = { records: T[]; error?: string };
async function lookup<T>(fn: () => Promise<T[]>): Promise<Lookup<T>> {
  try {
    return { records: await fn() };
  } catch (e) {
    const code = (e as { code?: string }).code ?? "lookup failed";
    return NO_DATA.has(code) ? { records: [] } : { records: [], error: code };
  }
}
const failed = (error: string): RecordCheck => ({ status: "error", note: `The DNS lookup failed (${error}). Try again in a few minutes.` });

/** The p= value of a DKIM record (whitespace removed), or null when the text isn't a DKIM key record. */
function dkimKeyOf(record: string): string | null {
  const tags = new Map(record.split(";").map((t) => t.trim()).filter(Boolean).map((t) => {
    const i = t.indexOf("=");
    return i < 0 ? [t.toLowerCase(), ""] as const : [t.slice(0, i).trim().toLowerCase(), t.slice(i + 1).replace(/\s+/g, "")] as const;
  }));
  if (!tags.has("p") || (tags.has("v") && tags.get("v") !== "DKIM1")) return null;
  return tags.get("p")!;
}

function checkDkimRecord(found: Lookup<string>, key: string): RecordCheck {
  if (found.error) return failed(found.error);
  const keys = found.records.map(dkimKeyOf).filter((k): k is string => k !== null);
  if (keys.includes(key)) return { status: "ok" };
  if (!keys.length) return { status: "missing" };
  if (keys.every((k) => k === "")) return { status: "wrong", note: "The record has an empty key (p=), which marks the key as revoked. Publish the value above." };
  return { status: "wrong", note: "The record holds a different key. Replace its value with the one above." };
}

/**
 * BIMI: one record pointing at the uploaded logo (and certificate, if given), served over
 * https, with DMARC enforced (p=quarantine or reject, pct 100, subdomains not exempt):
 * receivers show no logo otherwise.
 */
function checkBimiRecord(found: Lookup<string>, d: Domain, dmarc: Map<string, string> | null): RecordCheck {
  if (found.error) return failed(found.error);
  const records = found.records.filter(isBimiRecord);
  if (!records.length) return { status: "missing" };
  if (records.length > 1) return { status: "wrong", note: "There is more than one BIMI record, so receivers ignore them. Keep one." };
  const tags = parseBimiRecord(records[0]!);
  const l = (tags.get("l") ?? "").trim();
  const want = bimiLogoUrl(d.id);
  if (!l) return { status: "wrong", note: "The record's l= is empty, which tells receivers not to show a logo. Use the value above." };
  const notes: string[] = [];
  if (l !== want) notes.push(`The record points at ${l}, not the logo uploaded here, so receivers show that one.`);
  if (!want.startsWith("https://")) notes.push("Receivers fetch logos only over https, but this server's address (APP_ORIGIN) is http.");
  const a = (tags.get("a") ?? "").trim();
  if (d.bimi?.certUrl && a !== d.bimi.certUrl) notes.push("The record doesn't list the certificate address entered here (a=).");
  const p = dmarc?.get("p")?.toLowerCase(), sp = dmarc?.get("sp")?.toLowerCase(), pct = dmarc?.get("pct");
  if (!dmarc || (p !== "quarantine" && p !== "reject")) notes.push("Receivers show the logo only once DMARC is p=quarantine or p=reject.");
  else if (pct !== undefined && pct.trim() !== "100") notes.push(`DMARC applies to ${pct}% of mail (pct=${pct}); receivers need 100% before showing the logo.`);
  else if (sp === "none") notes.push("DMARC exempts subdomains (sp=none); receivers need it enforced for them too.");
  if (notes.length) return { status: "warning", note: notes.join(" ") };
  return a ? { status: "ok" } : { status: "ok", note: "Yahoo and others show the logo now. Gmail and Apple Mail also need a mark certificate (VMC or CMC)." };
}

export async function checkDomainDns(d: Domain, resolvers: Resolvers = systemResolvers): Promise<DnsCheck> {
  const host = env().SMTP_HOSTNAME.toLowerCase().replace(/\.$/, "");
  const relay = env().SMTP_RELAY_HOST;
  const txt = (name: string) => lookup(async () => (await resolvers.txt(name)).map((parts) => parts.join("")));
  const [root, mx, dkim, next, dmarc, bimi, tlsrpt, mtaSts] = await Promise.all([
    txt(d.name),
    lookup(() => resolvers.mx(d.name)),
    d.dkimPublicKey ? txt(`${d.dkimSelector}._domainkey.${d.name}`) : Promise.resolve(null),
    d.dkimNextSelector && d.dkimNextPublicKey ? txt(`${d.dkimNextSelector}._domainkey.${d.name}`) : Promise.resolve(null),
    txt(`_dmarc.${d.name}`),
    d.bimi ? txt(`default._bimi.${d.name}`) : Promise.resolve(null),
    txt(`_smtp._tls.${d.name}`),
    d.mtaSts ? txt(`_mta-sts.${d.name}`) : Promise.resolve(null),
  ]);
  const details: DnsCheck["details"] = {};

  // Ownership. Once verified, the token record may be removed.
  details.ownership = root.records.includes(d.verificationToken) ? { status: "ok" }
    : d.verifiedAt ? { status: "ok", note: "Verified. This record is no longer needed." }
      : root.error ? failed(root.error) : { status: "missing" };

  // MX: ours, and ours first.
  const exchange = (x: string) => x.toLowerCase().replace(/\.$/, "");
  if (mx.error) details.mx = failed(mx.error);
  else if (!mx.records.length) details.mx = { status: "missing" };
  else {
    const ours = mx.records.filter((r) => exchange(r.exchange) === host);
    const best = Math.min(...mx.records.map((r) => r.priority));
    const others = [...new Set(mx.records.filter((r) => exchange(r.exchange) !== host).map((r) => exchange(r.exchange)))];
    details.mx = !ours.length ? { status: "wrong", note: `Mail for this domain goes to ${others.join(", ")}, not to ${host}.` }
      : ours.some((r) => r.priority === best) ? (others.length ? { status: "warning", note: `${others.join(", ")} also receive mail for this domain, so some mail may not reach Bishnoi.` } : { status: "ok" })
        : { status: "warning", note: `${others.join(", ")} has a lower preference number, so mail goes there first and reaches ${host} only as a fallback.` };
  }

  // SPF: exactly one record, not +all, and it authorizes this server.
  const spfs = root.records.filter((r) => /^v=spf1(\s|$)/i.test(r.trim()));
  if (root.error) details.spf = failed(root.error);
  else if (!spfs.length) details.spf = { status: "missing" };
  else if (spfs.length > 1) details.spf = { status: "wrong", note: `There are ${spfs.length} SPF records. Receivers treat that as an error and ignore all of them: merge them into one.` };
  else {
    const terms = spfs[0]!.trim().toLowerCase().split(/\s+/).slice(1);
    const mechanism = (t: string) => t.replace(/^[+\-~?]/, "");
    if (terms.some((t) => t === "all" || t === "+all")) details.spf = { status: "wrong", note: "It ends with +all, which lets any server send mail as this domain. Use -all or ~all." };
    else if (relay) details.spf = { status: "ok", note: `Outgoing mail leaves through ${relay}: make sure this record includes that provider.` };
    else {
      const authorizes = terms.map(mechanism).some((t) => t === `a:${host}` || t === `include:${host}` || (t === "mx" && details.mx?.status !== "wrong" && details.mx?.status !== "missing"));
      const others = terms.map(mechanism).some((t) => /^(ip4|ip6|include|a|mx|exists|redirect)[:=]/.test(t) || t === "a" || t === "mx");
      details.spf = authorizes ? { status: "ok" }
        : others ? { status: "warning", note: `Couldn't confirm that it covers ${host}. If it doesn't, add a:${host}.` }
          : { status: "wrong", note: `It doesn't list ${host}, so receivers may reject mail sent from Bishnoi. Add a:${host}.` };
    }
  }

  if (dkim && d.dkimPublicKey) details.dkim = checkDkimRecord(dkim, d.dkimPublicKey);
  if (next && d.dkimNextPublicKey) details.dkimNext = checkDkimRecord(next, d.dkimNextPublicKey);

  // DMARC: one record with a policy; p=none only monitors.
  let dmarcTags: Map<string, string> | null = null;
  const dmarcs = dmarc.records.filter((r) => /^v=DMARC1\s*(;|$)/i.test(r.trim()));
  if (dmarc.error) details.dmarc = failed(dmarc.error);
  else if (!dmarcs.length) details.dmarc = { status: "missing" };
  else if (dmarcs.length > 1) details.dmarc = { status: "wrong", note: "There is more than one DMARC record, so receivers ignore DMARC for this domain. Keep one." };
  else {
    dmarcTags = parseBimiRecord(dmarcs[0]!); // same tag=value; syntax
    const p = /(?:^|;)\s*p\s*=\s*([a-z]+)/i.exec(dmarcs[0]!)?.[1]?.toLowerCase();
    details.dmarc = !p ? { status: "wrong", note: "The record has no p= policy, so receivers ignore it." }
      : p === "none" ? { status: "warning", note: "p=none only collects reports: forged mail is still delivered. Move to p=quarantine once the reports look clean." }
        : p === "quarantine" || p === "reject" ? { status: "ok" } : { status: "wrong", note: `p=${p} isn't a valid policy (none, quarantine or reject).` };
    // Aggregate reports show up under Reports only when they come to us.
    const ours = reportAddress("dmarc", d.name);
    if (p && (details.dmarc.status === "ok" || details.dmarc.status === "warning") && !ruaAddresses(dmarcs[0]!).includes(ours)) {
      const extra = `Add mailto:${ours} to rua= to see DMARC reports for this domain in Bishnoi.`;
      details.dmarc = { ...details.dmarc, note: details.dmarc.note ? `${details.dmarc.note} ${extra}` : extra };
    }
  }

  details.tlsrpt = checkTlsRpt(tlsrpt, d);
  if (mtaSts && d.mtaSts) {
    const r = await checkMtaSts(mtaSts, d, resolvers.policy ?? fetchPolicyHttps);
    details.mtaSts = r.txt;
    details.mtaStsHost = r.host;
  }

  if (bimi && d.bimi) details.bimi = checkBimiRecord(bimi, d, dmarc.error ? null : dmarcTags);

  const check: DnsCheck = { checkedAt: new Date().toISOString(), details };
  for (const [k, v] of Object.entries(details) as [RecordKey, RecordCheck][]) check[k] = v.status === "ok" || v.status === "warning";
  return check;
}

/** Store a check and act on it: verify ownership, start signing, finish a key rotation. */
export async function applyDnsCheck(d: Domain, check: DnsCheck, actorUserId: string | null) {
  const db = getDb();
  const set: Partial<typeof schema.domains.$inferInsert> = { lastDnsCheck: check };
  const events: { action: string; meta?: Record<string, unknown> }[] = [];
  if (check.ownership && !d.verifiedAt) {
    set.verifiedAt = new Date();
    events.push({ action: "admin.domain.verified" });
  }
  if (check.dkim && d.dkimPublicKey && !d.dkimVerifiedAt) {
    set.dkimVerifiedAt = new Date();
    events.push({ action: "admin.domain.dkim_active", meta: { selector: d.dkimSelector } });
  }
  if (check.dkimNext && d.dkimNextSelector && d.dkimNextPublicKey && d.dkimNextPrivateKeyEnc) {
    Object.assign(set, {
      dkimSelector: d.dkimNextSelector, dkimPublicKey: d.dkimNextPublicKey, dkimPrivateKeyEnc: d.dkimNextPrivateKeyEnc, dkimVerifiedAt: new Date(),
      dkimNextSelector: null, dkimNextPublicKey: null, dkimNextPrivateKeyEnc: null,
      ...(d.dkimPublicKey ? { dkimRetiredSelector: d.dkimSelector, dkimRetiredAt: new Date() } : {}),
    });
    events.push({ action: "admin.domain.dkim_active", meta: { selector: d.dkimNextSelector, replaced: d.dkimSelector } });
  }
  // Conditional on the key we checked, so a rotation started meanwhile isn't overwritten.
  await db.update(schema.domains).set(set).where(and(
    eq(schema.domains.id, d.id),
    d.dkimNextSelector ? eq(schema.domains.dkimNextSelector, d.dkimNextSelector) : isNull(schema.domains.dkimNextSelector),
    d.dkimPublicKey ? eq(schema.domains.dkimPublicKey, d.dkimPublicKey) : isNull(schema.domains.dkimPublicKey),
  ));
  for (const e of events) await audit({ orgId: d.orgId, actorUserId, action: e.action, targetType: "domain", targetId: d.id, meta: { name: d.name, ...e.meta } });
}

// ---------------------------------------------------------------- claiming a domain someone else hasn't verified
/**
 * The ownership record an organization publishes to claim a domain another organization added but never verified.
 * Fixed per organization and domain (keyed with the server's secret), so it can be shown before the domain is added.
 */
export const claimToken = (orgId: string, name: string) => `bishnoi-verify=${keyedHash("domain-claim", `${orgId}:${name.toLowerCase()}`).slice(0, 32)}`;

/**
 * Adding a domain that another organization holds unverified: whoever proves ownership in DNS takes it. The other
 * claim is removed only if it is still unverified and nothing uses it yet (no mailboxes, groups, aliases or alias
 * domains on it); a verified domain is never taken. Returns the new domain row (already verified), or throws a
 * conflict that says which record to publish.
 */
export async function claimUnverifiedDomain(ctx: Actor, name: string, resolvers: Pick<Resolvers, "txt"> = systemResolvers) {
  const db = getDb();
  const held = await db.query.domains.findFirst({ where: eq(schema.domains.name, name) });
  if (!held || held.orgId === ctx.orgId || held.verifiedAt) throw new AppError("conflict", "This domain is already registered");
  const inUse = async (tx: Pick<typeof db, "execute">) => (await tx.execute(sql`
    select 1 where exists (select 1 from mailboxes where domain_id = ${held.id})
      or exists (select 1 from mail_groups where domain_id = ${held.id})
      or exists (select 1 from domains where alias_of_domain_id = ${held.id})
      or exists (select 1 from mailbox_aliases where address like ${"%@" + name})`)).rows.length > 0;
  if (await inUse(db)) throw new AppError("conflict", "This domain is already registered");
  const token = claimToken(ctx.orgId, name);
  const found = await resolvers.txt(name).then((rows) => rows.map((r) => r.join("")), () => [] as string[]);
  if (!found.includes(token)) throw new AppError("conflict", `Another organization added ${name} but hasn't verified it. To claim it, publish a TXT record on ${name} with the value ${token}, then add the domain again.`);
  const d = await db.transaction(async (tx) => {
    // Still unverified and unused, checked again under a lock on the row.
    const again = (await tx.execute(sql`select verified_at from domains where id = ${held.id} for update`)).rows[0] as { verified_at: Date | null } | undefined;
    if (!again || again.verified_at || await inUse(tx)) throw new AppError("conflict", "This domain is already registered");
    await tx.delete(schema.domains).where(eq(schema.domains.id, held.id));
    const [row] = await tx.insert(schema.domains).values({ orgId: ctx.orgId, name, verificationToken: token, verifiedAt: new Date() }).returning();
    await audit({ orgId: held.orgId, action: "admin.domain.claimed_elsewhere", targetType: "domain", targetId: held.id, meta: { name } }, tx);
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.claim", targetType: "domain", targetId: row!.id, meta: { name, from: held.orgId } }, tx);
    return row!;
  });
  return d;
}

async function domainOf(orgId: string, domainId: string) {
  const d = await getDb().query.domains.findFirst({ where: and(eq(schema.domains.id, domainId), eq(schema.domains.orgId, orgId)) });
  if (!d) throw notFound("Domain");
  return d;
}

type Actor = { orgId: string; userId: string };

export async function verifyDomain(ctx: Actor, domainId: string, resolvers: Resolvers = systemResolvers) {
  const d = await domainOf(ctx.orgId, domainId);
  const check = await checkDomainDns(d, resolvers);
  await applyDnsCheck(d, check, ctx.userId);
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.verify", targetType: "domain", targetId: d.id, meta: { name: d.name, ...Object.fromEntries(Object.entries(check.details).map(([k, v]) => [k, v.status])) } });
  return check;
}

function newKey() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: DKIM_BITS, publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  return { publicKey: publicKey.toString("base64"), privateKeyEnc: encryptSecret(privateKey) };
}
const newSelector = () => `rm${Date.now().toString(36)}`;

/**
 * Create the domain's first key, or start a rotation. A key nobody has published yet
 * (not signing) is simply replaced; a signing key gets a *next* key instead, which takes
 * over once its record is found.
 */
export async function generateDkim(ctx: Actor, domainId: string) {
  const d = await domainOf(ctx.orgId, domainId);
  const key = newKey();
  if (d.dkimPublicKey && d.dkimVerifiedAt) {
    const selector = d.dkimNextSelector ?? newSelector();
    await getDb().update(schema.domains).set({ dkimNextSelector: selector, dkimNextPublicKey: key.publicKey, dkimNextPrivateKeyEnc: key.privateKeyEnc }).where(eq(schema.domains.id, d.id));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.dkim_rotate", targetType: "domain", targetId: d.id, meta: { name: d.name, selector } });
    return { selector, rotation: true };
  }
  await getDb().update(schema.domains).set({ dkimPublicKey: key.publicKey, dkimPrivateKeyEnc: key.privateKeyEnc, dkimVerifiedAt: null }).where(eq(schema.domains.id, d.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.dkim_generate", targetType: "domain", targetId: d.id, meta: { name: d.name, selector: d.dkimSelector } });
  return { selector: d.dkimSelector, rotation: false };
}

/**
 * Turns the domain's MTA-STS policy on (testing or enforce) or off. Every change gets a new policy id,
 * which the admin publishes in the _mta-sts record so senders fetch the new policy.
 * Testing is cached by senders for a day, enforce for a week.
 */
export async function setMtaSts(ctx: Actor, domainId: string, mode: "off" | "testing" | "enforce") {
  const d = await domainOf(ctx.orgId, domainId);
  if (d.aliasOfDomainId && mode !== "off") throw new AppError("invalid_input", "An alias domain's mail goes to the domain it points to; set MTA-STS there");
  if (mode !== "off" && !d.verifiedAt) throw new AppError("invalid_input", "Verify the domain first");
  const warnings: string[] = [];
  if (mode === "enforce" && !(env().SMTP_TLS_KEY && env().SMTP_TLS_CERT)) {
    warnings.push("This server's incoming mail service has no TLS certificate configured (SMTP_TLS_KEY / SMTP_TLS_CERT). With an enforced policy, senders that honour it won't deliver until it has one valid for " + env().SMTP_HOSTNAME + ".");
  }
  const mtaSts = mode === "off" ? null : { mode, id: newPolicyId(), maxAge: mode === "enforce" ? DEFAULT_MAX_AGE : 86_400 };
  await getDb().update(schema.domains).set({ mtaSts }).where(eq(schema.domains.id, d.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.mta_sts", targetType: "domain", targetId: d.id, meta: { name: d.name, mode } });
  return { mtaSts, warnings };
}

/** Abandon a rotation that hasn't completed: the active key keeps signing. */
export async function cancelDkimRotation(ctx: Actor, domainId: string) {
  const d = await domainOf(ctx.orgId, domainId);
  if (!d.dkimNextSelector) throw new AppError("invalid_input", "There is no key rotation in progress");
  await getDb().update(schema.domains).set({ dkimNextSelector: null, dkimNextPublicKey: null, dkimNextPrivateKeyEnc: null }).where(eq(schema.domains.id, d.id));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.domain.dkim_rotate_cancel", targetType: "domain", targetId: d.id, meta: { name: d.name, selector: d.dkimNextSelector } });
}

/**
 * Maintenance: re-check domains in the background. Hourly for domains waiting on DNS
 * (unverified, a key not yet signing, a rotation), daily for the rest. Failures are
 * stored with the check, never thrown.
 */
export async function recheckDomains(opts: { resolvers?: Resolvers; limit?: number; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const checked = sql`(${schema.domains.lastDnsCheck}->>'checkedAt')::timestamptz`;
  const waiting = or(isNull(schema.domains.verifiedAt), and(isNotNull(schema.domains.dkimPublicKey), isNull(schema.domains.dkimVerifiedAt)), isNotNull(schema.domains.dkimNextSelector));
  const due = await getDb().select().from(schema.domains).where(or(
    isNull(schema.domains.lastDnsCheck),
    sql`${checked} < ${new Date(now.getTime() - 24 * 3600_000).toISOString()}::timestamptz`,
    and(waiting, sql`${checked} < ${new Date(now.getTime() - 55 * 60_000).toISOString()}::timestamptz`),
  )).orderBy(sql`${checked} nulls first`).limit(opts.limit ?? 100);
  for (const d of due) {
    try {
      await applyDnsCheck(d, await checkDomainDns(d, opts.resolvers), null);
    } catch (e) {
      console.error(`[dns] checking ${d.name} failed`, e);
    }
  }
  return due.length;
}
