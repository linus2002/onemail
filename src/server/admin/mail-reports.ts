/**
 * DMARC aggregate reports (RFC 7489 §7.2) and SMTP TLS reports (RFC 8460) about our domains.
 *
 * Each domain's DMARC and TLS-RPT records point their rua= at reserved addresses on the domain
 * itself (dmarc-reports@ and tls-reports@), so receivers accept them without the cross-domain
 * authorization record RFC 7489 §7.1 requires. Mail to those addresses (when no mailbox, alias or
 * group uses them) is parsed here instead of being delivered to a mailbox: the attached report
 * (XML or JSON, raw, gzip or zip) is stored, and Admin console → Domains → Reports summarizes it.
 *
 * Reports are only kept for the domain they were addressed to (or its subdomains), are size-capped,
 * and are de-duplicated by reporter and report id, so resent or forged mail can't pile up.
 */
import { gunzipSync, inflateRawSync } from "node:zlib";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { DOMParser } from "@xmldom/xmldom";
import type { ParsedMail } from "mailparser";
import { getDb, schema } from "../db";
import { notFound } from "../platform/errors";
import { dnsResolver } from "../platform/dns";

export type ReportKind = "dmarc" | "tls";
const LOCAL_PART: Record<ReportKind, string> = { dmarc: "dmarc-reports", tls: "tls-reports" };
export const reportAddress = (kind: ReportKind, domain: string) => `${LOCAL_PART[kind]}@${domain.toLowerCase()}`;
/** Which report address a local part is, if any. */
export const reportKindOf = (localPart: string): ReportKind | null =>
  localPart.toLowerCase() === LOCAL_PART.dmarc ? "dmarc" : localPart.toLowerCase() === LOCAL_PART.tls ? "tls" : null;

/** Uncompressed size cap per report, and rows kept per DMARC report. */
const MAX_REPORT_BYTES = 20 * 1024 * 1024;
const MAX_ROWS = 10_000;
/** Reports are kept this long (enough for a year-on-year comparison). */
const KEEP_DAYS = 400;

// ---------------------------------------------------------------- unpacking

/** Files inside a zip archive (stored or deflated entries; enough for report attachments). */
export function unzip(buf: Buffer, maxBytes = MAX_REPORT_BYTES): { name: string; data: Buffer }[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("not a zip archive");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: { name: string; data: Buffer }[] = [];
  let total = 0;
  for (let n = 0; n < count && n < 20; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("corrupt zip directory");
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), rawSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error("corrupt zip entry");
    if (name.endsWith("/")) continue;
    // The sizes in the directory are the sender's claim: the budget counts what actually comes out.
    if (rawSize > maxBytes - total) throw new Error("report too large");
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const body = buf.subarray(start, start + size);
    const data = method === 0 ? Buffer.from(body) : method === 8 ? inflateRawSync(body, { maxOutputLength: maxBytes - total }) : null;
    if (!data) continue;
    total += data.length;
    if (total > maxBytes) throw new Error("report too large");
    out.push({ name, data });
  }
  return out;
}

const isGzip = (b: Buffer) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;
const isZip = (b: Buffer) => b.length > 4 && b.readUInt32LE(0) === 0x04034b50;

/** The report documents in a message: its attachments, uncompressed (zip archives expanded). */
function documents(parsed: ParsedMail): Buffer[] {
  const out: Buffer[] = [];
  // One budget for the whole message: ten attachments can't each expand to the limit.
  let left = MAX_REPORT_BYTES;
  for (const a of parsed.attachments.slice(0, 10)) {
    if (left <= 0) break;
    try {
      const b = a.content;
      const got = isZip(b) ? unzip(b, left).map((f) => f.data) : isGzip(b) ? [gunzipSync(b, { maxOutputLength: left })] : b.length <= left ? [b] : [];
      for (const d of got) { left -= d.length; out.push(d); }
    } catch (e) {
      console.warn(`[reports] couldn't unpack ${a.filename ?? "an attachment"}: ${(e as Error).message}`);
    }
  }
  // Some reporters put a JSON report in the body.
  if (!out.length && parsed.text?.trim().startsWith("{")) out.push(Buffer.from(parsed.text));
  return out;
}

// ---------------------------------------------------------------- DMARC

export type DmarcRow = { sourceIp: string; count: number; disposition: string; dkim: string; spf: string; headerFrom: string | null;
  dkimAuth: { domain: string; result: string; selector?: string }[]; spfAuth: { domain: string; result: string }[] };
export type DmarcReport = { reporter: string; reporterEmail: string | null; reportId: string; begin: Date; end: Date; domain: string; policy: Record<string, string>; rows: DmarcRow[] };

const child = (el: Element | null | undefined, name: string): Element | null => {
  if (!el) return null;
  for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 1 && (n as Element).localName === name) return n as Element;
  return null;
};
const children = (el: Element | null | undefined, name: string): Element[] => {
  const out: Element[] = [];
  if (el) for (let n = el.firstChild; n; n = n.nextSibling) if (n.nodeType === 1 && (n as Element).localName === name) out.push(n as Element);
  return out;
};
const text = (el: Element | null | undefined, ...path: string[]) => {
  let cur: Element | null | undefined = el;
  for (const p of path) cur = child(cur, p);
  return (cur?.textContent ?? "").trim();
};

/** Parses an aggregate report. Null when the document isn't one. */
export function parseDmarcReport(xml: string): DmarcReport | null {
  if (/<!DOCTYPE/i.test(xml)) return null; // never needed in a report; refused rather than parsed
  let failed = false;
  let doc;
  try {
    // Lenient: reporters' XML often has small mistakes; only a document that can't be read is dropped.
    doc = new DOMParser({ errorHandler: { warning: () => undefined, error: () => undefined, fatalError: () => { failed = true; } } }).parseFromString(xml, "text/xml");
  } catch {
    return null;
  }
  const root = doc?.documentElement as unknown as Element | null;
  if (failed || !root || root.localName !== "feedback") return null;
  const meta = child(root, "report_metadata"), pub = child(root, "policy_published");
  const reporter = text(meta, "org_name"), reportId = text(meta, "report_id"), domain = text(pub, "domain").toLowerCase();
  const begin = new Date(Number(text(meta, "date_range", "begin")) * 1000), end = new Date(Number(text(meta, "date_range", "end")) * 1000);
  if (!reporter || !reportId || !domain || Number.isNaN(begin.getTime()) || Number.isNaN(end.getTime())) return null;
  const policy: Record<string, string> = {};
  for (const k of ["p", "sp", "pct", "adkim", "aspf"]) { const v = text(pub, k); if (v) policy[k] = v.slice(0, 20); }
  const rows: DmarcRow[] = [];
  for (const r of children(root, "record").slice(0, MAX_ROWS)) {
    const row = child(r, "row"), auth = child(r, "auth_results");
    const count = Number(text(row, "count"));
    const sourceIp = text(row, "source_ip");
    if (!sourceIp || !Number.isFinite(count) || count < 0) continue;
    rows.push({
      sourceIp: sourceIp.slice(0, 64), count: Math.min(count, 2_000_000_000),
      disposition: text(row, "policy_evaluated", "disposition").toLowerCase().slice(0, 20) || "none",
      dkim: text(row, "policy_evaluated", "dkim").toLowerCase().slice(0, 20) || "none",
      spf: text(row, "policy_evaluated", "spf").toLowerCase().slice(0, 20) || "none",
      headerFrom: text(r, "identifiers", "header_from").toLowerCase().slice(0, 253) || null,
      dkimAuth: children(auth, "dkim").slice(0, 10).map((d) => ({ domain: text(d, "domain").slice(0, 253), result: text(d, "result").slice(0, 20), ...(text(d, "selector") ? { selector: text(d, "selector").slice(0, 63) } : {}) })),
      spfAuth: children(auth, "spf").slice(0, 10).map((s) => ({ domain: text(s, "domain").slice(0, 253), result: text(s, "result").slice(0, 20) })),
    });
  }
  return { reporter: reporter.slice(0, 200), reporterEmail: text(meta, "email").slice(0, 320) || null, reportId: reportId.slice(0, 200), begin, end, domain, policy, rows };
}

// ---------------------------------------------------------------- TLS-RPT

export type TlsPolicyResult = { policyType: string; policyDomain: string; success: number; failure: number; failures: { resultType: string; sendingMtaIp?: string; receivingMx?: string; count: number }[] };
export type TlsReport = { reporter: string; reportId: string; begin: Date; end: Date; policies: TlsPolicyResult[] };

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 2_000_000_000) : 0);
const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

export function parseTlsReport(json: string): TlsReport | null {
  let r: Record<string, unknown>;
  try { r = JSON.parse(json) as Record<string, unknown>; } catch { return null; }
  if (!r || typeof r !== "object") return null;
  const range = (r["date-range"] ?? {}) as Record<string, unknown>;
  const reporter = str(r["organization-name"], 200), reportId = str(r["report-id"], 200);
  const begin = new Date(str(range["start-datetime"], 40)), end = new Date(str(range["end-datetime"], 40));
  if (!reporter || !reportId || Number.isNaN(begin.getTime()) || Number.isNaN(end.getTime()) || !Array.isArray(r.policies)) return null;
  const policies = (r.policies as Record<string, unknown>[]).slice(0, 50).flatMap((p) => {
    const pol = (p?.policy ?? {}) as Record<string, unknown>, sum = (p?.summary ?? {}) as Record<string, unknown>;
    const policyDomain = str(pol["policy-domain"], 253).toLowerCase();
    if (!policyDomain) return [];
    return [{
      policyType: str(pol["policy-type"], 40) || "unknown", policyDomain,
      success: num(sum["total-successful-session-count"]), failure: num(sum["total-failure-session-count"]),
      failures: (Array.isArray(p["failure-details"]) ? (p["failure-details"] as Record<string, unknown>[]) : []).slice(0, 200).map((f) => ({
        resultType: str(f["result-type"], 60) || "unknown", count: num(f["failed-session-count"]),
        ...(str(f["sending-mta-ip"], 64) ? { sendingMtaIp: str(f["sending-mta-ip"], 64) } : {}),
        ...(str(f["receiving-mx-hostname"], 253) ? { receivingMx: str(f["receiving-mx-hostname"], 253) } : {}),
      })),
    }];
  });
  return { reporter, reportId, begin, end, policies };
}

// ---------------------------------------------------------------- storing

/** The report is about this domain (or one of its subdomains). */
const covers = (domain: string, about: string) => about === domain || about.endsWith(`.${domain}`);

/**
 * Stores the reports in a message sent to one of a domain's report addresses. Returns how many
 * were stored; anything that isn't a report for this domain is dropped.
 */
export async function ingestReportMail(kind: ReportKind, domainId: string, parsed: ParsedMail): Promise<number> {
  const db = getDb();
  const d = await db.query.domains.findFirst({ where: eq(schema.domains.id, domainId) });
  if (!d) return 0;
  let stored = 0;
  for (const doc of documents(parsed)) {
    const body = doc.toString("utf8");
    if (kind === "dmarc") {
      const r = parseDmarcReport(body);
      if (!r || !covers(d.name.toLowerCase(), r.domain)) continue;
      stored += await db.transaction(async (tx) => {
        const [row] = await tx.insert(schema.dmarcReports).values({ orgId: d.orgId, domainId: d.id, reporter: r.reporter, reporterEmail: r.reporterEmail, reportId: r.reportId, beginAt: r.begin, endAt: r.end, policy: r.policy })
          .onConflictDoNothing().returning({ id: schema.dmarcReports.id });
        if (!row) return 0; // already have it
        for (let i = 0; i < r.rows.length; i += 500) await tx.insert(schema.dmarcReportRecords).values(r.rows.slice(i, i + 500).map((x) => ({ reportId: row.id, ...x })));
        return 1;
      });
    } else {
      const r = parseTlsReport(body);
      if (!r) continue;
      for (const p of r.policies.filter((x) => covers(d.name.toLowerCase(), x.policyDomain))) {
        const [row] = await db.insert(schema.tlsReports).values({ orgId: d.orgId, domainId: d.id, reporter: r.reporter, reportId: r.reportId, beginAt: r.begin, endAt: r.end,
          policyType: p.policyType, successCount: p.success, failureCount: p.failure, failures: p.failures }).onConflictDoNothing().returning({ id: schema.tlsReports.id });
        if (row) stored++;
      }
    }
  }
  if (!stored) console.warn(`[reports] a message to ${reportAddress(kind, d.name)} held no ${kind === "dmarc" ? "DMARC" : "TLS"} report for ${d.name}`);
  return stored;
}

/** Maintenance: drop reports older than KEEP_DAYS. */
export async function purgeOldReports() {
  await getDb().execute(sql`delete from dmarc_reports where end_at < now() - make_interval(days => ${KEEP_DAYS})`);
  await getDb().execute(sql`delete from tls_reports where end_at < now() - make_interval(days => ${KEEP_DAYS})`);
}

// ---------------------------------------------------------------- summary for the admin console

/** Reverse DNS names of the busiest sources, best effort (a slow or missing name is left out). */
async function hostNames(ips: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await Promise.all(ips.map(async (ip) => {
    try {
      const names = await Promise.race([dnsResolver().reverse(ip), new Promise<string[]>((_, rej) => setTimeout(() => rej(new Error("timeout")), 1500))]);
      if (names[0]) out.set(ip, names[0]);
    } catch { /* no name */ }
  }));
  return out;
}

export async function reportSummary(orgId: string, domainId: string, days: number, opts: { lookupNames?: boolean } = {}) {
  const db = getDb();
  const d = await db.query.domains.findFirst({ where: and(eq(schema.domains.id, domainId), eq(schema.domains.orgId, orgId)) });
  if (!d) throw notFound("Domain");
  const since = new Date(Date.now() - days * 86400_000);
  const reports = db.select({ id: schema.dmarcReports.id }).from(schema.dmarcReports).where(and(eq(schema.dmarcReports.domainId, d.id), gte(schema.dmarcReports.endAt, since)));
  const r = schema.dmarcReportRecords;
  const passed = sql<number>`coalesce(sum(${r.count}) filter (where ${r.dkim} = 'pass' or ${r.spf} = 'pass'), 0)::int`;
  const [totals] = await db.select({ total: sql<number>`coalesce(sum(${r.count}), 0)::int`, passed }).from(r).where(inArray(r.reportId, reports));
  // The busiest sources, then which domains passed DKIM / SPF for them (a separate query, so the
  // per-result rows don't inflate the counts).
  const sources = await db.select({
    sourceIp: r.sourceIp, total: sql<number>`sum(${r.count})::int`, passed,
    quarantined: sql<number>`coalesce(sum(${r.count}) filter (where ${r.disposition} = 'quarantine'), 0)::int`,
    rejected: sql<number>`coalesce(sum(${r.count}) filter (where ${r.disposition} = 'reject'), 0)::int`,
  }).from(r).where(inArray(r.reportId, reports)).groupBy(r.sourceIp).orderBy(desc(sql`sum(${r.count})`)).limit(50);
  const ips = sources.map((s) => s.sourceIp);
  const authRows = ips.length ? (await db.execute<{ source_ip: string; dkim: string[] | null; spf: string[] | null }>(sql`
    select source_ip,
      (select array_agg(distinct a->>'domain') from dmarc_report_records x, jsonb_array_elements(x.dkim_auth) a
        where x.source_ip = t.source_ip and x.report_id in (select id from dmarc_reports where domain_id = ${d.id} and end_at >= ${since.toISOString()}::timestamptz) and a->>'result' = 'pass') as dkim,
      (select array_agg(distinct s->>'domain') from dmarc_report_records x, jsonb_array_elements(x.spf_auth) s
        where x.source_ip = t.source_ip and x.report_id in (select id from dmarc_reports where domain_id = ${d.id} and end_at >= ${since.toISOString()}::timestamptz) and s->>'result' = 'pass') as spf
    from unnest(array[${sql.join(ips.map((ip) => sql`${ip}`), sql`, `)}]::text[]) as t(source_ip)`)).rows : [];
  const auth = new Map(authRows.map((x) => [x.source_ip, x]));
  const names = opts.lookupNames === false ? new Map<string, string>() : await hostNames(ips.slice(0, 25));
  const dmarcList = await db.select({ reporter: schema.dmarcReports.reporter, beginAt: schema.dmarcReports.beginAt, endAt: schema.dmarcReports.endAt, policy: schema.dmarcReports.policy,
    messages: sql<number>`(select coalesce(sum(count), 0)::int from dmarc_report_records where report_id = ${schema.dmarcReports.id})` })
    .from(schema.dmarcReports).where(and(eq(schema.dmarcReports.domainId, d.id), gte(schema.dmarcReports.endAt, since))).orderBy(desc(schema.dmarcReports.endAt)).limit(20);

  const tlsRows = await db.select().from(schema.tlsReports).where(and(eq(schema.tlsReports.domainId, d.id), gte(schema.tlsReports.endAt, since))).orderBy(desc(schema.tlsReports.endAt)).limit(1000);
  const byResult = new Map<string, number>();
  for (const t of tlsRows) for (const f of t.failures) byResult.set(f.resultType, (byResult.get(f.resultType) ?? 0) + f.count);

  return {
    days,
    dmarc: {
      total: totals?.total ?? 0, passed: totals?.passed ?? 0, failed: (totals?.total ?? 0) - (totals?.passed ?? 0),
      sources: sources.map((s) => ({
        sourceIp: s.sourceIp, hostName: names.get(s.sourceIp) ?? null, total: s.total, passed: s.passed, failed: s.total - s.passed,
        quarantined: s.quarantined, rejected: s.rejected,
        dkimDomains: (auth.get(s.sourceIp)?.dkim ?? []).filter(Boolean), spfDomains: (auth.get(s.sourceIp)?.spf ?? []).filter(Boolean),
      })),
      reports: dmarcList,
    },
    tls: {
      success: tlsRows.reduce((n, t) => n + t.successCount, 0), failure: tlsRows.reduce((n, t) => n + t.failureCount, 0),
      failuresByType: [...byResult].map(([resultType, count]) => ({ resultType, count })).sort((a, b) => b.count - a.count),
      reports: tlsRows.slice(0, 20).map((t) => ({ reporter: t.reporter, beginAt: t.beginAt, endAt: t.endAt, policyType: t.policyType, success: t.successCount, failure: t.failureCount })),
    },
    addresses: { dmarc: reportAddress("dmarc", d.name), tls: reportAddress("tls", d.name) },
  };
}
