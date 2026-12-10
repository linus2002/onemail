/**
 * DANE for SMTP (RFC 7672): when a recipient domain's MX records and its MX host's TLSA records are
 * DNSSEC-signed, delivery requires TLS and the server's certificate must match a TLSA record. That
 * stops both STARTTLS stripping and forged certificates, also for servers with self-signed certificates.
 *
 * DNSSEC status comes from the resolver's AD ("authenticated data") flag, so the resolver must validate
 * (DNS_SERVERS: a local unbound, or 1.1.1.1 / 9.9.9.9). Node's DNS API hides that flag, so the TLSA and
 * MX lookups here are sent over UDP directly (TCP when the answer is truncated).
 *
 * Nodemailer doesn't let us check the certificate during its STARTTLS handshake, and Node skips
 * checkServerIdentity when the chain can't be verified. So delivery to a DANE host goes in two steps:
 * a short probe connection (STARTTLS, read the certificate, check it against TLSA, QUIT), then the real
 * connection pinned to that certificate: trusted as its own anchor when self-signed (or through the
 * system roots), with checkServerIdentity matching TLSA again, so a different certificate on the second
 * connection fails too. Supported: DANE-EE (usage 3) and DANE-TA (usage 2); PKIX usages are unusable
 * for SMTP (RFC 7672 §3.1.3).
 */
import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import { createHash, randomBytes, X509Certificate } from "node:crypto";

export type Tlsa = { usage: number; selector: number; matching: number; data: Buffer };
export type DnsAnswer = { secure: boolean; rcode: number; records: { type: number; data: Buffer; rdOffset: number; message: Buffer }[] };

// ---------------------------------------------------------------- DNS with the AD flag

function encodeName(name: string): Buffer {
  const parts = name.replace(/\.$/, "").split(".").filter(Boolean);
  return Buffer.concat([...parts.map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, "ascii")])), Buffer.from([0])]);
}

/** A query with RD, AD (ask for the validation result, RFC 6840 §5.7) and an EDNS0 OPT record with DO. */
export function buildQuery(name: string, type: number, id = randomBytes(2).readUInt16BE()): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0120, 2); // RD + AD
  header.writeUInt16BE(1, 4); // QDCOUNT
  header.writeUInt16BE(1, 10); // ARCOUNT (OPT)
  const q = Buffer.concat([encodeName(name), Buffer.from([type >> 8, type & 0xff, 0, 1])]);
  const opt = Buffer.from([0, 0, 41, 0x04, 0xd0, 0, 0, 0x80, 0, 0, 0]); // root, OPT, size 1232, DO bit
  return Buffer.concat([header, q, opt]);
}

function skipName(buf: Buffer, off: number): number {
  for (let guard = 0; guard < 128; guard++) {
    const len = buf[off]!;
    if (len === 0) return off + 1;
    if ((len & 0xc0) === 0xc0) return off + 2;
    off += len + 1;
  }
  throw new Error("Malformed DNS name");
}

export function parseResponse(buf: Buffer, expectId?: number): DnsAnswer & { truncated: boolean } {
  if (buf.length < 12) throw new Error("Short DNS answer");
  if (expectId !== undefined && buf.readUInt16BE(0) !== expectId) throw new Error("DNS answer for another query");
  const flags = buf.readUInt16BE(2);
  const qd = buf.readUInt16BE(4), an = buf.readUInt16BE(6);
  let off = 12;
  for (let i = 0; i < qd; i++) off = skipName(buf, off) + 4;
  const records: DnsAnswer["records"] = [];
  for (let i = 0; i < an; i++) {
    off = skipName(buf, off);
    const type = buf.readUInt16BE(off), rdlen = buf.readUInt16BE(off + 8);
    const rdOffset = off + 10;
    records.push({ type, data: buf.subarray(rdOffset, rdOffset + rdlen), rdOffset, message: buf });
    off = rdOffset + rdlen;
  }
  return { secure: Boolean(flags & 0x0020), rcode: flags & 0x000f, truncated: Boolean(flags & 0x0200), records };
}

function resolverAddress(): string {
  const configured = (process.env.DNS_SERVERS ?? "").split(",").map((s) => s.trim()).find(Boolean);
  return (configured ?? dns.getServers()[0] ?? "127.0.0.1").replace(/^\[|\](:\d+)?$/g, "").replace(/:53$/, "");
}

export type RawDns = (name: string, type: number) => Promise<DnsAnswer>;

const udpTcpQuery: RawDns = async (name, type) => {
  const server = resolverAddress();
  const query = buildQuery(name, type);
  const id = query.readUInt16BE(0);
  const udp = await new Promise<Buffer>((resolve, reject) => {
    const sock = dgram.createSocket(net.isIPv6(server) ? "udp6" : "udp4");
    const timer = setTimeout(() => { sock.close(); reject(new Error("DNS timeout")); }, 4000);
    sock.on("message", (msg) => { clearTimeout(timer); sock.close(); resolve(msg); });
    sock.on("error", (e) => { clearTimeout(timer); sock.close(); reject(e); });
    sock.send(query, 53, server);
  });
  let r = parseResponse(udp, id);
  if (r.truncated) {
    const tcp = await new Promise<Buffer>((resolve, reject) => {
      const s = net.connect(53, server);
      const chunks: Buffer[] = [];
      s.setTimeout(5000, () => s.destroy(new Error("DNS timeout")));
      s.on("connect", () => { const len = Buffer.alloc(2); len.writeUInt16BE(query.length); s.write(Buffer.concat([len, query])); });
      s.on("data", (c) => { chunks.push(c); const all = Buffer.concat(chunks); if (all.length >= 2 && all.length >= all.readUInt16BE(0) + 2) { s.end(); resolve(all.subarray(2, 2 + all.readUInt16BE(0))); } });
      s.on("error", reject);
    });
    r = parseResponse(tcp, id);
  }
  return r;
};
let rawDns: RawDns = udpTcpQuery;
/** Tests: replace the DNS lookups (null restores them). */
export function setRawDns(r: RawDns | null) { rawDns = r ?? udpTcpQuery; }

const TYPE_MX = 15, TYPE_TLSA = 52;

/**
 * The usable TLSA records for an MX host, or null when DANE doesn't apply (MX or TLSA not DNSSEC-signed,
 * or no TLSA records). `unusable: true` when there are secure TLSA records but none Relaymail can use
 * (then TLS is still required, RFC 7672 §2.2, but not authenticated).
 */
export async function daneFor(domain: string, mxHost: string): Promise<{ records: Tlsa[]; unusable: boolean } | null> {
  const mx = await rawDns(domain, TYPE_MX).catch(() => null);
  if (!mx?.secure) return null;
  const host = mxHost.replace(/\.$/, "");
  // The MX answer is signed: a TLSA lookup that fails (SERVFAIL, timeout) must not quietly drop DANE, since
  // an attacker can cause exactly that. The host is then unusable for now (RFC 7672 §2.2); NXDOMAIN means no DANE.
  const r = await rawDns(`_25._tcp.${host}`, TYPE_TLSA).catch((e: unknown) => { throw Object.assign(new Error(`The DANE (TLSA) lookup for ${host} failed: ${(e as Error).message}`), { resultType: "tlsa-invalid", daneLookup: true }); });
  if (r.rcode !== 0 && r.rcode !== 3) throw Object.assign(new Error(`The DANE (TLSA) lookup for ${host} failed (DNS error ${r.rcode})`), { resultType: "tlsa-invalid", daneLookup: true });
  if (!r.secure || r.rcode !== 0) return null;
  const records = r.records.filter((x) => x.type === TYPE_TLSA && x.data.length > 3).map((x) => ({ usage: x.data[0]!, selector: x.data[1]!, matching: x.data[2]!, data: Buffer.from(x.data.subarray(3)) }));
  if (!records.length) return null;
  const usable = records.filter((t) => (t.usage === 2 || t.usage === 3) && (t.selector === 0 || t.selector === 1) && t.matching <= 2);
  return { records: usable, unusable: usable.length === 0 };
}

// ---------------------------------------------------------------- matching

function associated(cert: X509Certificate, t: Tlsa): boolean {
  const content = t.selector === 0 ? cert.raw : Buffer.from(cert.publicKey.export({ format: "der", type: "spki" }));
  const v = t.matching === 0 ? content : createHash(t.matching === 1 ? "sha256" : "sha512").update(content).digest();
  return v.equals(t.data);
}

/**
 * Whether a server's certificate chain (leaf first) satisfies the TLSA records for `host` (RFC 7672 §3.1):
 * DANE-EE matches the leaf, regardless of names and dates; DANE-TA matches a certificate in the chain that
 * issued it, and then the leaf must be valid now and name the MX host or the domain.
 */
export function matchesTlsa(chain: X509Certificate[], records: Tlsa[], names: string[], now = new Date()): boolean {
  const leaf = chain[0];
  if (!leaf) return false;
  if (records.some((t) => t.usage === 3 && associated(leaf, t))) return true;
  for (const t of records.filter((r) => r.usage === 2)) {
    const ta = chain.find((c, i) => i > 0 && associated(c, t));
    if (!ta) continue;
    // The leaf must chain up to the trust anchor through the certificates presented.
    let cur = leaf, ok = false;
    for (let depth = 0; depth < 6; depth++) {
      if (cur.fingerprint256 === ta.fingerprint256) { ok = true; break; }
      const issuer = chain.find((c) => c.fingerprint256 !== cur.fingerprint256 && cur.checkIssued(c) && cur.verify(c.publicKey));
      if (!issuer) break;
      cur = issuer;
    }
    if (!ok) continue;
    if (now < new Date(leaf.validFrom) || now > new Date(leaf.validTo)) continue;
    if (names.some((n) => leaf.checkHost(n))) return true;
  }
  return false;
}

// ---------------------------------------------------------------- the probe

/**
 * STARTTLS on port 25 (or `port`) and returns the certificate chain the server presented (leaf first).
 * `connectTo`: the address already checked not to be internal (delivery's vetMxHost), so a DNS answer that
 * changed since can't send the probe elsewhere; `host` is still the name sent for SNI.
 */
export function probeCertificates(host: string, opts: { port?: number; helo: string; timeoutMs?: number; connectTo?: string }): Promise<{ chain: X509Certificate[]; authorized: boolean }> {
  return new Promise((resolve, reject) => {
    const plain = net.connect(opts.port ?? 25, opts.connectTo ?? host);
    let buf = "", stage: "greet" | "ehlo" | "starttls" = "greet";
    const fail = (e: Error) => { plain.destroy(); reject(e); };
    plain.setTimeout(opts.timeoutMs ?? 30_000, () => fail(new Error("Timed out talking to the server")));
    plain.on("error", fail);
    plain.on("data", (d) => {
      buf += d.toString("latin1");
      const lines = buf.split("\r\n");
      if (!/^\d{3} /m.test(buf)) return; // wait for the last line of the reply
      const last = lines.filter(Boolean).at(-1) ?? "";
      const code = Number(last.slice(0, 3));
      const text = buf;
      buf = "";
      if (stage === "greet") { if (code !== 220) return fail(new Error(`Greeting: ${last}`)); stage = "ehlo"; plain.write(`EHLO ${opts.helo}\r\n`); return; }
      if (stage === "ehlo") {
        if (code !== 250) return fail(new Error(`EHLO: ${last}`));
        if (!/^250[- ]STARTTLS\b/im.test(text)) return fail(Object.assign(new Error("The server doesn't offer STARTTLS"), { resultType: "starttls-not-supported" }));
        stage = "starttls"; plain.write("STARTTLS\r\n"); return;
      }
      if (code !== 220) return fail(Object.assign(new Error(`STARTTLS: ${last}`), { resultType: "starttls-not-supported" }));
      plain.removeAllListeners("data");
      const secure = tls.connect({ socket: plain, servername: host.replace(/\.$/, ""), rejectUnauthorized: false }, () => {
        const chain: X509Certificate[] = [];
        let c: tls.DetailedPeerCertificate | undefined = secure.getPeerCertificate(true);
        const seen = new Set<string>();
        while (c && c.raw && !seen.has(c.fingerprint256)) { seen.add(c.fingerprint256); chain.push(new X509Certificate(c.raw)); c = c.issuerCertificate; }
        const authorized = secure.authorized;
        secure.end("QUIT\r\n");
        resolve({ chain, authorized });
      });
      secure.on("error", fail);
    });
  });
}

/**
 * Nodemailer TLS options for a DANE host: probe, check against TLSA, then pin the second connection.
 * Throws (a temporary failure, with an RFC 8460 result type) when the server doesn't satisfy its TLSA records.
 */
export async function daneTlsOptions(domain: string, host: string, records: Tlsa[], helo: string, port = 25, connectTo?: string) {
  const probe = await probeCertificates(host, { helo, port, connectTo });
  const names = [host.replace(/\.$/, ""), domain];
  if (!matchesTlsa(probe.chain, records, names)) throw Object.assign(new Error(`The server's certificate doesn't match its DANE (TLSA) records`), { resultType: "validation-failure" });
  const leaf = probe.chain[0]!;
  const fingerprint = leaf.fingerprint256;
  return {
    requireTLS: true, opportunisticTLS: false,
    tls: {
      servername: host.replace(/\.$/, ""), rejectUnauthorized: true, minVersion: "TLSv1.2" as const,
      // A certificate from a private authority (valid for DANE): the exact certificate checked above becomes the
      // trust anchor for this connection, and checkServerIdentity pins it.
      ...(probe.authorized ? {} : { ca: [leaf.toString()], allowPartialTrustChain: true }),
      // The certificate on this connection must be the one we checked (names don't matter for DANE-EE).
      checkServerIdentity: (_h: string, cert: { raw?: Buffer }) => (cert.raw && new X509Certificate(cert.raw).fingerprint256 === fingerprint ? undefined
        : Object.assign(new Error("The server presented a different certificate than its DANE records allow"), { code: "ERR_DANE_MISMATCH" })),
    },
  };
}
