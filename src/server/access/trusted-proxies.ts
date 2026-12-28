/**
 * Which peers of a service that sees the socket address (dav) are reverse proxies whose X-Forwarded-For can be
 * believed, and whether a request arrived over a channel that may carry a password.
 *
 * - TRUSTED_PROXIES (comma-separated IPs or CIDRs, e.g. "10.0.0.0/8, 172.16.0.0/12"): only connections from these
 *   are proxies. "none" trusts nobody.
 * - Unset: private and loopback peers count as the proxy only when DAV_PUBLIC_URL is https:// (a proxy is then
 *   known to sit in front, as with Coolify's Traefik on the compose network); otherwise nobody is trusted, so a
 *   port published directly can't be fooled by a client's own header.
 * - A service terminating TLS itself has nothing in front: the header is never believed.
 */
import { BlockList, isIP } from "node:net";
import { parseIpEntry } from "../auth/security-policy";

const plain = (addr: string) => addr.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");

/** Loopback, private (RFC 1918 / unique local) and link-local addresses: where a reverse proxy connects from. */
export function fromPrivateNetwork(addr: string | null): boolean {
  if (!addr) return false;
  const a = plain(addr);
  if (isIP(a) === 4) return /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
  return a === "::1" || /^f[cd]/i.test(a) || /^fe[89ab]/i.test(a);
}

export type ProxyTrust = { trusted: (peer: string | null) => boolean; mode: "list" | "private" | "none" };

export function proxyTrust(opts: { tls: boolean; trustedProxies?: string; publicUrl?: string }): ProxyTrust {
  if (opts.tls) return { trusted: () => false, mode: "none" };
  const raw = opts.trustedProxies?.trim();
  if (raw) {
    if (raw.toLowerCase() === "none") return { trusted: () => false, mode: "none" };
    const list = new BlockList();
    for (const e of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
      const p = parseIpEntry(e);
      if (!p) throw new Error(`TRUSTED_PROXIES: "${e}" isn't an IP address or CIDR range`);
      list.addSubnet(p.net, p.prefix, p.family);
    }
    return {
      mode: "list",
      trusted: (peer) => {
        if (!peer) return false;
        const a = plain(peer);
        const fam = isIP(a);
        return fam ? list.check(a, fam === 4 ? "ipv4" : "ipv6") : false;
      },
    };
  }
  // The scheme in any case ("HTTPS://dav.example.com/" is as good), and surrounding spaces from an env file ignored.
  if (/^https:\/\//i.test(opts.publicUrl?.trim() ?? "")) return { trusted: fromPrivateNetwork, mode: "private" };
  return { trusted: () => false, mode: "none" };
}

/**
 * The dav service can't take passwords at all: production, no TLS of its own and no proxy trusted. Reported in its
 * heartbeat (tlsProblem) so Admin console → Status shows it, besides the ERROR in its log at startup.
 */
export const DAV_INSECURE = "dav-insecure";
export function davInsecure(opts: { production: boolean; tls: boolean; proxies: ProxyTrust }): boolean {
  return opts.production && !opts.tls && opts.proxies.mode === "none";
}

/**
 * Whether a request may carry a password: over our own TLS, or from a trusted proxy (which terminated HTTPS).
 * Outside production everything is allowed (local development over plain HTTP).
 */
export function secureChannel(opts: { production: boolean; tls: boolean; fromProxy: boolean }): boolean {
  return !opts.production || opts.tls || opts.fromProxy;
}

export const INSECURE_CHANNEL_MESSAGE = "This server accepts calendar and contacts apps only over HTTPS. Use the https:// address from Settings → Mail apps.";
