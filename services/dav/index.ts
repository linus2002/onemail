/**
 * CalDAV / CardDAV service for calendar and contacts apps (src/server/dav/server.ts). Run with `npm run dav`.
 *
 * Listens on DAV_PORT (default 5232). Put it behind the same HTTPS reverse proxy as the web app, at the
 * address in DAV_PUBLIC_URL (for example https://dav.example.com/dav/), or give it DAV_TLS_KEY / DAV_TLS_CERT.
 * Passwords arrive with every request (HTTP Basic), so production needs one of the two: without TLS, requests
 * that don't come through a trusted proxy (TRUSTED_PROXIES, src/server/access/trusted-proxies.ts) are refused.
 * Stateless: run as many instances as needed.
 */
import "../load-env";
import { startHeartbeat } from "../../src/server/platform/heartbeat";
import http from "node:http";
import https from "node:https";
import { env } from "../../src/server/env";
import { getPool } from "../../src/server/db";
import { clientIp } from "../../src/server/api/http";
import { handleDav } from "../../src/server/dav/server";
import { guardProcess } from "../../src/server/access/process-guard";
import { loadTlsFiles } from "../../src/server/access/tls-files";
import { DAV_INSECURE, davInsecure, INSECURE_CHANNEL_MESSAGE, proxyTrust, secureChannel } from "../../src/server/access/trusted-proxies";

guardProcess("dav");

const e = env();
const port = Number(process.env.DAV_PORT || 5232);
const host = process.env.DAV_HOST || "0.0.0.0";
const keyPath = process.env.DAV_TLS_KEY || process.env.MAIL_TLS_KEY;
const certPath = process.env.DAV_TLS_CERT || process.env.MAIL_TLS_CERT;
const tls = loadTlsFiles("dav", keyPath, certPath);
const production = e.NODE_ENV === "production";
const proxies = proxyTrust({ tls: Boolean(tls), trustedProxies: process.env.TRUSTED_PROXIES, publicUrl: process.env.DAV_PUBLIC_URL });
const insecure = davInsecure({ production, tls: Boolean(tls), proxies });
if (insecure) {
  console.error(`[dav] ERROR: no TLS certificate and no trusted HTTPS proxy (DAV_PUBLIC_URL is ${process.env.DAV_PUBLIC_URL?.trim() ? JSON.stringify(process.env.DAV_PUBLIC_URL) : "not set"}; set it to the https:// address behind your proxy, or set TRUSTED_PROXIES): every request is refused, since apps would send passwords unencrypted. Admin console → Status shows this too.`);
}
const MAX_BODY = 4 * 1024 * 1024 + 1;

const handler: http.RequestListener = (req, res) => {
  const chunks: Buffer[] = [];
  let size = 0, tooBig = false;
  req.on("data", (c: Buffer) => { size += c.length; if (size > MAX_BODY) { tooBig = true; chunks.length = 0; } else chunks.push(c); });
  req.on("end", () => {
    const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(", ") : v]));
    const forwarded = new Headers();
    if (typeof headers["x-forwarded-for"] === "string") forwarded.set("x-forwarded-for", headers["x-forwarded-for"]);
    // X-Forwarded-For only from a trusted proxy (TRUSTED_PROXIES; see access/trusted-proxies.ts): a client's own
    // header could otherwise dodge the allowed-IP list and sign-in throttling. With our own TLS nothing sits in front.
    const peer = req.socket.remoteAddress ?? null;
    const fromProxy = proxies.trusted(peer);
    if (!secureChannel({ production, tls: Boolean(tls), fromProxy })) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`${INSECURE_CHANNEL_MESSAGE}\n`);
      return;
    }
    const ip = (fromProxy ? clientIp(forwarded) : null) ?? peer;
    const body = tooBig ? Buffer.alloc(MAX_BODY) : Buffer.concat(chunks);
    handleDav({ method: req.method ?? "GET", path: req.url ?? "/", headers, body, ip }).then((r) => {
      res.writeHead(r.status, r.headers);
      res.end(r.body);
    }, (err: unknown) => {
      console.error("[dav] request failed", err);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("Something went wrong\n");
    });
  });
};

const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
server.requestTimeout = 120_000;
let listening = false;
server.on("error", (err) => {
  console.error("[dav] error", err);
  if (!listening) process.exit(1);
});
server.listen(port, host, () => {
  listening = true;
  console.log(`[dav] CalDAV / CardDAV listening on ${tls ? "https" : "http"}://${host}:${port}/dav/`);
});

const shutdown = async () => {
  server.close();
  setTimeout(() => process.exit(0), 3000).unref();
  await getPool().end().catch(() => undefined);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Admin console → Status sees this process (src/server/platform/heartbeat.ts), and whether it refuses every app.
startHeartbeat("dav", () => ({ tlsProblem: insecure ? DAV_INSECURE : null }));
