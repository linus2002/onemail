/**
 * MTA-STS (RFC 8461), both directions.
 *
 * Our domains: an admin turns on a policy per domain (testing or enforce). We publish
 *   _mta-sts.<domain>  TXT   v=STSv1; id=<id>
 *   mta-sts.<domain>   CNAME <the web app's host>     (needs a TLS certificate for that name)
 * and the web app serves https://mta-sts.<domain>/.well-known/mta-sts.txt (see policyResponse),
 * telling other servers to deliver to our MX only over TLS with a valid certificate.
 *
 * Domains we send to (direct-to-MX delivery only; a relay applies its own policy): before
 * connecting, look up the recipient domain's policy (cached until max_age, kept when DNS or the
 * policy server is unreachable). With mode=enforce, only MX hosts the policy lists are used, and
 * only over TLS with a certificate valid for the host name; anything else is a temporary failure
 * (the message is retried, never sent in the clear).
 */
import { eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { env } from "../env";
import { dnsResolver } from "../platform/dns";
import { inboundTlsMissing } from "../platform/heartbeat";

export type StsMode = "enforce" | "testing" | "none";
export type StsPolicy = { mode: StsMode; mx: string[]; maxAge: number };

/** RFC 8461 §3.2: at most one year. Senders refresh before it runs out. */
export const MAX_AGE_LIMIT = 31_557_600;
/** What we publish: one week, the RFC's suggestion for a policy that has settled. */
export const DEFAULT_MAX_AGE = 604_800;
const MAX_POLICY_BYTES = 64 * 1024;

// ---------------------------------------------------------------- parsing

/** The id= of the domain's single v=STSv1 TXT record, or null (none, several, or malformed: RFC 8461 §3.1). */
export function stsRecordId(records: string[]): string | null {
  const sts = records.filter((r) => /^v=STSv1\s*(;|$)/.test(r.trim()));
  if (sts.length !== 1) return null;
  const id = /(?:^|;)\s*id\s*=\s*([A-Za-z0-9]{1,32})\s*(?:;|$)/.exec(sts[0]!)?.[1];
  return id ?? null;
}

/** Parses a policy file. Null when it isn't a valid STSv1 policy. */
export function parsePolicy(text: string): StsPolicy | null {
  const fields = new Map<string, string[]>();
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    fields.set(k, [...(fields.get(k) ?? []), v]);
  }
  if (fields.get("version")?.[0] !== "STSv1") return null;
  const mode = fields.get("mode")?.[0];
  if (mode !== "enforce" && mode !== "testing" && mode !== "none") return null;
  const maxAge = Number(fields.get("max_age")?.[0]);
  if (!Number.isInteger(maxAge) || maxAge < 0) return null;
  const mx = (fields.get("mx") ?? []).map((m) => m.toLowerCase().replace(/\.$/, "")).filter(Boolean);
  if (mode !== "none" && !mx.length) return null;
  return { mode, mx, maxAge: Math.min(maxAge, MAX_AGE_LIMIT) };
}

/** RFC 8461 §4.1: an exact name, or "*.example.com" matching exactly one more label on the left. */
export function mxMatches(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase().replace(/\.$/, ""), h = host.toLowerCase().replace(/\.$/, "");
  if (!p.startsWith("*.")) return p === h;
  const rest = p.slice(2);
  const dot = h.indexOf(".");
  return dot > 0 && h.slice(dot + 1) === rest;
}

// ---------------------------------------------------------------- our policies

/** A policy id: changes each time the policy does. Digits only fit the id syntax (1–32 alphanumerics). */
export const newPolicyId = (now = new Date()) => now.toISOString().replace(/\D/g, "").slice(0, 14);

/** The policy file for one of our domains. */
export function policyText(policy: { mode: "testing" | "enforce"; maxAge: number }): string {
  return [`version: STSv1`, `mode: ${policy.mode}`, `mx: ${env().SMTP_HOSTNAME.toLowerCase()}`, `max_age: ${policy.maxAge}`, ``].join("\r\n");
}

/** The web app's host name: where mta-sts.<domain> must point. */
export const policyHost = () => new URL(env().APP_ORIGIN).hostname;

/**
 * Answers GET /.well-known/mta-sts.txt by host name: mta-sts.<domain> serves <domain>'s policy.
 * Null when the host isn't one of ours with a policy turned on.
 */
export async function policyForHost(host: string | null): Promise<string | null> {
  const name = (host ?? "").toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!name.startsWith("mta-sts.")) return null;
  const d = await getDb().query.domains.findFirst({ where: eq(schema.domains.name, name.slice("mta-sts.".length)) });
  if (!d?.mtaSts || !d.verifiedAt) return null;
  return policyText(await servedPolicy(d.mtaSts));
}

/** How long a policy downgraded to "testing" may be cached: a day, so senders pick up "enforce" again soon after. */
export const DOWNGRADED_MAX_AGE = 86_400;

/**
 * The policy actually served for a domain. While inbound SMTP runs without TLS (its certificate can't be read, as its
 * heartbeat reports), "enforce" would make senders that honor MTA-STS (Gmail, Microsoft) refuse to deliver at all, so
 * it is served as "testing" (deliver anyway, report the failure) with a short max_age until TLS works again. Senders
 * that cached the enforce policy before keep it until it expires or the policy id changes.
 */
export async function servedPolicy(policy: { mode: "testing" | "enforce"; maxAge: number }, tlsMissing?: boolean): Promise<{ mode: "testing" | "enforce"; maxAge: number }> {
  if (policy.mode !== "enforce") return policy;
  const missing = tlsMissing ?? await inboundTlsMissing().catch(() => false);
  return missing ? { mode: "testing", maxAge: Math.min(policy.maxAge, DOWNGRADED_MAX_AGE) } : policy;
}

// ---------------------------------------------------------------- domains we send to

export type StsDeps = {
  txt: (name: string) => Promise<string[][]>;
  /** Fetches the policy file: its text, or throws. */
  fetchPolicy: (domain: string) => Promise<string>;
  now?: () => Date;
};

/** HTTPS GET of the policy: valid certificate, no redirects (RFC 8461 §3.3), 200 text/plain, size-capped. */
export async function fetchPolicyHttps(domain: string): Promise<string> {
  const { safeRequest } = await import("../platform/safe-http");
  const res = await safeRequest(`https://mta-sts.${domain}/.well-known/mta-sts.txt`, { timeoutMs: 15_000, maxBytes: MAX_POLICY_BYTES, headers: { "User-Agent": "Bishnoi MTA-STS" } });
  if (res.status !== 200) throw new Error(`policy server answered ${res.status}`);
  if (!/^text\/plain\b/i.test(String(res.headers["content-type"] ?? ""))) throw new Error("policy is not text/plain");
  return res.body.toString("utf8");
}

const systemDeps: StsDeps = { txt: (name) => dnsResolver().resolveTxt(name), fetchPolicy: fetchPolicyHttps };
let deps: StsDeps = systemDeps;
/** Tests: replace DNS and the policy fetch (null restores the real ones). */
export function setStsDeps(d: StsDeps | null) { deps = d ?? systemDeps; }

/**
 * The domain's MTA-STS policy for this delivery, or null (no policy, or mode none).
 * Follows RFC 8461 §5: an unexpired cached policy with the published id is used as is; a new id is
 * fetched; when DNS or the fetch fails, an unexpired cached policy still applies.
 */
export async function stsPolicyFor(domain: string): Promise<StsPolicy | null> {
  const d = domain.toLowerCase();
  const now = deps.now?.() ?? new Date();
  const db = getDb();
  const row = await db.query.mtaStsPolicies.findFirst({ where: eq(schema.mtaStsPolicies.domain, d) });
  const cached = row && row.expiresAt > now ? row : null;
  const enforced = (p: { mode: StsMode; mx: string[]; maxAge: number } | null) => (p && p.mode !== "none" ? { mode: p.mode, mx: p.mx, maxAge: p.maxAge } : null);

  let id: string | null;
  try {
    id = stsRecordId((await deps.txt(`_mta-sts.${d}`)).map((parts) => parts.join("")));
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code !== "ENOTFOUND" && code !== "ENODATA") return enforced(cached); // lookup failed: keep what we had
    id = null;
  }
  if (!id) return enforced(cached); // record removed: a cached policy stays in force until it expires
  if (cached && cached.policyId === id) return enforced(cached);
  let policy: StsPolicy | null = null;
  try {
    policy = parsePolicy(await deps.fetchPolicy(d));
  } catch (e) {
    console.warn(`[mta-sts] fetching the policy of ${d} failed: ${(e as Error).message}`);
  }
  if (!policy) return enforced(cached);
  const expiresAt = new Date(now.getTime() + policy.maxAge * 1000);
  await db.insert(schema.mtaStsPolicies).values({ domain: d, policyId: id, mode: policy.mode, mx: policy.mx, maxAge: policy.maxAge, fetchedAt: now, expiresAt })
    .onConflictDoUpdate({ target: schema.mtaStsPolicies.domain, set: { policyId: id, mode: policy.mode, mx: policy.mx, maxAge: policy.maxAge, fetchedAt: now, expiresAt } });
  return enforced(policy);
}

/**
 * Which MX hosts to try and how. Enforce: only the hosts the policy lists, each with TLS required and the
 * certificate checked against its name. `problem` is set when the policy leaves no host to try.
 */
export function applyStsPolicy<T extends { exchange: string }>(policy: StsPolicy | null, hosts: T[]): { hosts: T[]; enforce: boolean; problem?: string } {
  if (!policy || policy.mode !== "enforce") return { hosts, enforce: false };
  const allowed = hosts.filter((h) => policy.mx.some((p) => mxMatches(p, h.exchange)));
  return allowed.length ? { hosts: allowed, enforce: true } : { hosts: [], enforce: true, problem: "none of its mail servers match its MTA-STS policy" };
}

/** Maintenance: drop cached policies that expired long ago. */
export async function pruneStsCache() {
  await getDb().execute(sql`delete from mta_sts_policies where expires_at < now() - interval '30 days'`);
}
