/**
 * Email delivery engine. Remote delivery runs either through a smart-host relay
 * (recommended) or directly to recipient MX hosts, with DKIM signing per sender
 * domain. SMTP 5xx → permanent failure + bounce (DSN) into the sender's inbox;
 * 4xx / network errors → retried with backoff by the job engine.
 */
import { sealForwarded, type Verdict } from "./arc-seal";
import { dnsResolver } from "../platform/dns";
import nodemailer, { type Transporter } from "nodemailer";
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, schema, type DBOrTx } from "../db";
import { env, numEnv } from "../env";
import { blobStore } from "../platform/storage";
import { decryptSecret } from "../security/crypto";
import { enqueue, PermanentJobError, RequeueJobError } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { domainOf } from "./address";
import { ingestRaw, resolveRecipient, type AuthResults } from "./ingest";
import { recordStat } from "../reports/stats";
import { recordRelayAttempt } from "./mail-log";
import { relayHeader } from "./relay-tag";
import { applyStsPolicy, stsPolicyFor } from "./mta-sts";
import { daneFor, daneTlsOptions } from "./dane";
import { orgStrictTls, requirementFor, strictTlsDeferral, strictTlsOptions, type TlsRequirement } from "./strict-tls";
import { lookup } from "node:dns/promises";
import { createHash } from "node:crypto";
import { isInternalAddress } from "../migration/source";

/**
 * Where to connect for an MX host: refused (null) when ANY address it resolves to is internal (an MX record can
 * point anywhere, and a name with one public and one private address would let the connection land inside).
 * The connection then goes to the vetted address itself, so a second DNS answer can't swap in another one.
 * `address` is undefined only for lab setups (ALLOW_PRIVATE_MX=1). A name that doesn't resolve is a temporary
 * failure (`problem`), never a connection by name: that would look the name up again, unchecked, and a second
 * answer (DNS rebinding: a failure first, an internal address next) could land inside.
 */
async function vetMxHost(host: string): Promise<{ address?: string; problem?: string } | null> {
  if (process.env.ALLOW_PRIVATE_MX === "1") return {};
  let addrs: { address: string; family: number }[];
  try {
    addrs = await lookup(host.replace(/\.$/, ""), { all: true });
  } catch (err) {
    return { problem: `451 4.4.3 DNS lookup for ${host} failed (${(err as { code?: string }).code ?? (err as Error).message})` };
  }
  if (!addrs.length) return { problem: `451 4.4.3 DNS lookup for ${host} returned no addresses` };
  if (addrs.some((a) => isInternalAddress(a.address))) return null;
  // IPv4 first: many senders have no IPv6 route.
  return { address: (addrs.find((a) => a.family === 4) ?? addrs[0]!).address };
}
import { recordTlsSession, resultType, systemReportTransport, sendTlsReports, type TlsPolicy } from "./tls-report";

export interface SmtpSendResult {
  accepted: string[];
  rejected: { address: string; response: string; permanent: boolean; giveUpEarly?: boolean }[];
}

/** requireTls: the organization's encrypted-delivery requirement for a recipient domain (strict-tls.ts), or null. */
export type SendOptions = { requireTls?: (domain: string) => TlsRequirement | null };

export interface Transport {
  send(raw: Buffer, envelope: { from: string; to: string[] }, dkim?: { domainName: string; keySelector: string; privateKey: string }, opts?: SendOptions): Promise<SmtpSendResult>;
  /** Why this transport can't send anything right now (its settings), or null: deliveries wait without using attempts. */
  paused?(): string | null;
}

/** Errors that end the whole SMTP transaction before any recipient was answered: about the connection, not the recipients. */
const TRANSACTION_CODES = new Set(["EAUTH", "ECONNECTION", "ETIMEDOUT", "ESOCKET", "ETLS", "EDNS", "EPROTOCOL", "EREQUIRETLS"]);
const TRANSACTION_COMMAND = /^(CONN|API|GREETING|EHLO|HELO|LHLO|STARTTLS|AUTH|MAIL|RSET)\b/i;

/**
 * How long after the message was sent a refusal that won't fix itself soon (giveUpEarly) from the sender's own
 * outgoing server (Send mail as, through their SMTP account) is given up and the sender told, instead of being retried
 * for the whole ~15 hours of a delivery job. By time, not attempts: the first retries come within minutes. The same
 * goes for the server's relay refusing a sender at MAIL FROM (SES or SendGrid refusing an unverified sender domain):
 * that is about this sender, not everyone's mail. The relay refusing our login is the server's setting: deliverRemote
 * holds the mail (at most RELAY_HOLD_MAX_HOURS).
 */
export const GIVE_UP_EARLY_AFTER_MS = 60 * 60_000;

/** How long mail held by the server (relay settings, relay refusing our login) waits before it fails, from sending. */
export const relayHoldMaxMs = () => numEnv("RELAY_HOLD_MAX_HOURS", 72, { min: 1 }) * 3600_000;
/** What the sender's bounce says about mail held by the server for too long (no server details). */
export const heldTooLong = (hours: number) => `451 4.3.2 Outgoing mail was held by the server for more than ${hours} hours and was given up`;

/**
 * An SMTP error as a recipient outcome. Only a 5xx answer to a recipient (RCPT TO) or to the message (DATA) is
 * permanent; a 5xx while connecting, greeting, authenticating or at MAIL FROM (a relay refusing our login, "554 no
 * service") says nothing about the recipients, so it is temporary: retried, never bounced at once.
 * Two of those are about us and rarely pass by themselves: a login refused (535) and a sender refused at MAIL FROM
 * (5.1.x / 5.7.x, "550 5.7.1 sender not permitted"). They are marked giveUpEarly: the delivery fails (and the sender
 * is told) GIVE_UP_EARLY_AFTER_MS after sending, through the sender's own SMTP account (Send mail as) and, for a
 * sender refused, through the server's relay. The server's relay refusing our login (refusalKind "auth") holds
 * outgoing mail instead and tells the operator (deliverRemote, relay-breaker.ts). Connection, greeting, TLS and
 * timeout problems stay temporary.
 */
export function errInfo(err: unknown): { response: string; permanent: boolean; giveUpEarly: boolean } {
  const e = err as { responseCode?: number; response?: string; message?: string; code?: string; command?: string };
  const code = e.responseCode ?? 0;
  const response = e.response ?? e.message ?? String(err);
  const wholeTransaction = (e.code !== undefined && TRANSACTION_CODES.has(e.code)) || (typeof e.command === "string" && TRANSACTION_COMMAND.test(e.command));
  return { response, permanent: !wholeTransaction && code >= 500 && code < 600, giveUpEarly: refusalKind(err) !== null };
}

/** A refusal about us rather than the recipients: our login (535) or the sender at MAIL FROM (5.1.x / 5.7.x). */
export function refusalKind(err: unknown): "auth" | "sender" | null {
  const e = err as { responseCode?: number; response?: string; message?: string; code?: string; command?: string };
  const code = e.responseCode ?? 0;
  const response = e.response ?? e.message ?? String(err);
  if (e.code === "EAUTH" && (code === 535 || /^535\b/.test(response))) return "auth";
  if (typeof e.command === "string" && /^MAIL\b/i.test(e.command) && code >= 500 && code < 600 && /\b5\.[17]\.\d{1,3}\b/.test(response)) return "sender";
  return null;
}

/** Socket timeouts for outbound SMTP: below the job engine's stale-lock threshold (running jobs also refresh their lock). */
const SOCKET_TIMEOUT_MS = numEnv("SMTP_SOCKET_TIMEOUT_MS", 180_000, { min: 1000 });
const timeouts = () => ({ connectionTimeout: 60_000, greetingTimeout: 60_000, socketTimeout: SOCKET_TIMEOUT_MS, dnsTimeout: 30_000 });

const isLoopbackHost = (h: string) => /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(h.trim());

/**
 * Whether the relay connection must be encrypted. Required unless the relay is on this machine, or
 * SMTP_RELAY_REQUIRE_TLS=false (a relay on a trusted private network without STARTTLS). Not tied to
 * NODE_ENV, which is often unset for the services.
 */
export function relayRequiresTls(e: { SMTP_RELAY_HOST?: string; SMTP_RELAY_SECURE: boolean }): boolean {
  if (e.SMTP_RELAY_SECURE) return false; // implicit TLS already
  if (process.env.SMTP_RELAY_REQUIRE_TLS === "false") return false;
  return !isLoopbackHost(e.SMTP_RELAY_HOST ?? "");
}

/**
 * What senders see on a delivery held back by the server's own settings (relayConfigProblem): the details are for
 * Admin console → Status, not for them. A fixed message the interface translates.
 */
export const OUTGOING_PAUSED = "Outgoing mail is paused by the server; your administrator has been told.";

/** The relay settings can't work: a message for Admin console → Status and the worker log. */
export function relayConfigProblem(): string | null {
  const e = env();
  if (e.OUTBOUND_MODE === "relay" && !e.SMTP_RELAY_HOST) return "Outbound mail is set to go through a relay (OUTBOUND_MODE=relay) but SMTP_RELAY_HOST is not configured; it will be retried once an administrator sets it";
  return null;
}

/** RFC 7505 "null MX" (a single MX record with the root as exchange): the domain accepts no mail. */
export function isNullMx(mx: { exchange: string }[]): boolean {
  return mx.length > 0 && mx.every((r) => r.exchange === "" || r.exchange === ".");
}

export class NodemailerTransport implements Transport {
  paused(): string | null {
    return relayConfigProblem();
  }

  async send(raw: Buffer, envelope: { from: string; to: string[] }, dkim?: { domainName: string; keySelector: string; privateKey: string }, opts: SendOptions = {}): Promise<SmtpSendResult> {
    const e = env();
    if (e.OUTBOUND_MODE === "relay") {
      const problem = relayConfigProblem();
      if (problem) throw new Error(problem); // temporary: kept queued (with this as the status) until the configuration is fixed
      // Encrypted delivery required for some recipients: the relay connection must be encrypted, or they wait (and bounce in the end).
      const plainRelay = !e.SMTP_RELAY_SECURE && !relayRequiresTls(e);
      const held = plainRelay && opts.requireTls ? envelope.to.filter((r) => opts.requireTls!(domainOf(r))) : [];
      if (held.length) {
        const rest = envelope.to.filter((r) => !held.includes(r));
        const refused = held.map((address) => ({ address, response: strictTlsDeferral(domainOf(address), "the relay connection isn't encrypted"), permanent: false }));
        if (!rest.length) return { accepted: [], rejected: refused };
        const r = await this.send(raw, { from: envelope.from, to: rest }, dkim);
        return { accepted: r.accepted, rejected: [...r.rejected, ...refused] };
      }
      const t = nodemailer.createTransport({
        host: e.SMTP_RELAY_HOST, port: e.SMTP_RELAY_PORT, secure: e.SMTP_RELAY_SECURE, requireTLS: relayRequiresTls(e),
        auth: e.SMTP_RELAY_USER ? { user: e.SMTP_RELAY_USER, pass: e.SMTP_RELAY_PASS ?? "" } : undefined, dkim, ...timeouts(),
      });
      return this.sendVia(t, raw, envelope);
    }
    // Direct-to-MX: group recipients by domain and try MX hosts in preference order. Each domain's outcome is
    // recorded on its own, so a domain that is down doesn't make the others (already accepted) be sent again.
    const byDomain = new Map<string, string[]>();
    for (const r of envelope.to) byDomain.set(domainOf(r), [...(byDomain.get(domainOf(r)) ?? []), r]);
    const result: SmtpSendResult = { accepted: [], rejected: [] };
    const fail = (rcpts: string[], response: string, permanent: boolean, giveUpEarly = false) => result.rejected.push(...rcpts.map((address) => ({ address, response, permanent, giveUpEarly })));
    for (const [domain, rcpts] of byDomain) {
      let mx: { exchange: string; priority: number }[] = [];
      try {
        mx = (await dnsResolver().resolveMx(domain)).sort((a, b) => a.priority - b.priority);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ENOTFOUND") { fail(rcpts, `550 5.1.2 The domain ${domain} does not exist`, true); continue; }
        if (code !== "ENODATA") { fail(rcpts, `451 4.4.3 DNS lookup for ${domain} failed (${code ?? String(err)})`, false); continue; }
        mx = [{ exchange: domain, priority: 0 }]; // no MX records: RFC 5321 §5.1 implicit MX
      }
      if (isNullMx(mx)) { fail(rcpts, `556 5.1.10 The domain ${domain} does not accept email (null MX)`, true); continue; }
      // Never an empty host: nodemailer would connect to localhost.
      const usable = mx.filter((h) => h.exchange && h.exchange !== "." && !isLoopbackHost(h.exchange));
      if (!usable.length) { fail(rcpts, `550 5.4.4 No usable mail server for ${domain}`, true); continue; }
      // MTA-STS: an enforced policy limits the hosts and requires TLS with a valid certificate. Failing it is temporary.
      const stsPolicy = await stsPolicyFor(domain).catch((err: unknown) => { console.warn(`[mta-sts] ${domain}:`, err); return null; });
      const sts = applyStsPolicy(stsPolicy, usable);
      const stsReport: TlsPolicy | null = stsPolicy?.mode === "enforce" ? { type: "sts", strings: ["version: STSv1", `mode: ${stsPolicy.mode}`, ...stsPolicy.mx.map((m) => `mx: ${m}`), `max_age: ${stsPolicy.maxAge}`] } : null;
      if (sts.problem) {
        if (stsReport) await recordTlsSession(domain, stsReport, usable[0]!.exchange, false, "validation-failure");
        fail(rcpts, `451 4.7.5 Not delivered to ${domain}: ${sts.problem}`, false); continue;
      }
      const hosts = sts.hosts;
      let last: { response: string; permanent: boolean; giveUpEarly?: boolean } | null = null;
      let done = false;
      for (const host of hosts) {
        // DANE (RFC 7672) takes precedence over MTA-STS for a host with DNSSEC-signed TLSA records.
        // Never to an internal address (an MX record can point anywhere); ALLOW_PRIVATE_MX=1 for lab setups.
        const vetted = await vetMxHost(host.exchange);
        if (!vetted) { last = { response: `451 4.4.4 ${host.exchange} resolves to an internal address`, permanent: false }; continue; }
        if (vetted.problem) { last = { response: vetted.problem, permanent: false }; continue; }
        let dane: Awaited<ReturnType<typeof daneFor>>;
        try { dane = await daneFor(domain, host.exchange); } catch (err) {
          last = { response: `451 4.7.5 ${(err as Error).message}`, permanent: false };
          if (stsReport) await recordTlsSession(domain, stsReport, host.exchange, false, "tlsa-invalid");
          continue;
        }
        const report: TlsPolicy | null = dane ? { type: "tlsa", strings: dane.records.map((r) => `${r.usage} ${r.selector} ${r.matching} ${r.data.toString("hex")}`) } : stsReport;
        // The organization requires TLS to this domain (strict-tls.ts): never plaintext; DANE and MTA-STS, when they apply, are stricter still.
        const required = opts.requireTls?.(domain) ?? null;
        try {
          const tls = dane
            ? dane.unusable ? { requireTLS: true, opportunisticTLS: false, tls: { rejectUnauthorized: false } } : await daneTlsOptions(domain, host.exchange, dane.records, e.SMTP_HOSTNAME, 25, vetted.address)
            : sts.enforce
              ? { requireTLS: true, opportunisticTLS: false, tls: { servername: host.exchange.replace(/\.$/, ""), rejectUnauthorized: true, minVersion: "TLSv1.2" as const } }
              : required ? strictTlsOptions(required, host.exchange.replace(/\.$/, "")) : { opportunisticTLS: true };
          // Connected by the vetted address; the certificate is still checked against (and SNI sent for) the MX name.
          const servername = host.exchange.replace(/\.$/, "");
          const t = nodemailer.createTransport({
            host: vetted.address ?? host.exchange, port: 25, secure: false, ...tls,
            tls: { servername, ...("tls" in tls ? tls.tls : {}) }, name: e.SMTP_HOSTNAME, dkim, ...timeouts(),
          });
          const r = await this.sendVia(t, raw, { from: envelope.from, to: rcpts });
          if (report) await recordTlsSession(domain, report, host.exchange, true);
          result.accepted.push(...r.accepted);
          result.rejected.push(...r.rejected);
          done = true;
          break;
        } catch (err) {
          last = errInfo(err);
          const tlsProblem = Boolean((err as { resultType?: string }).resultType) || /TLS|certificate|CERT|DANE|STARTTLS/i.test(`${(err as Error).message} ${(err as { code?: string }).code ?? ""}`);
          if (report && tlsProblem) {
            await recordTlsSession(domain, report, host.exchange, false, resultType(err));
            last = { response: `451 4.7.5 TLS to ${host.exchange} failed: ${(err as Error).message}`, permanent: false };
          } else if (required && (tlsProblem || /EREQUIRETLS|ETLS/.test((err as { code?: string }).code ?? ""))) {
            last = { response: strictTlsDeferral(domain, `${host.exchange}: ${(err as Error).message}`), permanent: false };
          }
          if (last.permanent) {
            fail(rcpts, last.response, true);
            done = true;
            break;
          }
        }
      }
      if (!done) fail(rcpts, last?.response ?? `451 4.4.1 No mail server for ${domain} accepted the connection`, false, Boolean(last?.giveUpEarly));
    }
    return result;
  }

  private async sendVia(t: Transporter, raw: Buffer, envelope: { from: string; to: string[] }): Promise<SmtpSendResult> {
    try {
      const info = await t.sendMail({ envelope, raw });
      const rejectedErrs = (info as unknown as { rejectedErrors?: unknown[] }).rejectedErrors ?? [];
      return {
        accepted: (info.accepted as string[]).map(String),
        rejected: (info.rejected as string[]).map((address, i) => ({ address: String(address), ...errInfo(rejectedErrs[i] ?? "rejected") })),
      };
    } catch (err) {
      // Every recipient refused at RCPT TO: nodemailer throws, but lists each address with its own answer.
      const e = err as { code?: string; rejected?: unknown[]; rejectedErrors?: unknown[] };
      if (e.code === "EENVELOPE" && Array.isArray(e.rejected) && e.rejected.length) {
        return { accepted: [], rejected: e.rejected.map((address, i) => ({ address: String(address), ...errInfo(e.rejectedErrors?.[i] ?? err) })) };
      }
      throw err;
    } finally {
      t.close();
    }
  }
}

let transport: Transport = new NodemailerTransport();

/** The sending mailbox's organization's encrypted-delivery requirements (strict-tls.ts), for transport.send. */
async function strictTlsSendOptions(mailboxId: string): Promise<SendOptions> {
  const box = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { orgId: true } });
  if (!box) return {};
  const s = await orgStrictTls(box.orgId);
  return s.outbound.length ? { requireTls: (domain) => requirementFor(s, domain) } : {};
}
export function setTransport(t: Transport) {
  transport = t;
}

async function dkimFor(fromAddress: string) {
  const domain = await getDb().query.domains.findFirst({ where: eq(schema.domains.name, domainOf(fromAddress)) });
  // Only once the key's DNS record has been found (domain-dns.ts), so receivers can verify the signature.
  if (!domain?.dkimPrivateKeyEnc || !domain.verifiedAt || !domain.dkimVerifiedAt) return undefined;
  return { domainName: domain.name, keySelector: domain.dkimSelector, privateKey: decryptSecret(domain.dkimPrivateKeyEnc) };
}

/**
 * Group mail for members outside the organization (job group.relay): the original message,
 * envelope sender = the group (like a mailing list), signed with the group domain's DKIM key.
 * Temporary failures retry; permanent ones are logged (the sender isn't bounced for them).
 */
export async function deliverGroupRelay(payload: { from: string; rawKey: string; to: string[]; tries?: number; auth?: Verdict; mailFrom?: string | null; headerFrom?: string | null }): Promise<void> {
  if (!payload.to.length) return;
  const signer = await dkimFor(payload.from);
  const marked = groupRelayRaw(await blobStore().get(payload.rawKey), payload.from);
  // ARC: what we saw when it reached the group, so outside members' servers can trust the original sender.
  const raw = payload.auth ? await sealForwarded(marked, signer, payload.auth, payload.mailFrom ?? null, payload.headerFrom ?? null) : marked;
  const result = await transport.send(raw, { from: payload.from, to: payload.to }, signer);
  const retry = result.rejected.filter((r) => !r.permanent).map((r) => r.address);
  for (const r of result.rejected.filter((x) => x.permanent)) console.warn("[group.relay]", payload.from, "->", r.address, r.response);
  const tries = Number(payload.tries ?? 0) + 1;
  if (retry.length && tries < 10) {
    const { enqueue, backoffMs } = await import("../platform/jobs");
    await enqueue("group.relay", { ...payload, to: retry, tries }, { runAt: new Date(Date.now() + backoffMs(tries)), maxAttempts: 10 });
  }
}

/**
 * The copy relayed to outside members: the original with this group's loop marker (a copy coming back, from a member
 * who forwards to the group, isn't relayed again: ingest.ts relayedBy) and, unless it already has them, list headers,
 * so outside members' automatic replies (vacation, RFC 3834) don't answer the whole group.
 */
export function groupRelayRaw(raw: Buffer, groupAddress: string): Buffer {
  // The header block ends at the first empty line, whatever the line endings (some senders use bare LF); only the
  // header block is searched, so a body line starting "List-Id:" doesn't count.
  const window = raw.subarray(0, Math.min(raw.length, 256 * 1024)).toString("latin1");
  const blank = /\r?\n\r?\n/.exec(window);
  const head = blank ? window.slice(0, blank.index) : window;
  const eol = blank ? (blank[0].startsWith("\r\n") ? "\r\n" : "\n") : /\n/.test(window) && !/\r\n/.test(window) ? "\n" : "\r\n";
  const has = (name: string) => new RegExp(`^${name}:`, "im").test(head);
  const address = groupAddress.replace(/[\r\n<>,]/g, "");
  const messageId = /^message-id:[ \t]*(<[^>\r\n]+>)/im.exec(head.replace(/\r?\n[ \t]+/g, " "))?.[1] ?? null;
  const lines = [
    // Counts as a hop for forwarding loops (forwarding.ts loopHops); the keyed marker is what stops this group's
    // copy being relayed again (relay-tag.ts), which nobody outside can add.
    `X-Relaymail-Loop: ${address}`,
    relayHeader(address, messageId),
    ...(has("list-id") ? [] : [`List-Id: <${address.replace("@", ".")}>`]),
    ...(has("precedence") ? [] : ["Precedence: list"]),
  ];
  return Buffer.concat([Buffer.from(`${lines.join(eol)}${eol}`, "latin1"), raw]);
}

type BouncedMessage = { subject: string; fromAddress: string | null; messageIdHeader: string | null };
type Failure = { address: string; response: string };
export const BOUNCE_QUEUE = "mail.bounce";

/**
 * Queues a delivery status notification for the sender (job mail.bounce, retried on its own). Pass the
 * transaction that records the failure so both commit together. The DSN gets a fixed Message-ID, so
 * running it again (retry, or an immediate attempt plus the job) never gives the sender two copies.
 */
export async function queueBounce(tx: DBOrTx | undefined, mailboxId: string, msg: BouncedMessage, failures: Failure[], opts: { runAt?: Date } = {}) {
  const payload = { mailboxId, msg: { subject: msg.subject, fromAddress: msg.fromAddress, messageIdHeader: msg.messageIdHeader }, failures, dsnId: crypto.randomUUID() };
  if (failures.length) {
    await enqueue(BOUNCE_QUEUE, payload, { tx, maxAttempts: 10, runAt: opts.runAt });
    const { queueWebhooks } = await import("../platform/webhooks");
    await queueWebhooks("message.bounced", mailboxId, { subject: msg.subject, from: msg.fromAddress, messageIdHeader: msg.messageIdHeader,
      failures: failures.map((f) => ({ recipient: f.address, response: f.response })) }, tx);
  }
  return payload;
}

export async function bounceJob(p: Record<string, unknown>): Promise<void> {
  const msg = (p.msg ?? {}) as BouncedMessage;
  await bounce(String(p.mailboxId ?? ""), { subject: String(msg.subject ?? ""), fromAddress: msg.fromAddress ?? null, messageIdHeader: msg.messageIdHeader ?? null },
    Array.isArray(p.failures) ? (p.failures as Failure[]) : [], { dsnId: typeof p.dsnId === "string" ? p.dsnId : undefined });
}

/**
 * Job handler: deliver one outbound message to the listed remote recipients. Each recipient's outcome is
 * recorded (accepted → sent, 5xx → bounced, otherwise deferred and retried). On the job's last attempt
 * recipients still deferred are marked failed and the sender gets a bounce. Rows left "sending" by a
 * worker that died mid-send are picked up again (the job lock means only one run at a time).
 */
export async function deliverRemote(payload: { messageId: string; deliveryIds: string[] }, ctx: { attempt: number; final?: boolean }): Promise<void> {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: eq(schema.messages.id, payload.messageId) });
  if (!msg?.rawBlobKey || !msg.fromAddress) throw new PermanentJobError("Message missing or not built");
  const pending = await db.select().from(schema.deliveries)
    .where(and(inArray(schema.deliveries.id, payload.deliveryIds), inArray(schema.deliveries.state, ["queued", "deferred", "sending"])));
  if (!pending.length) return;
  // Send mail as: through the person's own SMTP server, or from us with the mailbox as envelope sender (and its DKIM key).
  const { sendAsFor, smtpConfigOf, getUserSmtp, noteSendAsError } = await import("./send-as");
  const sendAs = await sendAsFor(msg.mailboxId, msg.fromAddress);
  const smtp = sendAs ? smtpConfigOf(sendAs) : null;
  const mailbox = sendAs && !smtp ? await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, msg.mailboxId) }) : null;
  const envFrom = mailbox?.address ?? msg.fromAddress;
  const to = pending.map((p) => p.recipient);
  // The server can't send at all until an administrator fixes its settings: held without using up attempts (so the
  // mail doesn't bounce after the retries run out), and the sender sees a plain note, not the setting names.
  const configProblem = smtp ? null : transport.paused?.() ?? null;
  /**
   * Held by the server (its settings, or its relay refusing our login): every pending delivery waits, without using
   * attempts, the sender sees the plain note, and the administrators of the organization whose mail is held are told
   * (once a day), as that note says; the operator gets the details (sending-alerts.ts). Mail held longer than
   * RELAY_HOLD_MAX_HOURS after sending fails instead, and the sender gets the usual bounce.
   */
  const hold = async (problem: "relay" | "relay_refused", reason: string, opts: { detail?: string; delayMs?: number } = {}): Promise<void> => {
    const maxMs = relayHoldMaxMs();
    const since = (msg.sentAt ?? msg.createdAt).getTime();
    if (Date.now() - since >= maxMs) {
      const response = heldTooLong(Math.round(maxMs / 3600_000));
      console.error(`[deliver] message ${msg.id} held for too long (${reason}): failed`);
      await db.transaction(async (tx) => {
        await tx.update(schema.deliveries).set({ state: "failed", remoteResponse: response, lastError: response, updatedAt: new Date() }).where(inArray(schema.deliveries.id, pending.map((p) => p.id)));
        await queueBounce(tx, msg.mailboxId, msg, pending.map((p) => ({ address: p.recipient, response })));
      });
      await publish({ type: "mail.changed", mailboxId: msg.mailboxId, messageIds: [msg.id] });
      return;
    }
    await db.update(schema.deliveries).set({ state: "deferred", lastError: OUTGOING_PAUSED, updatedAt: new Date() }).where(inArray(schema.deliveries.id, pending.map((p) => p.id)));
    await publish({ type: "mail.changed", mailboxId: msg.mailboxId, messageIds: [msg.id] });
    const { alertAdminsOnce } = await import("./sending-alerts");
    const box = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, msg.mailboxId), columns: { orgId: true } });
    if (box) await alertAdminsOnce(box.orgId, problem, new Date(), opts.detail ?? reason).catch((e: unknown) => console.error("[deliver] could not tell administrators", e));
    // Never later than the hold's end, so mail held too long fails close to RELAY_HOLD_MAX_HOURS.
    throw new RequeueJobError(reason, Math.max(1_000, Math.min(opts.delayMs ?? 5 * 60_000, since + maxMs - Date.now() + 1_000)));
  };
  if (configProblem) return hold("relay", configProblem);
  // The relay refusing our login: held deliveries don't connect until the pause is over; then one of them tries.
  // (The transport throws only for the relay: direct delivery reports each domain's outcome.)
  const viaRelay = !smtp;
  if (viaRelay && env().OUTBOUND_MODE === "relay") {
    const { relayGate } = await import("./relay-breaker");
    const gate = await relayGate();
    if (!gate.allowed) return hold("relay_refused", "The relay refused the server's login; waiting before trying again", { delayMs: gate.waitMs + Math.floor(Math.random() * 30_000) });
  }
  const raw = await blobStore().get(msg.rawBlobKey);
  await db.update(schema.deliveries).set({ state: "sending", attempts: ctx.attempt, updatedAt: new Date() }).where(inArray(schema.deliveries.id, pending.map((p) => p.id)));
  let result: SmtpSendResult;
  let relayKind: "auth" | "sender" | null = null;
  try {
    result = smtp ? await getUserSmtp().send(smtp, raw, { from: msg.fromAddress, to }) : await transport.send(raw, { from: envFrom, to }, await dkimFor(envFrom), await strictTlsSendOptions(msg.mailboxId));
    if (smtp) await noteSendAsError(msg.mailboxId, msg.fromAddress, null);
  } catch (err) {
    // The whole attempt failed (connection, TLS, relay settings ...): the same outcome for every recipient.
    const info = errInfo(err);
    if (smtp) await noteSendAsError(msg.mailboxId, msg.fromAddress, `Sending through ${smtp.host} failed: ${info.response}`).catch(() => undefined);
    // The server's relay refused our login: a server setting, so not a reason to bounce everyone's mail. Held like the settings above;
    // nobody tries the relay again until the pause is over (relay-breaker.ts). A sender refused at MAIL FROM is
    // about this sender: retried, and given up an hour after sending (below), like through their own account.
    const kind = refusalKind(err);
    relayKind = kind;
    if (viaRelay && kind === "auth") {
      console.error(`[deliver] outgoing mail held: the relay refused the server's login: ${info.response}`);
      const { relayRefused } = await import("./relay-breaker");
      const pause = await relayRefused(info.response);
      return hold("relay_refused", `The relay refused: ${info.response}`, { detail: info.response, delayMs: pause.until.getTime() - Date.now() + Math.floor(Math.random() * 30_000) });
    }
    result = { accepted: [], rejected: to.map((address) => ({ address, ...info })) };
  }
  // Got past the relay's login: any pause for a refused login is over, and mail held by it can go now.
  if (viaRelay) {
    const { relayAccepted } = await import("./relay-breaker");
    if (await relayAccepted().catch(() => false)) await resumePausedDeliveries().catch((e: unknown) => console.error("[deliver] could not resume held mail", e));
  }

  const accepted = new Set(result.accepted.map((a) => a.toLowerCase()));
  // Given up early only through the sender's own SMTP account or for a sender the relay refused, an hour after sending.
  const giveUpEarly = (Boolean(smtp) || (viaRelay && relayKind === "sender")) && msg.sentAt !== null && Date.now() - msg.sentAt.getTime() >= GIVE_UP_EARLY_AFTER_MS;
  const failures: Failure[] = [];
  const deferred: string[] = [];
  await db.transaction(async (tx) => {
    for (const p of pending) {
      const rej = result.rejected.find((r) => r.address.toLowerCase() === p.recipient.toLowerCase());
      const now = new Date();
      if (accepted.has(p.recipient.toLowerCase()) && !rej) {
        await tx.update(schema.deliveries).set({ state: "sent", remoteResponse: "250 accepted", lastError: null, updatedAt: now }).where(eq(schema.deliveries.id, p.id));
      } else if (rej?.permanent || (rej?.giveUpEarly && giveUpEarly)) {
        // Refused for good, or a login / sender refusal that kept coming back: failed, and the sender gets a bounce.
        await tx.update(schema.deliveries).set({ state: rej.permanent ? "bounced" : "failed", remoteResponse: rej.response, lastError: rej.response, updatedAt: now }).where(eq(schema.deliveries.id, p.id));
        failures.push({ address: p.recipient, response: rej.response });
      } else {
        const response = rej?.response ?? "The receiving server did not confirm the message";
        if (ctx.final) {
          await tx.update(schema.deliveries).set({ state: "failed", remoteResponse: response, lastError: response, updatedAt: now }).where(eq(schema.deliveries.id, p.id));
          failures.push({ address: p.recipient, response: `Delivery was retried for ${ctx.attempt} attempts and given up: ${response}` });
        } else {
          await tx.update(schema.deliveries).set({ state: "deferred", lastError: response, updatedAt: now }).where(eq(schema.deliveries.id, p.id));
          deferred.push(response);
        }
      }
    }
    // Failed recipients and the bounce to the sender commit together; the bounce job retries on its own.
    await queueBounce(tx, msg.mailboxId, msg, failures);
  });
  // Admin console → Mail log: this attempt's answer per recipient (mail-log.ts; never fails the delivery).
  await recordRelayAttempt({ mailboxId: msg.mailboxId, messageId: msg.id, attempt: ctx.attempt, via: smtp ? "own_smtp" : env().OUTBOUND_MODE === "relay" ? "relay" : "direct", deliveryIds: pending.map((p) => p.id) });
  await publish({ type: "mail.changed", mailboxId: msg.mailboxId, messageIds: [msg.id] });
  if (deferred.length) throw new Error(`${deferred.length} recipient(s) deferred, will retry: ${deferred[0]}`);
}

/**
 * Worker start: remote deliveries held by the relay settings (requeued every 5 minutes, see deliverRemote) run now,
 * so mail goes out as soon as the fixed worker starts instead of up to 5 minutes later. Nothing when still paused.
 */
export async function resumePausedDeliveries(): Promise<number> {
  if (transport.paused?.()) return 0;
  const r = await getDb().execute(sql`
    update jobs j set run_at = now()
    where j.queue = 'mail.deliver' and j.status = 'pending' and j.run_at > now()
      and exists (select 1 from deliveries d where d.id::text in (select jsonb_array_elements_text(j.payload->'deliveryIds')) and d.state = 'deferred' and d.last_error = ${OUTGOING_PAUSED})`);
  return r.rowCount ?? 0;
}

/**
 * Local delivery of an outgoing message (job mail.deliver_local; also run right away by the sender).
 * Recipients still queued are delivered with ingestRaw, which skips mailboxes that already have the
 * message, so a retry after a crash never gives anyone a second copy. Refused, full and unknown
 * recipients bounce back to the sender.
 */
export const LOCAL_DELIVERY_QUEUE = "mail.deliver_local";

export async function deliverLocal(payload: { messageId: string; deliveryIds: string[]; mailFrom: string }, ctx: { attempt?: number; final?: boolean } = {}): Promise<void> {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: eq(schema.messages.id, payload.messageId) });
  if (!msg?.rawBlobKey) return; // deleted since (its deliveries went with it)
  const ids = payload.deliveryIds.length ? payload.deliveryIds : [crypto.randomUUID()];
  // Claimed ("sending") first: the immediate attempt and the safety-net job a minute later must not both deliver
  // (a large group can take longer than that). A claim left by a run that died is taken over after 15 minutes.
  const pending = await db.update(schema.deliveries).set({ state: "sending", updatedAt: new Date() })
    .where(and(inArray(schema.deliveries.id, ids), sql`(${schema.deliveries.state} in ('queued', 'deferred') or (${schema.deliveries.state} = 'sending' and ${schema.deliveries.updatedAt} < now() - interval '15 minutes'))`))
    .returning();
  if (!pending.length) {
    // Another run is delivering right now: retry later, in case it doesn't finish (a crash leaves the claim behind).
    const busy = await db.select({ id: schema.deliveries.id }).from(schema.deliveries).where(and(inArray(schema.deliveries.id, ids), eq(schema.deliveries.state, "sending"))).limit(1);
    if (busy.length && ctx.attempt !== undefined) throw new Error("Being delivered by another run; checking again later");
    return;
  }
  let results: Awaited<ReturnType<typeof ingestRaw>>;
  try {
    const raw = await blobStore().get(msg.rawBlobKey);
    results = await ingestRaw(raw, { mailFrom: payload.mailFrom, rcptTo: pending.map((p) => p.recipient) }, { trustedLocal: true });
  } catch (err) {
    const response = `451 4.3.0 Local delivery failed: ${err instanceof Error ? err.message : String(err)}`;
    if (ctx.final) {
      await db.transaction(async (tx) => {
        await tx.update(schema.deliveries).set({ state: "failed", lastError: response, remoteResponse: response, updatedAt: new Date() }).where(inArray(schema.deliveries.id, pending.map((p) => p.id)));
        await queueBounce(tx, msg.mailboxId, msg, pending.map((p) => ({ address: p.recipient, response })));
      });
    } else {
      await db.update(schema.deliveries).set({ state: "deferred", lastError: response, attempts: ctx.attempt ?? 0, updatedAt: new Date() }).where(inArray(schema.deliveries.id, pending.map((p) => p.id)));
    }
    throw err;
  }
  const failures: Failure[] = [];
  const dsn = await db.transaction(async (tx) => {
    failures.length = 0;
    for (const p of pending) {
      const mine = results.filter((r) => r.address.toLowerCase() === p.recipient.toLowerCase());
      const ok = mine.some((r) => r.status !== "rejected" && r.status !== "over_quota" && r.status !== "unknown");
      const rejected = mine.find((r) => r.status === "rejected");
      // Refused by group posting rules, the recipient's mail policy or spam control; or (nobody got it) a full or vanished mailbox.
      const reason = rejected ? (rejected.reason ?? "550 5.7.1 Message refused by the recipient's organization")
        : !ok && mine.some((r) => r.status === "over_quota") ? "552 5.2.2 The recipient's mailbox is full"
          : !ok && mine.length && mine.every((r) => r.status === "unknown") ? "550 5.1.1 The recipient's mailbox no longer exists"
            : null;
      if (reason) {
        await tx.update(schema.deliveries).set({ state: "bounced", remoteResponse: reason, lastError: reason, updatedAt: new Date() }).where(eq(schema.deliveries.id, p.id));
        failures.push({ address: p.recipient, response: reason });
      } else {
        await tx.update(schema.deliveries).set({ state: "sent", remoteResponse: "local delivery", lastError: null, updatedAt: new Date() }).where(eq(schema.deliveries.id, p.id));
      }
    }
    // The job sends the bounce in a minute unless the attempt right below already did (same DSN, so never twice).
    return queueBounce(tx, msg.mailboxId, msg, failures, { runAt: new Date(Date.now() + 60_000) });
  }).catch(async (err: unknown) => {
    // Delivered, but the outcome couldn't be recorded: the claim is given back ("deferred"), so the job's retry (or,
    // on its last attempt, the maintenance sweep below) records it. ingestRaw recognises the copies already there.
    await db.update(schema.deliveries).set({ state: "deferred", lastError: `Recording the outcome failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 1000), updatedAt: new Date() })
      .where(and(inArray(schema.deliveries.id, pending.map((p) => p.id)), eq(schema.deliveries.state, "sending")))
      .catch((e: unknown) => console.error("[delivery] couldn't give back a local delivery claim", e));
    // On the job's last attempt nothing would come back for them: a fresh job takes them over a little later.
    if (ctx.final) {
      await enqueue(LOCAL_DELIVERY_QUEUE, { ...payload, deliveryIds: pending.map((p) => p.id) }, { runAt: new Date(Date.now() + 10 * 60_000), maxAttempts: 10, dedupeKey: `resume:${payload.messageId}` })
        .catch((e: unknown) => console.error("[delivery] couldn't queue the local delivery again", e));
    }
    throw err;
  });
  if (failures.length) await bounceJob(dsn).catch((e: unknown) => console.error("[delivery] bounce failed (the job will retry)", e));
}

/**
 * Generates a delivery status notification (RFC 3464-style) into the sender's mailbox. With `dsnId`
 * the DSN's Message-ID is fixed, so delivering it again is recognised as a duplicate.
 */
export async function bounce(mailboxId: string, msg: BouncedMessage, failures: Failure[], opts: { dsnId?: string } = {}) {
  if (!failures.length) return;
  const mailbox = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  if (!mailbox) return;
  const host = env().SMTP_HOSTNAME;
  const boundary = `dsn-${opts.dsnId ?? crypto.randomUUID()}`;
  // A remote server's reply goes into the report as text only: line breaks in it could start new MIME parts.
  const oneLine = (v: string) => v.replace(/[\r\n]+/g, " ").slice(0, 2000);
  const lines = failures.map((f) => `${oneLine(f.address)}: ${oneLine(f.response)}`).join("\r\n");
  const status = (r: string) => /\b([245]\.\d{1,3}\.\d{1,3})\b/.exec(r)?.[1]?.replace(/^4/, "5") ?? "5.0.0";
  const raw = Buffer.from([
    `From: "Mail Delivery System" <mailer-daemon@${host}>`,
    `To: ${mailbox.address}`,
    `Subject: Undelivered Mail Returned to Sender: ${msg.subject.replace(/[\r\n]/g, " ")}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${opts.dsnId ? `dsn-${opts.dsnId}` : crypto.randomUUID()}@${host}>`,
    ...(msg.messageIdHeader ? [`In-Reply-To: ${msg.messageIdHeader}`] : []),
    `Auto-Submitted: auto-replied`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset=utf-8`,
    ``,
    `Your message could not be delivered to one or more recipients.`,
    ``,
    lines,
    ``,
    `--${boundary}`,
    `Content-Type: message/delivery-status`,
    ``,
    `Reporting-MTA: dns; ${host}`,
    ...failures.flatMap((f) => [``, `Final-Recipient: rfc822; ${oneLine(f.address)}`, `Action: failed`, `Status: ${status(f.response)}`, `Diagnostic-Code: smtp; ${oneLine(f.response)}`]),
    ``,
    `--${boundary}--`,
    ``,
  ].join("\r\n"));
  const results = await ingestRaw(raw, { mailFrom: "", rcptTo: [mailbox.address] }, { trustedLocal: true });
  if (results.some((r) => r.status !== "duplicate")) await recordStat(mailbox.orgId, mailbox.id, "bounced", failures.length);
}

/**
 * Mail from outside accepted for some recipients while a directly addressed one's mailbox was full (services/
 * smtp-inbound): SMTP can't answer per recipient after DATA, so the sender gets a delivery report for that one
 * (job mail.inbound_dsn). Only for a verified envelope sender (SPF pass), so forged senders don't get backscatter.
 */
export const INBOUND_DSN_QUEUE = "mail.inbound_dsn";

export async function inboundDsnJob(p: Record<string, unknown>, ctx: { attempt: number; maxAttempts?: number }): Promise<void> {
  const to = String(p.to ?? "");
  const failed = Array.isArray(p.recipients) ? (p.recipients as string[]).map(String) : [];
  if (!to.includes("@") || !failed.length) return;
  const host = env().SMTP_HOSTNAME;
  const oneLine = (v: string) => v.replace(/[\r\n]+/g, " ").slice(0, 900);
  const boundary = `dsn-${String(p.dsnId ?? crypto.randomUUID())}`;
  const raw = Buffer.from([
    `From: "Mail Delivery System" <mailer-daemon@${host}>`,
    `To: <${oneLine(to)}>`,
    `Subject: Undelivered Mail Returned to Sender: ${oneLine(String(p.subject ?? ""))}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${boundary}@${host}>`,
    ...(typeof p.messageId === "string" && p.messageId ? [`In-Reply-To: ${oneLine(p.messageId)}`] : []),
    `Auto-Submitted: auto-replied`,
    `MIME-Version: 1.0`,
    `Content-Type: multipart/report; report-type=delivery-status; boundary="${boundary}"`,
    ``,
    `--${boundary}`,
    `Content-Type: text/plain; charset=utf-8`,
    ``,
    `Your message was delivered to its other recipients, but not to the following, whose mailbox is full:`,
    ``,
    ...failed.map(oneLine),
    ``,
    `--${boundary}`,
    `Content-Type: message/delivery-status`,
    ``,
    `Reporting-MTA: dns; ${host}`,
    ...failed.flatMap((f) => [``, `Final-Recipient: rfc822; ${oneLine(f)}`, `Action: failed`, `Status: 5.2.2`, `Diagnostic-Code: smtp; 552 5.2.2 Mailbox full`]),
    ``,
    `--${boundary}--`,
    ``,
  ].join("\r\n"));
  // Sent with an empty envelope sender (RFC 3464), so a failure of the report itself can't bounce back here.
  await deliverSystemRaw({ from: "", to, raw }, ctx.attempt, { maxAttempts: ctx.maxAttempts ?? 6 });
}

/**
 * Account email (password reset, address verification). These carry secrets,
 * so unlike other system mail there is no Sent copy and the job payload is
 * encrypted. They bypass mail policy on purpose: the person may only be
 * allowed to mail inside the organization, but their recovery address is outside it.
 */
export const ACCOUNT_EMAIL_QUEUE = "account.email";

/**
 * Account forwarding job: pass the original message on unchanged (plus Resent-*
 * and loop headers). Local recipients reuse the original authentication
 * verdict; remote ones are sent with the mailbox as envelope sender, signed
 * with its domain's DKIM key when there is one. The mail policy is checked
 * again here, because it may have changed since the address was added.
 */
export async function deliverRedirect(payload: { mailboxId: string; messageId: string; to: string[]; tries?: number }, attempt: number): Promise<void> {
  const { forwardingBlocked, redirectedRaw } = await import("./forwarding");
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: and(eq(schema.messages.id, payload.messageId), eq(schema.messages.mailboxId, payload.mailboxId)) });
  const mailbox = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, payload.mailboxId) });
  if (!msg?.rawBlobKey || !mailbox || mailbox.disabledAt || !mailbox.forwardEnabled) return;
  // Only addresses that are still listed and confirmed.
  const current = await db.select({ address: schema.forwardingAddresses.address }).from(schema.forwardingAddresses)
    .where(and(eq(schema.forwardingAddresses.mailboxId, mailbox.id), inArray(schema.forwardingAddresses.address, payload.to.length ? payload.to : [""])));
  const allowed: string[] = [];
  for (const r of current) if (!(await forwardingBlocked(mailbox.id, r.address))) allowed.push(r.address);
  if (!allowed.length) return;
  // The organization's content rules (DLP) apply to forwarded mail as to mail people send.
  const { forwardContentBlock } = await import("./policy");
  const blocked = await forwardContentBlock(mailbox.id, msg, allowed);
  if (blocked) {
    // The owner is told (a delivery report in their mailbox), so forwarding that keeps being stopped is noticed.
    console.warn(`[forwarding] ${mailbox.address}: not forwarded: ${blocked}`);
    if (!payload.tries) await queueBounce(undefined, mailbox.id, msg, allowed.map((address) => ({ address, response: `Not forwarded: ${blocked}` })));
    return;
  }
  const raw = redirectedRaw(await blobStore().get(msg.rawBlobKey), mailbox.address, allowed);
  const local: string[] = [], remote: string[] = [];
  for (const to of allowed) ((await resolveRecipient(to, { senderOrgId: mailbox.orgId })) ? local : remote).push(to);
  // A retry (job.tries) carries only the remote addresses still to do (local ones were handled by the first run); one
  // whose domain has become local since is delivered here now (ingestRaw recognises a copy it already has).
  if (local.length) {
    const verdict = storedVerdict(msg.authResults ?? {});
    // The original envelope sender (its Return-Path), so a forward target's automatic reply answers the person who
    // wrote, not this mailbox.
    const returnPath = /<([^<>\r\n]*)>/.exec((msg.headers ?? []).find(([k]) => k.toLowerCase() === "return-path")?.[1] ?? "")?.[1];
    const results = await ingestRaw(raw, { mailFrom: returnPath ?? mailbox.address, rcptTo: local }, { authenticator: async () => verdict });
    // A forward target that is full or refuses it: the mailbox owner is told (no bounce goes to the original sender).
    const failed = local.flatMap((to) => {
      const mine = results.filter((r) => r.address.toLowerCase() === to.toLowerCase());
      if (mine.some((r) => r.status !== "rejected" && r.status !== "over_quota" && r.status !== "unknown")) return [];
      const r = mine.find((x) => x.status === "rejected") ?? mine[0];
      const response = r?.status === "over_quota" ? "552 5.2.2 The mailbox is full" : r?.status === "unknown" ? "550 5.1.1 The mailbox no longer exists" : r?.reason ?? "550 5.7.1 Refused";
      return [{ address: to, response: `Forwarding failed: ${response}` }];
    });
    if (failed.length) await queueBounce(undefined, mailbox.id, msg, failed);
  }
  if (!remote.length) return;
  // ARC (mail/arc-seal.ts): records the original's authentication, so the receiver can still trust its From.
  const signer = await dkimFor(mailbox.address);
  const sealed = await sealForwarded(raw, signer, msg.authResults ?? {}, null, msg.fromAddress);
  let result: SmtpSendResult;
  const tries = Number(payload.tries ?? 0) + 1;
  try {
    result = await transport.send(sealed, { from: mailbox.address, to: remote }, signer);
  } catch (err) {
    const info = errInfo(err);
    if (info.permanent || attempt >= 10 || tries >= 10) {
      await queueBounce(undefined, mailbox.id, msg, remote.map((address) => ({ address, response: `Forwarding failed: ${info.response}` })));
      throw new PermanentJobError(info.response);
    }
    // Retried in a new job for the remote addresses only: running this one again would deliver the local copies again.
    const { enqueue, backoffMs } = await import("../platform/jobs");
    await enqueue("mail.redirect", { ...payload, to: remote, tries }, { runAt: new Date(Date.now() + backoffMs(tries)), maxAttempts: 10, dedupeKey: redirectRetryKey(payload.messageId, tries, remote) });
    return;
  }
  const failed = result.rejected.filter((r) => r.permanent);
  if (failed.length) await queueBounce(undefined, mailbox.id, msg, failed.map((r) => ({ address: r.address, response: `Forwarding failed: ${r.response}` })));
  // Temporary refusals: retry only those addresses in a new job, so accepted ones never get a second copy.
  const retry = result.rejected.filter((r) => !r.permanent);
  if (retry.length) {
    if (tries >= 10) { await queueBounce(undefined, mailbox.id, msg, retry.map((r) => ({ address: r.address, response: `Forwarding failed: ${r.response}` }))); return; }
    const { enqueue, backoffMs } = await import("../platform/jobs");
    const to = retry.map((r) => r.address);
    await enqueue("mail.redirect", { ...payload, to, tries }, { runAt: new Date(Date.now() + backoffMs(tries)), maxAttempts: 10, dedupeKey: redirectRetryKey(payload.messageId, tries, to) });
  }
}

/** A retry of one forwarding run is queued once, even when that run is itself run again (a crash after queueing it). */
function redirectRetryKey(messageId: string, tries: number, to: string[]): string {
  return `${messageId}:${tries}:${createHash("sha256").update([...to].sort().join(",")).digest("hex").slice(0, 16)}`;
}

/**
 * A stored verdict (messages.authResults: strings only, the ARC result as text, and an ARC override recorded as
 * dmarcOverride) as authentication results for delivering the message again. The original was accepted with any
 * override already applied, so an excused DMARC failure counts as a pass; the ARC chain itself isn't kept.
 */
export function storedVerdict(stored: Record<string, string>): AuthResults {
  const out: AuthResults = {};
  if (stored.spf) out.spf = stored.spf;
  if (stored.dkim) out.dkim = stored.dkim;
  if (stored.dmarc) out.dmarc = stored.dmarcOverride && stored.dmarc === "fail" ? "pass" : stored.dmarc;
  if (stored.dmarcPolicy) out.dmarcPolicy = stored.dmarcPolicy;
  return out;
}

/**
 * `orgId`: the organization the email is about (null or missing in older jobs: delivered locally only to verified domains).
 * `notice`: a confidential-mail notice (mail/confidential.ts) for that sent message; if it can't be delivered in the
 * end, the sender gets a bounce saying that recipient never got the link.
 */
export async function deliverAccountEmail(payload: { from: string; to: string; orgId?: string | null; rawEnc: string; notice?: { messageId: string } | null }, attempt: number, maxAttempts?: number): Promise<void> {
  const noticeId = payload.notice?.messageId;
  await deliverSystemRaw({ ...payload, raw: Buffer.from(decryptSecret(payload.rawEnc), "base64") }, attempt, {
    maxAttempts,
    onFinalFailure: noticeId ? async (reason) => {
      const msg = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, noticeId), columns: { mailboxId: true, subject: true, fromAddress: true, messageIdHeader: true } });
      if (msg) await queueBounce(undefined, msg.mailboxId, msg, [{ address: payload.to, response: `The confidential message's notice (with its link) couldn't be delivered: ${reason}` }]);
    } : undefined,
  });
}

/** Retry limit for system mail when the caller doesn't give the queue's own (about 15 minutes of retries). */
const SYSTEM_MAIL_DEFAULT_ATTEMPTS = 6;

/**
 * Delivers a ready message from the system to one address: a mailbox here, or out through the transport.
 * `maxAttempts`: the job's own limit (journal reports retry for many hours); `onFinalFailure` runs once when
 * delivery is given up for good (bounce the sender, alert an admin), before the job fails.
 */
export async function deliverSystemRaw(payload: { from: string; to: string; orgId?: string | null; raw: Buffer }, attempt: number,
  opts: { maxAttempts?: number; onFinalFailure?: (reason: string) => Promise<void> } = {}): Promise<void> {
  const raw = payload.raw;
  const last = attempt >= (opts.maxAttempts ?? SYSTEM_MAIL_DEFAULT_ATTEMPTS);
  const giveUp = async (reason: string): Promise<never> => {
    if (opts.onFinalFailure) await opts.onFinalFailure(reason).catch((e: unknown) => console.error("[system mail] reporting a failed delivery failed", e));
    throw new PermanentJobError(reason);
  };
  if (await resolveRecipient(payload.to, { senderOrgId: payload.orgId ?? null })) {
    let results: Awaited<ReturnType<typeof ingestRaw>>;
    try {
      results = await ingestRaw(raw, { mailFrom: payload.from, rcptTo: [payload.to] }, { trustedLocal: true });
    } catch (err) {
      if (last) await giveUp(err instanceof Error ? err.message : String(err));
      throw err;
    }
    const r = results[0];
    if (r?.status === "over_quota") { if (last) await giveUp("The mailbox is full"); throw new Error("The mailbox is full"); }
    if (r && (r.status === "rejected" || r.status === "unknown")) await giveUp(r.reason ?? "The address wasn't accepted");
    return;
  }
  let result: SmtpSendResult;
  try {
    result = await transport.send(raw, { from: payload.from, to: [payload.to] }, await dkimFor(payload.from));
  } catch (err) {
    const info = errInfo(err);
    if (info.permanent || last) await giveUp(info.response);
    throw err;
  }
  const rej = result.rejected.find((r) => r.address.toLowerCase() === payload.to.toLowerCase());
  if (rej?.permanent || (rej && last)) await giveUp(rej.response);
  if (rej) throw new Error(rej.response); // temporary: retry
}

/** Job: yesterday's TLS reports to the domains we delivered to (mail/tls-report.ts). Direct mode only. */
export async function tlsReportJob() {
  if (env().OUTBOUND_MODE === "direct") {
    await sendTlsReports(systemReportTransport(async (raw, envl) => {
      const r = await transport.send(raw, envl, await dkimFor(envl.from));
      if (r.rejected.length) throw new Error(r.rejected[0]!.response);
    }));
  }
  return { requeueAt: new Date(Date.now() + 24 * 3600_000) };
}
