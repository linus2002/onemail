/**
 * Inbound SMTP (MX) service. Accepts mail for hosted domains only (no open relay),
 * validates recipients at RCPT time, enforces size limits and per-IP rate limits,
 * offers STARTTLS when certificates are configured, and hands the raw message to
 * the email processing engine.
 */
import "../load-env";
import { startHeartbeat } from "../../src/server/platform/heartbeat";
import { readFileSync } from "node:fs";
import { SMTPServer, type SMTPServerDataStream, type SMTPServerSession } from "smtp-server";
import { env } from "../../src/server/env";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../../src/server/db";
import { ingestRaw, resolveRecipient } from "../../src/server/mail/ingest";

const e = env();
const MAX_RCPT = 100;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = Number(process.env.SMTP_RATE_PER_MINUTE ?? 120);
const MAX_CLIENTS = Number(process.env.SMTP_MAX_CLIENTS ?? 300);
const hits = new Map<string, number[]>();
/**
 * Memory for messages being received, all sessions together (SMTP_MAX_BUFFER_BYTES, 512 MB by default): each DATA
 * is held in memory until it is processed, so hundreds of large messages at once could use up the server's memory.
 * Past it a message is read and dropped and answered "try again later" (452). Processing runs a few at a time.
 */
const MAX_BUFFERED = Number(process.env.SMTP_MAX_BUFFER_BYTES ?? 512 * 1024 * 1024);
const MAX_PROCESSING = Math.max(1, Number(process.env.SMTP_MAX_PROCESSING ?? 16));
let buffered = 0;
let processing = 0;
const waiting: (() => void)[] = [];
async function processingSlot(): Promise<() => void> {
  if (processing >= MAX_PROCESSING) await new Promise<void>((r) => waiting.push(r));
  processing++;
  return () => { processing--; waiting.shift()?.(); };
}
// Forget addresses that haven't connected within the window, so the table doesn't grow forever.
setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of hits) if (!list.some((t) => now - t < RATE_WINDOW_MS)) hits.delete(ip);
}, RATE_WINDOW_MS).unref();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_MAX;
}

const tls = e.SMTP_TLS_KEY && e.SMTP_TLS_CERT ? { key: readFileSync(e.SMTP_TLS_KEY), cert: readFileSync(e.SMTP_TLS_CERT) } : null;
if (!tls && e.NODE_ENV === "production") console.warn("[smtp] WARNING: STARTTLS disabled (SMTP_TLS_KEY/SMTP_TLS_CERT not set)");
if (e.NODE_ENV === "production" && (!process.env.SMTP_HOSTNAME || /(^|\.)localhost$/i.test(e.SMTP_HOSTNAME))) {
  console.warn(`[smtp] WARNING: SMTP_HOSTNAME is "${e.SMTP_HOSTNAME}"; set it to this server's public host name (its MX / reverse-DNS name)`);
}

/**
 * A single mailbox that can't take the message (full, or too small for the size the client declared
 * with SIZE=): refuse that recipient at RCPT TO, so the sending server keeps or bounces it for that
 * recipient only. Groups are delivered member by member and aren't checked here.
 */
async function mailboxFull(mailboxIds: string[], declaredSize: number): Promise<boolean> {
  if (mailboxIds.length !== 1) return false;
  const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxIds[0]!), columns: { usedBytes: true, quotaBytes: true } });
  return Boolean(mb && mb.usedBytes + Math.max(0, declaredSize) > mb.quotaBytes);
}

const server = new SMTPServer({
  name: e.SMTP_HOSTNAME,
  banner: "Relaymail ESMTP",
  authOptional: true,
  disabledCommands: tls ? ["AUTH"] : ["AUTH", "STARTTLS"], // MX port: no submission auth here
  ...(tls ?? {}),
  size: e.SMTP_MAX_MESSAGE_BYTES,
  maxClients: MAX_CLIENTS,
  logger: false,
  onConnect(session, cb) {
    if (rateLimited(session.remoteAddress)) return cb(Object.assign(new Error("Too many connections, slow down"), { responseCode: 421 }));
    cb();
  },
  onRcptTo(address, session, cb) {
    if (session.envelope.rcptTo.length >= MAX_RCPT) return cb(Object.assign(new Error("Too many recipients"), { responseCode: 452 }));
    const args = session.envelope.mailFrom ? (session.envelope.mailFrom.args as Record<string, string> | false) : false;
    const declared = Number((args && args.SIZE) || 0) || 0; // MAIL FROM:<...> SIZE=n

    resolveRecipient(address.address).then(
      async (r) => {
        if (!r) return cb(Object.assign(new Error("5.1.1 Recipient address rejected: user unknown"), { responseCode: 550 }));
        if (!r.group && !r.stream && await mailboxFull(r.mailboxIds, declared)) return cb(Object.assign(new Error("4.2.2 Mailbox full, try again later"), { responseCode: 452 }));
        cb();
      },
    ).catch(() => cb(Object.assign(new Error("4.3.0 Temporary lookup failure"), { responseCode: 451 })));
  },
  onData(stream: SMTPServerDataStream, session: SMTPServerSession, cb) {
    // Once the message is over the limit the rest is read and dropped, so a huge DATA can't fill memory.
    const chunks: Buffer[] = [];
    let bytes = 0, held = 0, tooBig = false, overloaded = false;
    const drop = () => { buffered -= held; held = 0; chunks.length = 0; };
    stream.on("data", (c: Buffer) => {
      bytes += c.length;
      if (tooBig || overloaded) return;
      if (stream.sizeExceeded || bytes > e.SMTP_MAX_MESSAGE_BYTES) { tooBig = true; drop(); return; }
      if (buffered + c.length > MAX_BUFFERED) { overloaded = true; drop(); return; }
      buffered += c.length; held += c.length;
      chunks.push(c);
    });
    stream.on("error", drop);
    stream.on("end", () => {
      if (tooBig || stream.sizeExceeded) { drop(); return cb(Object.assign(new Error("5.3.4 Message too large"), { responseCode: 552 })); }
      if (overloaded) return cb(Object.assign(new Error("4.3.1 Insufficient system resources, try again later"), { responseCode: 452 }));
      const raw = Buffer.concat(chunks);
      chunks.length = 0;
      const mailFrom = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
      void processingSlot().then((release) => ingestRaw(raw, {
        mailFrom, rcptTo: session.envelope.rcptTo.map((r) => r.address), remoteIp: session.remoteAddress, heloHost: session.hostNameAppearsAs,
      }).finally(() => { release(); drop(); })).then(
        (results) => {
          const rejected = results.filter((r) => r.status === "rejected");
          if (rejected.length === results.length && results.length > 0) {
            const reason = (rejected[0]!.reason ?? "550 5.7.1 Message rejected by recipient policy").replace(/^\d{3}\s+/, "");
            return cb(Object.assign(new Error(reason), { responseCode: rejected[0]!.reason?.startsWith("552") ? 552 : 550 }));
          }
          if (results.every((r) => r.status === "over_quota")) return cb(Object.assign(new Error("4.2.2 Mailbox full"), { responseCode: 452 }));
          // Recipients who got nothing, by the address the sender used (a group's members share it).
          const byRcpt = new Map<string, typeof results>();
          for (const r of results) byRcpt.set(r.address.toLowerCase(), [...(byRcpt.get(r.address.toLowerCase()) ?? []), r]);
          const got = (rs: typeof results) => rs.some((r) => ["delivered", "duplicate", "spam", "quarantined"].includes(r.status));
          const lost = [...byRcpt.values()].filter((rs) => !got(rs));
          // Nobody got it because the addresses no longer exist (removed between RCPT TO and DATA): refused, so the
          // sender's server bounces instead of the message being accepted and lost.
          if (results.length && results.every((r) => r.status === "unknown")) {
            return cb(Object.assign(new Error("5.1.1 Recipient address rejected: user unknown"), { responseCode: 550 }));
          }
          // Nobody got it (some refused by policy, the rest full or unknown): refuse it, so the sender's server bounces.
          if (rejected.length && !results.some((r) => got([r]))) {
            return cb(Object.assign(new Error((rejected[0]!.reason ?? "550 5.7.1 Message rejected by recipient policy").replace(/^\d{3}\s+/, "")), { responseCode: 550 }));
          }
          // A recipient addressed directly whose mailbox filled up since RCPT TO: answered "try again later" for the
          // whole message. The sender's server resends it; everyone who already has it is recognised (ingest dedupes),
          // so only that recipient gets it, once there is room (or the sender is told, after its own retries).
          if (lost.some((rs) => rs.every((r) => r.status === "over_quota"))) {
            return cb(Object.assign(new Error("4.2.2 Mailbox full, try again later"), { responseCode: 452 }));
          }
          // Some refused after DATA: SMTP can't answer per recipient here, so it is logged (as with full mailboxes).
          if (rejected.length) console.warn(`[smtp] refused by policy after DATA for: ${rejected.map((r) => `${r.address} (${r.reason ?? "policy"})`).join(", ")}`);
          // A group member's full mailbox can't be reported per recipient after DATA (the group itself was delivered), so it
          // is logged rather than bounced (bouncing to an unverified sender is backscatter).
          const full = results.filter((r) => r.status === "over_quota");
          if (full.length) console.warn(`[smtp] mailbox full, message not delivered to: ${full.map((r) => r.address).join(", ")}`);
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

let listening = false;
server.on("error", (err: Error) => {
  console.error("[smtp] error", err);
  // Not listening (port in use, no permission ...): exit so the supervisor notices instead of a service that accepts nothing.
  if (!listening) process.exit(1);
});
server.listen(e.SMTP_INBOUND_PORT, e.SMTP_INBOUND_HOST, () => {
  listening = true;
  console.log(`[smtp] listening on ${e.SMTP_INBOUND_HOST}:${e.SMTP_INBOUND_PORT} as ${e.SMTP_HOSTNAME}`);
});

const stop = () => server.close(() => process.exit(0));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

// Admin console → Status sees this process (src/server/platform/heartbeat.ts).
startHeartbeat("smtp");
