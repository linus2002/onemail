/**
 * Encrypted delivery the organization requires (Admin console → Mail policies → Encrypted delivery), stored in
 * organizations.policies.strictTls:
 *  - outbound: recipient domains mail may only reach over TLS, optionally with a valid certificate for the receiving
 *    server's name. Without it, the delivery is put off (4.7.5) and retried, then given up and bounced to the sender
 *    with the reason (delivery.ts). Never sent in plaintext. Through a relay (OUTBOUND_MODE=relay), the connection to
 *    the relay itself must be encrypted;
 *  - inbound: sender domains (the MAIL FROM domain, or a subdomain) whose mail is refused unless it arrives over TLS
 *    (530 5.7.0 at RCPT TO, services/smtp-inbound).
 * A domain entry also covers its subdomains. Cached for CACHE_MS; saving clears this process's cache.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "../db";
import { domainOf } from "./address";

const CACHE_MS = 60_000;
const domainName = z.string().trim().toLowerCase().transform((s) => s.replace(/^@/, "").replace(/\.$/, ""))
  .pipe(z.string().regex(/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/, "Enter a domain such as example.com"));

export const strictTlsSchema = z.object({
  outbound: z.array(z.object({ domain: domainName, verifyCertificate: z.boolean().default(false) })).max(500).default([]),
  inbound: z.array(z.object({ domain: domainName })).max(500).default([]),
});
export type StrictTls = z.output<typeof strictTlsSchema>;
export const NO_STRICT_TLS: StrictTls = { outbound: [], inbound: [] };

export function parseStrictTls(raw: unknown): StrictTls {
  const r = strictTlsSchema.safeParse(raw ?? {});
  return r.success ? r.data : NO_STRICT_TLS;
}

const covers = (domain: string, entry: string) => domain === entry || domain.endsWith(`.${entry}`);

// ================================================================ outgoing
const orgCache = new Map<string, { at: number; value: Promise<StrictTls> }>();
let inboundCache: { at: number; value: Promise<Map<string, Set<string>>> } | null = null;
export function clearStrictTlsCache() { orgCache.clear(); inboundCache = null; }

export function orgStrictTls(orgId: string): Promise<StrictTls> {
  const hit = orgCache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = getDb().execute(sql`select policies->'strictTls' as t from organizations where id = ${orgId}`)
    .then(({ rows }) => parseStrictTls((rows[0] as { t: unknown } | undefined)?.t))
    .catch((e: unknown) => { orgCache.delete(orgId); throw e; });
  orgCache.set(orgId, { at: Date.now(), value });
  return value;
}

export type TlsRequirement = { verifyCertificate: boolean };
/** What the organization requires for mail to this recipient domain, or null (opportunistic TLS as usual). */
export function requirementFor(s: StrictTls, domain: string): TlsRequirement | null {
  const d = domain.toLowerCase().replace(/\.$/, "");
  const hits = s.outbound.filter((e) => covers(d, e.domain));
  if (!hits.length) return null;
  return { verifyCertificate: hits.some((h) => h.verifyCertificate) };
}

/** nodemailer options for a connection that must be encrypted (and, when asked, to a server with a valid certificate). */
export function strictTlsOptions(req: TlsRequirement, servername: string) {
  return { requireTLS: true, opportunisticTLS: false, tls: { servername, rejectUnauthorized: req.verifyCertificate, minVersion: "TLSv1.2" as const } };
}

export const strictTlsDeferral = (domain: string, detail: string) =>
  `451 4.7.5 Not delivered to ${domain}: your organization requires an encrypted (TLS) connection to this domain, and it could not be made (${detail})`;

// ================================================================ incoming
/** Every organization's inbound list: sender domain → organizations requiring TLS from it. */
function inboundMap(): Promise<Map<string, Set<string>>> {
  if (inboundCache && Date.now() - inboundCache.at < CACHE_MS) return inboundCache.value;
  const value = getDb().execute(sql`select id, policies->'strictTls' as t from organizations where policies ? 'strictTls'`).then(({ rows }) => {
    const map = new Map<string, Set<string>>();
    for (const r of rows as { id: string; t: unknown }[]) {
      for (const e of parseStrictTls(r.t).inbound) map.set(e.domain, (map.get(e.domain) ?? new Set()).add(r.id));
    }
    return map;
  }).catch((e: unknown) => { inboundCache = null; throw e; });
  inboundCache = { at: Date.now(), value };
  return value;
}

/**
 * The refusal for mail arriving without TLS from a sender domain the recipient's organization requires TLS from, or
 * null. `secure`: the SMTP session is encrypted (then nothing is looked up).
 */
export async function inboundTlsRefusal(mailFrom: string, rcpt: string, secure: boolean): Promise<string | null> {
  if (secure || !mailFrom) return null;
  const map = await inboundMap();
  if (!map.size) return null;
  const sender = domainOf(mailFrom.toLowerCase());
  const orgs = new Set<string>();
  for (const [domain, ids] of map) if (covers(sender, domain)) for (const id of ids) orgs.add(id);
  if (!orgs.size) return null;
  const { rows } = await getDb().execute(sql`select org_id from domains where name = ${domainOf(rcpt.toLowerCase())} limit 1`);
  const orgId = (rows[0] as { org_id: string } | undefined)?.org_id;
  if (!orgId || !orgs.has(orgId)) return null;
  return `5.7.0 Must issue a STARTTLS command first: the recipient's organization requires encrypted connections for mail from ${sender}`;
}
