/**
 * Inbound SMTP (MX) service. Accepts mail for hosted domains only (no open relay),
 * validates recipients at RCPT time, enforces size limits and per-IP rate limits,
 * offers STARTTLS when certificates are configured, and hands the raw message to
 * the email processing engine.
 */
import "../load-env";
import { startHeartbeat } from "../../src/server/platform/heartbeat";
import { SMTPServer, type SMTPServerDataStream, type SMTPServerSession } from "smtp-server";
import { env, numEnv } from "../../src/server/env";
import { isInternalAddress } from "../../src/server/migration/source";
import { loadTlsFiles } from "../../src/server/access/tls-files";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../../src/server/db";
import { ingestRaw, resolveRecipient } from "../../src/server/mail/ingest";
import { dataAnswer } from "../../src/server/mail/smtp-answer";
import { enqueue } from "../../src/server/platform/jobs";
import { INBOUND_DSN_QUEUE } from "../../src/server/mail/delivery";
import { perIpConcurrency } from "../../src/server/access/limits";
import { inboundTlsRefusal } from "../../src/server/mail/strict-tls";
import { recordSmtpRefusal } from "../../src/server/mail/mail-log";

const e = env();
const MAX_RCPT = 100;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX = Number(process.env.SMTP_RATE_PER_MINUTE || 120);
const MAX_CLIENTS = Number(process.env.SMTP_MAX_CLIENTS || 300);
/** Open connections from one address at once (SMTP_MAX_CLIENTS_PER_IP): one sender can't hold every slot open. */
const perIp = perIpConcurrency(numEnv("SMTP_MAX_CLIENTS_PER_IP", 20, { min: 1 }));
/**
 * Behind Docker's userland proxy (the default for published ports) every connection seems to come from the bridge's
 * gateway (172.17.0.1 ...): one private address for all senders, so the per-address limits above and the rate limit
 * throttle everyone together, and SPF checks the wrong address. Said once in the log when the first connections all
 * come from the same private address. DEPLOYMENT.md → Inbound SMTP and real client addresses.
 */
const firstPeers: string[] = [];
function notePeer(ip: string) {
  if (firstPeers.length >= 20) return;
  firstPeers.push(ip);
  if (firstPeers.length === 20 && firstPeers.every((p) => p === firstPeers[0]) && isInternalAddress(ip)) {
    console.warn(`[smtp] The first ${firstPeers.length} connections all came from ${ip}, a private address: senders' real addresses are probably hidden by Docker's userland proxy (or another NAT in front). Per-address limits (SMTP_MAX_CLIENTS_PER_IP), the rate limit and SPF then treat every sender as one. Publish port 25 with "network_mode: host" or turn off the userland proxy ("userland-proxy": false in /etc/docker/daemon.json); see DEPLOYMENT.md.`);
  }
}
const hits = new Map<string, number[]>();
/**
 * Memory for messages being received, all sessions together (SMTP_MAX_BUFFER_BYTES, 512 MB by default): each DATA
 * is held in memory until it is processed, so hundreds of large messages at once could use up the server's memory.
 * Past it a message is read and dropped and answered "try again later" (452). Processing runs a few at a time.
 */
const MAX_BUFFERED = Number(process.env.SMTP_MAX_BUFFER_BYTES || 512 * 1024 * 1024);
/**
 * Messages processed at once (SMTP_MAX_PROCESSING). Each holds a database connection while it is delivered, so the
 * default leaves the pool (DB_POOL_MAX, 10) room for everything else: half the pool, at most 16.
 */
const MAX_PROCESSING = Math.max(1, Number(process.env.SMTP_MAX_PROCESSING || Math.min(16, Math.floor(Number(process.env.DB_POOL_MAX || 10) / 2))));
let buffered = 0;
let processing = 0;
const waiting: (() => void)[] = [];
async function processingSlot(): Promise<() => void> {
  // A finishing message hands its slot straight to the next one waiting (the count doesn't drop in between), so a
  // message arriving at that moment can't slip in ahead and go past the limit.
  if (processing >= MAX_PROCESSING) await new Promise<void>((r) => waiting.push(r));
  else processing++;
  return () => { const next = waiting.shift(); if (next) next(); else processing--; };
}

/** Our trace header (RFC 5321 4.4), added on top of the message as it is stored. */
function receivedLine(session: SMTPServerSession): string {
  const clean = (v: string | undefined) => (v ?? "").replace(/[^\x21-\x7e]/g, "").slice(0, 255);
  const helo = clean(session.hostNameAppearsAs) || "unknown";
  const rdns = clean(session.clientHostname);
  const proto = (session as SMTPServerSession & { transmissionType?: string }).transmissionType || (session.secure ? "ESMTPS" : "ESMTP");
  const rcpts = session.envelope.rcptTo;
  return `Received: from ${helo} (${rdns && rdns !== `[${session.remoteAddress}]` ? `${rdns} ` : ""}[${clean(session.remoteAddress)}]) by ${e.SMTP_HOSTNAME} with ${clean(proto)} id ${clean(session.id)}${rcpts.length === 1 ? ` for <${clean(rcpts[0]!.address)}>` : ""}; ${new Date().toUTCString()}`;
}

/** Subject and Message-ID of a message, for a delivery report about it. */
function reportHeaders(raw: Buffer): { subject: string; messageId: string | null } {
  const head = (raw.subarray(0, 64 * 1024).toString("latin1").split(/\r?\n\r?\n/)[0] ?? "").replace(/\r?\n[ \t]+/g, " ");
  return { subject: /^subject:[ \t]*(.*)$/im.exec(head)?.[1]?.slice(0, 300) ?? "", messageId: /^message-id:[ \t]*(<[^>\r\n]+>)/im.exec(head)?.[1] ?? null };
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

/**
 * An unreadable certificate logs an error and runs without STARTTLS rather than crash-looping: senders that don't
 * require TLS still deliver. Senders that do (MTA-STS enforce, which Gmail and Microsoft honor) can't, so the problem
 * is reported with the heartbeat: Admin console → Status shows it, and our MTA-STS policies are served as "testing"
 * meanwhile (mail/mta-sts.ts). Outside production a missing certificate is normal and isn't reported.
 */
let tlsProblem: string | null = null;
const tls = loadTlsFiles("smtp", e.SMTP_TLS_KEY, e.SMTP_TLS_CERT, (m) => { console.error(m); tlsProblem = "unreadable"; });
if (!tls && e.NODE_ENV === "production") {
  tlsProblem ??= "not-configured";
  console.warn("[smtp] WARNING: STARTTLS disabled (no readable SMTP_TLS_KEY / SMTP_TLS_CERT)");
}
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
  banner: "Bishnoi ESMTP",
  authOptional: true,
  disabledCommands: tls ? ["AUTH"] : ["AUTH", "STARTTLS"], // MX port: no submission auth here
  ...(tls ?? {}),
  size: e.SMTP_MAX_MESSAGE_BYTES,
  maxClients: MAX_CLIENTS,
  logger: false,
  onConnect(session, cb) {
    notePeer(session.remoteAddress);
    if (rateLimited(session.remoteAddress)) return cb(Object.assign(new Error("Too many connections, slow down"), { responseCode: 421 }));
    if (!perIp.take(session.id, session.remoteAddress)) return cb(Object.assign(new Error("4.7.0 Too many connections from your address, try again later"), { responseCode: 421 }));
    cb();
  },
  onClose(session) { perIp.release(session.id); },
  onRcptTo(address, session, cb) {
    if (session.envelope.rcptTo.length >= MAX_RCPT) return cb(Object.assign(new Error("Too many recipients"), { responseCode: 452 }));
    const args = session.envelope.mailFrom ? (session.envelope.mailFrom.args as Record<string, string> | false) : false;
    const declared = Number((args && args.SIZE) || 0) || 0; // MAIL FROM:<...> SIZE=n

    resolveRecipient(address.address).then(
      async (r) => {
        // Admin console → Mail log: refusals of a hosted domain's recipients are logged for its organization.
        const refused = (code: number, reason: string) => void recordSmtpRefusal({ recipients: [address.address], code, reason, stage: "rcpt",
          mailFrom: session.envelope.mailFrom ? session.envelope.mailFrom.address : null, remoteIp: session.remoteAddress, helo: session.hostNameAppearsAs });
        if (!r) { refused(550, "5.1.1 Recipient address rejected: user unknown"); return cb(Object.assign(new Error("5.1.1 Recipient address rejected: user unknown"), { responseCode: 550 })); }
        if (!r.group && !r.stream && await mailboxFull(r.mailboxIds, declared)) { refused(452, "4.2.2 Mailbox full, try again later"); return cb(Object.assign(new Error("4.2.2 Mailbox full, try again later"), { responseCode: 452 })); }
        // The recipient's organization requires TLS for mail from this sender's domain (Admin → Mail policies → Encrypted delivery).
        const tlsRefusal = await inboundTlsRefusal(session.envelope.mailFrom ? session.envelope.mailFrom.address : "", address.address, Boolean(session.secure));
        if (tlsRefusal) { refused(530, tlsRefusal); return cb(Object.assign(new Error(tlsRefusal), { responseCode: 530 })); }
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
    // Admin console → Mail log: a message refused here is logged for the organizations of its recipients.
    const refused = (code: number, reason: string) => void recordSmtpRefusal({ recipients: session.envelope.rcptTo.map((r) => r.address), code, reason, stage: "data",
      mailFrom: session.envelope.mailFrom ? session.envelope.mailFrom.address : null, remoteIp: session.remoteAddress, helo: session.hostNameAppearsAs });
    stream.on("end", () => {
      if (tooBig || stream.sizeExceeded) { drop(); refused(552, "5.3.4 Message too large"); return cb(Object.assign(new Error("5.3.4 Message too large"), { responseCode: 552 })); }
      if (overloaded) return cb(Object.assign(new Error("4.3.1 Insufficient system resources, try again later"), { responseCode: 452 }));
      const raw = Buffer.concat(chunks);
      chunks.length = 0;
      const mailFrom = session.envelope.mailFrom ? session.envelope.mailFrom.address : "";
      void processingSlot().then((release) => ingestRaw(raw, {
        mailFrom, rcptTo: session.envelope.rcptTo.map((r) => r.address), remoteIp: session.remoteAddress, heloHost: session.hostNameAppearsAs,
      }, { received: receivedLine(session) }).finally(() => { release(); drop(); })).then(
        (results) => {
          const answer = dataAnswer(results);
          if (answer.code !== 250) return cb(Object.assign(new Error(answer.message ?? "Message refused"), { responseCode: answer.code }));
          // Accepted: what couldn't be delivered after DATA (SMTP can't answer per recipient here) is logged, and a
          // verified sender is told about a directly addressed recipient whose mailbox was full.
          const rejected = results.filter((r) => r.status === "rejected");
          if (rejected.length) console.warn(`[smtp] refused by policy after DATA for: ${rejected.map((r) => `${r.address} (${r.reason ?? "policy"})`).join(", ")}`);
          const full = results.filter((r) => r.status === "over_quota");
          if (full.length) console.warn(`[smtp] mailbox full, message not delivered to: ${full.map((r) => r.address).join(", ")}`);
          const tell = answer.fullDirect.filter((r) => r.senderVerified);
          if (mailFrom && tell.length) {
            void enqueue(INBOUND_DSN_QUEUE, { to: mailFrom, recipients: [...new Set(tell.map((r) => r.address))], ...reportHeaders(raw), dsnId: crypto.randomUUID() }, { maxAttempts: 6 })
              .catch((err: unknown) => console.error("[smtp] couldn't queue a delivery report", err));
          }
          cb();
        },
        (err: unknown) => {
          console.error("[smtp] ingest failed", err);
          refused(451, "4.3.0 Temporary processing failure, try again later");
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
startHeartbeat("smtp", () => ({ tlsProblem }));
