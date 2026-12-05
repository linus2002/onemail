/**
 * Optional DNS server override. SPF, DKIM and DMARC checks on inbound mail and
 * the admin domain checks use Node's default resolver. When the system resolver
 * Node picks is unusable (for example 127.0.0.1 with nothing listening, which
 * makes every check a `temperror` and so quietly turns authentication off),
 * set DNS_SERVERS to a comma-separated list such as "1.1.1.1,8.8.8.8".
 *
 * applyDnsServers() changes the process-wide default (used by libraries such as
 * mailauth and nodemailer). Inside `next dev` route handlers don't reliably see
 * that change, so our own lookups go through dnsResolver(): a dedicated resolver
 * that always uses DNS_SERVERS when it is set.
 */
import dns from "node:dns";
import { Resolver } from "node:dns/promises";

let applied = false;

export function applyDnsServers(value = process.env.DNS_SERVERS): void {
  if (applied || !value?.trim()) return;
  try {
    dns.setServers(parseServers(value));
    applied = true;
    console.log(`[dns] resolving with ${dns.getServers().join(", ")} (DNS_SERVERS)`);
  } catch (err) {
    throw new Error(`Invalid DNS_SERVERS "${value}": ${(err as Error).message}`);
  }
}

const parseServers = (value: string) => value.split(",").map((s) => s.trim()).filter(Boolean);

let cached: { value: string; resolver: Resolver } | null = null;

/** A resolver using DNS_SERVERS, or one with the system's settings when it isn't set. */
export function dnsResolver(): Resolver {
  const value = process.env.DNS_SERVERS?.trim() ?? "";
  if (cached?.value === value) return cached.resolver;
  const resolver = new Resolver({ timeout: 5000, tries: 2 });
  if (value) {
    try { resolver.setServers(parseServers(value)); }
    catch (err) { throw new Error(`Invalid DNS_SERVERS "${value}": ${(err as Error).message}`); }
  }
  cached = { value, resolver };
  return resolver;
}
