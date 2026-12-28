/**
 * Mail sources for admin migration. The engine only talks to the MailSource
 * interface, so tests (and future sources such as POP or Microsoft Graph) can
 * plug in without a network.
 *
 * Network safety: an admin types the server address, so before connecting we
 * resolve it and refuse loopback, private, link-local and other internal
 * ranges (otherwise the console could be used to probe the internal network).
 * We then connect to the vetted IP and verify TLS against the typed hostname,
 * so a DNS answer that changes between check and connect cannot bypass this.
 * Set MIGRATION_ALLOW_PRIVATE_HOSTS=true for local development.
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { AppError } from "../platform/errors";

/** `accessToken`: sign in with XOAUTH2 (Microsoft 365, Google) instead of the password. */
export interface SourceConfig { host: string; port: number; secure: boolean; username: string; password: string; accessToken?: string }
export interface SourceFolder { path: string; name: string; delimiter: string; specialUse?: string; selectable: boolean }
export interface SourceMessage { uid: number; source: Buffer; flags: Set<string>; internalDate?: Date }
export interface OpenedFolder { uidValidity: string; uids: number[] }

export interface MailSource {
  listFolders(): Promise<SourceFolder[]>;
  /** UIDs greater than `afterUid` (optionally only mail since a date), ascending. */
  openFolder(path: string, afterUid: number, since?: Date): Promise<OpenedFolder>;
  /** Sizes for UIDs in the open folder, so oversized messages are skipped before download. */
  sizes(uids: number[]): Promise<Map<number, number>>;
  fetch(uids: number[]): AsyncIterable<SourceMessage>;
  close(): Promise<void>;
}

export class SourceAuthError extends Error {}
export type SourceFactory = (cfg: SourceConfig) => Promise<MailSource>;

// ---------------------------------------------------------------- host vetting
const internal = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) internal.addSubnet(net, bits, "ipv4");
// Also: local-use NAT64 (64:ff9b:1::/48), Teredo (2001::/32, tunnels to an IPv4 address that can't be checked), the
// discard prefix, documentation and ORCHID ranges, and site-local (deprecated, still routed by some hosts).
for (const [net, bits] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["64:ff9b:1::", 48], ["2001::", 32], ["100::", 64], ["2001:db8::", 32], ["2001:10::", 28], ["2001:20::", 28]] as const) internal.addSubnet(net, bits, "ipv6");

/** The 8 groups of an IPv6 address (with an embedded dotted IPv4 tail expanded), or null. */
function ipv6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    s = s.slice(0, dotted.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const [head, tail] = s.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...new Array(8 - h.length - t.length).fill("0"), ...t];
  return groups.length === 8 ? groups.map((g) => parseInt(g || "0", 16)) : null;
}

export function isInternalAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const g = ipv6Groups(ip);
    // IPv4 inside IPv6: mapped (::ffff:a.b.c.d), compatible (::a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) are checked as IPv4.
    if (g) {
      const v4 = `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
      const zero5 = g.slice(0, 5).every((x) => x === 0);
      if (zero5 && g[5] === 0xffff) return internal.check(v4, "ipv4");
      if (zero5 && g[5] === 0 && (g[6]! | g[7]!) > 1) return internal.check(v4, "ipv4");
      if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return internal.check(v4, "ipv4");
      // 6to4 (2002:aabb:ccdd::/48) carries the IPv4 address aa.bb.cc.dd.
      if (g[0] === 0x2002) return internal.check(`${g[1]! >> 8}.${g[1]! & 255}.${g[2]! >> 8}.${g[2]! & 255}`, "ipv4") || internal.check(ip, "ipv6");
    }
    return internal.check(ip, "ipv6");
  }
  return internal.check(ip, "ipv4");
}

export const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$|^\d{1,3}(\.\d{1,3}){3}$/i;

/** Resolve the host and return an address that is safe to connect to. */
/** `allowPrivateOverride`: callers with their own setting (directory sync) decide whether internal addresses are allowed. */
export async function vetHost(host: string, allowPrivateOverride?: boolean): Promise<string> {
  if (!HOST_RE.test(host)) throw new AppError("invalid_input", "Enter a server name such as imap.example.com");
  const allowPrivate = allowPrivateOverride ?? process.env.MIGRATION_ALLOW_PRIVATE_HOSTS === "true";
  let addrs: { address: string }[];
  try {
    addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  } catch {
    throw new AppError("invalid_input", `The server ${host} could not be found`);
  }
  if (!addrs.length) throw new AppError("invalid_input", `The server ${host} could not be found`);
  if (!allowPrivate && addrs.some((a) => isInternalAddress(a.address))) {
    throw new AppError("invalid_input", "That server is on a private or internal network, which migration cannot connect to");
  }
  return addrs[0]!.address;
}

// ---------------------------------------------------------------- IMAP (imapflow)
export const imapSource: SourceFactory = async (cfg) => {
  const { ImapFlow } = await import("imapflow");
  const address = await vetHost(cfg.host);
  const client = new ImapFlow({
    host: address, servername: isIP(cfg.host) ? undefined : cfg.host, port: cfg.port, secure: cfg.secure,
    // Not on the SSL/TLS port: STARTTLS is required (a server that doesn't offer it, or an attacker on the path who
    // strips it, gets a failed connection, never the password in clear text). MIGRATION_ALLOW_PLAINTEXT=true allows it.
    ...(cfg.secure || process.env.MIGRATION_ALLOW_PLAINTEXT === "true" ? {} : { doSTARTTLS: true }),
    auth: cfg.accessToken ? { user: cfg.username, accessToken: cfg.accessToken } : { user: cfg.username, pass: cfg.password }, logger: false, disableAutoIdle: true,
    connectionTimeout: 30_000, greetingTimeout: 20_000, socketTimeout: 5 * 60_000,
  } as ConstructorParameters<typeof ImapFlow>[0]);
  client.on("error", () => undefined); // surfaced through the awaited calls instead of crashing the worker
  try {
    await client.connect();
  } catch (e) {
    const err = e as { authenticationFailed?: boolean; responseText?: string; message?: string; code?: string };
    if (err.authenticationFailed) throw new SourceAuthError(cfg.accessToken ? "The server didn't accept the sign-in for this mailbox" : "The server rejected the username or password");
    // The reason stays in the server log: shown in the console (refused, timed out, reset…), it would tell which
    // ports are open on the server named.
    console.warn(`[imap-source] could not connect to ${cfg.host}:${cfg.port}: ${err.code ?? err.responseText ?? err.message ?? "connection failed"}`);
    throw new Error(`Could not connect to ${cfg.host}:${cfg.port}`);
  }
  return {
    async listFolders() {
      const list = await client.list();
      return list.map((f) => ({ path: f.path, name: f.name, delimiter: f.delimiter || "/", specialUse: f.specialUse, selectable: !f.flags.has("\\Noselect") && !f.flags.has("\\NonExistent") }));
    },
    async openFolder(path, afterUid, since) {
      const box = await client.mailboxOpen(path, { readOnly: true });
      if (!box.exists) return { uidValidity: String(box.uidValidity), uids: [] };
      const query: Record<string, unknown> = { uid: `${afterUid + 1}:*` };
      if (since) query.since = since;
      const found = (await client.search(query, { uid: true })) || [];
      return { uidValidity: String(box.uidValidity), uids: found.filter((u) => u > afterUid).sort((a, b) => a - b) };
    },
    async sizes(uids) {
      const out = new Map<number, number>();
      if (!uids.length) return out;
      for await (const m of client.fetch(uids.join(","), { uid: true, size: true }, { uid: true })) out.set(m.uid, m.size ?? 0);
      return out;
    },
    async *fetch(uids) {
      if (!uids.length) return;
      for await (const m of client.fetch(uids.join(","), { uid: true, flags: true, internalDate: true, source: true }, { uid: true })) {
        if (!m.source) continue;
        yield { uid: m.uid, source: m.source, flags: m.flags ?? new Set(), internalDate: m.internalDate ? new Date(m.internalDate) : undefined };
      }
    },
    async close() { await client.logout().catch(() => client.close()); },
  };
};

let factory: SourceFactory = imapSource;
export const sourceFactory = () => factory;
/** Tests: replace the network source. */
export function setSourceFactory(f: SourceFactory | null) { factory = f ?? imapSource; }
