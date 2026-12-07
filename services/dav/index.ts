/**
 * CalDAV / CardDAV service for calendar and contacts apps (src/server/dav/server.ts). Run with `npm run dav`.
 *
 * Listens on DAV_PORT (default 5232). Put it behind the same HTTPS reverse proxy as the web app, at the
 * address in DAV_PUBLIC_URL (for example https://dav.example.com/dav/), or give it DAV_TLS_KEY / DAV_TLS_CERT.
 * Passwords arrive with every request (HTTP Basic), so production needs one of the two.
 * Stateless: run as many instances as needed.
 */
import "../load-env";
import { startHeartbeat } from "../../src/server/platform/heartbeat";
import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";
import { env } from "../../src/server/env";
import { getPool } from "../../src/server/db";
import { clientIp } from "../../src/server/api/http";
import { handleDav } from "../../src/server/dav/server";

const e = env();
const port = Number(process.env.DAV_PORT ?? 5232);
const host = process.env.DAV_HOST ?? "0.0.0.0";
const keyPath = process.env.DAV_TLS_KEY ?? process.env.MAIL_TLS_KEY;
const certPath = process.env.DAV_TLS_CERT ?? process.env.MAIL_TLS_CERT;
const tls = keyPath && certPath ? { key: readFileSync(keyPath), cert: readFileSync(certPath) } : null;
if (!tls && e.NODE_ENV === "production" && !process.env.DAV_PUBLIC_URL?.startsWith("https://")) {
  console.warn("[dav] WARNING: no TLS certificate and DAV_PUBLIC_URL isn't https://; apps would send passwords unencrypted");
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
    // Terminating TLS itself means nothing sits in front: a forwarded-for header then comes from the client
    // and is ignored (it could otherwise dodge the allowed-IP list and sign-in throttling).
    const ip = (tls ? null : clientIp(forwarded)) ?? req.socket.remoteAddress ?? null;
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

// Admin console → Status sees this process (src/server/platform/heartbeat.ts).
startHeartbeat("dav");
