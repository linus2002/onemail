/**
 * Inbound SMTP (MX) service. Accepts mail for hosted domains only (no open relay),
 * validates recipients at RCPT time, enforces size limits and per-IP rate limits,
 * offers STARTTLS when certificates are configured, and hands the raw message to
 * the email processing engine.
 */
import "../load-env";
import { readFileSync } from "node:fs";
import { SMTPServer, type SMTPServerDataStream, type SMTPServerSession } from "smtp-server";
import { env } from "../../src/server/env";
import { ingestRaw, resolveRecipient } from "../../src/server/mail/ingest";

const e = env();
const MAX_RCPT = 100;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = Number(process.env.SMTP_RATE_PER_MINUTE ?? 120);
const hits = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_MAX;
}

const tls = e.SMTP_TLS_KEY && e.SMTP_TLS_CERT ? { key: readFileSync(e.SMTP_TLS_KEY), cert: readFileSync(e.SMTP_TLS_CERT) } : null;
if (!tls && e.NODE_ENV === "production") console.warn("[smtp] WARNING: STARTTLS disabled (SMTP_TLS_KEY/SMTP_TLS_CERT not set)");

const server = new SMTPServer({
  name: e.SMTP_HOSTNAME,
  banner: "Relaymail ESMTP",
  authOptional: true,
  disabledCommands: tls ? ["AUTH"] : ["AUTH", "STARTTLS"], // MX port: no submission auth here
  ...(tls ?? {}),
  size: e.SMTP_MAX_MESSAGE_BYTES,
  logger: false,
  onConnect(session, cb) {
    if (rateLimited(session.remoteAddress)) return cb(Object.assign(new Error("Too many connections, slow down"), { responseCode: 421 }));
    cb();
  },
  onRcptTo(address, session, cb) {
    if (session.envelope.rcptTo.length >= MAX_RCPT) return cb(Object.assign(new Error("Too many recipients"), { responseCode: 452 }));
    resolveRecipient(address.address).then(
      (r) => (r ? cb() : cb(Object.assign(new Error("5.1.1 Recipient address rejected: user unknown"), { responseCode: 550 }))),
      () => cb(Object.assign(new Error("4.3.0 Temporary lookup failure"), { responseCode: 451 })),
    );
  },
  onData(stream: SMTPServerDataStream, session: SMTPServerSession, cb) {
    const chunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => {
      if (stream.sizeExceeded) return cb(Object.assign(new Error("5.3.4 Message too large"), { responseCode: 552 }));
      const raw = Buffer.concat(chunks);
      const mailFrom = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
      ingestRaw(raw, {
        mailFrom, rcptTo: session.envelope.rcptTo.map((r) => r.address), remoteIp: session.remoteAddress, heloHost: session.hostNameAppearsAs,
      }).then(
        (results) => {
          const rejected = results.filter((r) => r.status === "rejected");
          if (rejected.length === results.length && results.length > 0) {
            const reason = (rejected[0]!.reason ?? "550 5.7.1 Message rejected by recipient policy").replace(/^\d{3}\s+/, "");
            return cb(Object.assign(new Error(reason), { responseCode: rejected[0]!.reason?.startsWith("552") ? 552 : 550 }));
          }
          if (results.every((r) => r.status === "over_quota")) return cb(Object.assign(new Error("4.2.2 Mailbox full"), { responseCode: 452 }));
          cb();
        },
        (err: unknown) => {
          console.error("[smtp] ingest failed", err);
          cb(Object.assign(new Error("4.3.0 Temporary processing failure, try again later"), { responseCode: 451 }));
        },
      );
    });
  },
});

server.on("error", (err) => console.error("[smtp] error", err));
server.listen(e.SMTP_INBOUND_PORT, e.SMTP_INBOUND_HOST, () => console.log(`[smtp] listening on ${e.SMTP_INBOUND_HOST}:${e.SMTP_INBOUND_PORT} as ${e.SMTP_HOSTNAME}`));

const stop = () => server.close(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
