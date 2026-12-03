/**
 * Optional DNS server override. SPF, DKIM and DMARC checks on inbound mail and
 * the admin domain checks use Node's default resolver. When the system resolver
 * Node picks is unusable (for example 127.0.0.1 with nothing listening, which
 * makes every check a `temperror` and so quietly turns authentication off),
 * set DNS_SERVERS to a comma-separated list such as "1.1.1.1,8.8.8.8".
 */
import dns from "node:dns";

let applied = false;

export function applyDnsServers(value = process.env.DNS_SERVERS): void {
  if (applied || !value?.trim()) return;
  const servers = value.split(",").map((s) => s.trim()).filter(Boolean);
  try {
    dns.setServers(servers);
    applied = true;
  } catch (err) {
    throw new Error(`Invalid DNS_SERVERS "${value}": ${(err as Error).message}`);
  }
}
