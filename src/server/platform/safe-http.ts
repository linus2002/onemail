/**
 * HTTP(S) requests to addresses taken from mail or DNS (revocation lists, MTA-STS policies, TLS report
 * endpoints): the address is checked when connecting (so a DNS answer that changes between a check and the
 * connection can't reach the internal network), no redirects, a time limit, and the response is read only up
 * to a size limit instead of all at once.
 */
import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { isInternalAddress } from "../migration/source";

export class ResponseTooLarge extends Error {}

export type SafeResponse = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

export function safeRequest(url: string | URL, opts: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: Buffer; timeoutMs?: number; maxBytes?: number; allowPrivate?: boolean } = {}): Promise<SafeResponse> {
  const u = typeof url === "string" ? new URL(url) : url;
  if (u.protocol !== "https:" && u.protocol !== "http:") return Promise.reject(new Error("Only http and https addresses"));
  // Node connects to an IP written in the address without calling `lookup`, so those are checked here.
  const literal = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(literal) && !opts.allowPrivate && isInternalAddress(literal)) return Promise.reject(Object.assign(new Error("The address is on an internal network"), { code: "EINTERNAL" }));
  const maxBytes = opts.maxBytes ?? 1024 * 1024;
  const lib = u.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(u, {
      method: opts.method ?? "GET",
      headers: { ...opts.headers, ...(opts.body ? { "Content-Length": String(opts.body.length) } : {}) },
      timeout: opts.timeoutMs ?? 15_000,
      lookup: ((host: string, o: { all?: boolean }, cb: (...args: unknown[]) => void) => dnsLookup(host, { ...o, all: true }, (err, addresses) => {
        if (err) return cb(err);
        const list = (addresses as LookupAddress[]).filter((a) => opts.allowPrivate || !isInternalAddress(a.address));
        if (!list.length) return cb(Object.assign(new Error("The address is on an internal network"), { code: "EINTERNAL" }));
        if (o.all) return cb(null, list);
        cb(null, list[0]!.address, list[0]!.family);
      })) as never,
    }, (res) => {
      const declared = Number(res.headers["content-length"] ?? 0);
      if (declared > maxBytes) { res.destroy(); return reject(new ResponseTooLarge("The response is too large")); }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) { res.destroy(); reject(new ResponseTooLarge("The response is too large")); return; }
        chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("No answer in time")));
    req.on("error", reject);
    req.end(opts.body);
  });
}
