/**
 * TLS reports we send (RFC 8460): what happened when Relaymail delivered to a domain that publishes a
 * TLS policy (MTA-STS enforce, or DANE), so its operator learns about certificate or STARTTLS problems.
 *
 * Direct-to-MX delivery records each attempt (recordTlsSession); once a day, yesterday's results go to the
 * address in the domain's _smtp._tls TXT record (mailto: as an email with a gzip JSON attachment, or
 * https: as a POST). Reports are sent from TLSRPT_FROM (default noreply@SMTP_HOSTNAME).
 */
import { gzipSync } from "node:zlib";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import MailComposer from "nodemailer/lib/mail-composer";
import { getDb, schema } from "../db";
import { env } from "../env";
import { dnsResolver } from "../platform/dns";
import { isInternalAddress } from "../migration/source";

export type TlsPolicy = { type: "sts" | "tlsa"; strings: string[] };
const day = (d = new Date()) => d.toISOString().slice(0, 10);

/** Classifies a TLS failure into an RFC 8460 result type. */
export function resultType(err: unknown): string {
  const e = err as { resultType?: string; code?: string; message?: string };
  if (e.resultType) return e.resultType;
  const m = `${e.code ?? ""} ${e.message ?? ""}`;
  if (/CERT_HAS_EXPIRED|certificate has expired/i.test(m)) return "certificate-expired";
  if (/ERR_TLS_CERT_ALTNAME_INVALID|does not match certificate|altnames/i.test(m)) return "certificate-host-mismatch";
  if (/SELF_SIGNED|UNABLE_TO_VERIFY|unable to get (local )?issuer|self[- ]signed|not trusted/i.test(m)) return "certificate-not-trusted";
  if (/STARTTLS/i.test(m)) return "starttls-not-supported";
  if (/DANE/i.test(m)) return "validation-failure";
  return "validation-failure";
}

/** Counts one delivery attempt to a policy domain (never throws: reporting mustn't affect delivery). */
export async function recordTlsSession(domain: string, policy: TlsPolicy, mxHost: string, ok: boolean, failure?: string) {
  try {
    const db = getDb();
    const d = day();
    const host = mxHost.replace(/\.$/, "").toLowerCase();
    const key = and(eq(schema.tlsRptSessions.day, d), eq(schema.tlsRptSessions.domain, domain.toLowerCase()), eq(schema.tlsRptSessions.policyType, policy.type));
    await db.insert(schema.tlsRptSessions).values({ day: d, domain: domain.toLowerCase(), policyType: policy.type, policyStrings: policy.strings, mxHosts: [host] }).onConflictDoNothing();
    const row = (await db.query.tlsRptSessions.findFirst({ where: key }))!;
    const failures = [...row.failures];
    if (!ok) {
      const f = failures.find((x) => x.resultType === failure && x.mxHost === host);
      if (f) f.count++; else failures.push({ resultType: failure ?? "validation-failure", mxHost: host, count: 1 });
    }
    await db.update(schema.tlsRptSessions).set({
      success: ok ? sql`${schema.tlsRptSessions.success} + 1` : row.success, failures,
      mxHosts: row.mxHosts.includes(host) ? row.mxHosts : [...row.mxHosts, host], policyStrings: policy.strings,
    }).where(key);
  } catch (e) { console.warn("[tls-report] couldn't record a session", e); }
}

export type ReportTransport = { mail: (to: string, raw: Buffer, from: string) => Promise<void>; post: (url: string, body: Buffer) => Promise<number>; txt: (name: string) => Promise<string[][]> };

/** Builds one domain's report for a day (the JSON of RFC 8460 §4.4). */
export function buildReport(domain: string, d: string, rows: (typeof schema.tlsRptSessions.$inferSelect)[]) {
  const host = env().SMTP_HOSTNAME;
  return {
    "organization-name": process.env.TLSRPT_ORG_NAME ?? host,
    "date-range": { "start-datetime": `${d}T00:00:00Z`, "end-datetime": `${d}T23:59:59Z` },
    "contact-info": process.env.TLSRPT_CONTACT ?? `postmaster@${host}`,
    "report-id": `${d}_${domain}@${host}`,
    policies: rows.map((r) => ({
      policy: { "policy-type": r.policyType, "policy-string": r.policyStrings, "policy-domain": domain, "mx-host": r.mxHosts },
      summary: { "total-successful-session-count": r.success, "total-failure-session-count": r.failures.reduce((n, f) => n + f.count, 0) },
      ...(r.failures.length ? { "failure-details": r.failures.map((f) => ({ "result-type": f.resultType, "receiving-mx-hostname": f.mxHost, "failed-session-count": f.count })) } : {}),
    })),
  };
}

/** The rua= destinations of a domain's TLS-RPT record. */
export async function reportDestinations(domain: string, txt: ReportTransport["txt"]): Promise<string[]> {
  try {
    const records = (await txt(`_smtp._tls.${domain}`)).map((p) => p.join("")).filter((r) => /^v=TLSRPTv1\s*(;|$)/.test(r.trim()));
    if (records.length !== 1) return [];
    const rua = /(?:^|;)\s*rua\s*=\s*([^;]+)/i.exec(records[0]!)?.[1] ?? "";
    return rua.split(",").map((u) => u.trim()).filter((u) => /^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/i.test(u));
  } catch { return []; }
}

/** Daily: sends the reports for days before today that haven't been reported yet. */
export async function sendTlsReports(transport: ReportTransport) {
  const db = getDb();
  const pending = await db.select().from(schema.tlsRptSessions).where(and(lt(schema.tlsRptSessions.day, day()), isNull(schema.tlsRptSessions.reportedAt)));
  const groups = new Map<string, typeof pending>();
  for (const r of pending) groups.set(`${r.day}|${r.domain}`, [...(groups.get(`${r.day}|${r.domain}`) ?? []), r]);
  let sent = 0;
  for (const [k, rows] of groups) {
    const [d, domain] = k.split("|") as [string, string];
    const dests = await reportDestinations(domain, transport.txt);
    if (dests.length) {
      const report = buildReport(domain, d, rows);
      const gz = gzipSync(Buffer.from(JSON.stringify(report)));
      const host = env().SMTP_HOSTNAME;
      const start = Date.parse(`${d}T00:00:00Z`) / 1000, end = start + 86399;
      const filename = `${host}!${domain}!${start}!${end}!${report["report-id"].replace(/[^A-Za-z0-9._@-]/g, "_")}.json.gz`;
      const from = process.env.TLSRPT_FROM ?? `noreply@${host}`;
      for (const dest of dests) {
        try {
          if (dest.toLowerCase().startsWith("mailto:")) {
            const to = dest.slice(7).replace(/!.*$/, "");
            const raw = await new MailComposer({
              from, to, subject: `Report Domain: ${domain} Submitter: ${host} Report-ID: <${report["report-id"]}>`,
              text: `This is an aggregate TLS report from ${host}.`,
              headers: { "TLS-Report-Domain": domain, "TLS-Report-Submitter": host, "Auto-Submitted": "auto-generated" },
              attachments: [{ filename, content: gz, contentType: "application/tlsrpt+gzip" }],
            }).compile().build();
            await transport.mail(to, raw, from);
          } else {
            const u = new URL(dest);
            const { lookup } = await import("node:dns/promises");
            if ((await lookup(u.hostname, { all: true })).some((a) => isInternalAddress(a.address))) continue;
            await transport.post(dest, gz);
          }
          sent++;
        } catch (e) { console.warn(`[tls-report] ${domain} → ${dest}: ${(e as Error).message}`); }
      }
    }
    for (const r of rows) await db.update(schema.tlsRptSessions).set({ reportedAt: new Date() }).where(and(eq(schema.tlsRptSessions.day, r.day), eq(schema.tlsRptSessions.domain, r.domain), eq(schema.tlsRptSessions.policyType, r.policyType)));
  }
  // Keep 30 days of counts.
  await db.execute(sql`delete from tls_rpt_sessions where day < to_char(now() - interval '30 days', 'YYYY-MM-DD')`);
  return { sent };
}

export const systemReportTransport = (send: (raw: Buffer, env: { from: string; to: string[] }) => Promise<void>): ReportTransport => ({
  mail: (to, raw, from) => send(raw, { from, to: [to] }),
  post: async (url, body) => (await fetch(url, { method: "POST", headers: { "Content-Type": "application/tlsrpt+gzip" }, body: new Uint8Array(body), redirect: "error", signal: AbortSignal.timeout(20_000) })).status,
  txt: (name) => dnsResolver().resolveTxt(name),
});
