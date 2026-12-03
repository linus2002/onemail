/**
 * Email delivery engine. Remote delivery runs either through a smart-host relay
 * (recommended) or directly to recipient MX hosts, with DKIM signing per sender
 * domain. SMTP 5xx → permanent failure + bounce (DSN) into the sender's inbox;
 * 4xx / network errors → retried with backoff by the job engine.
 */
import { resolveMx } from "node:dns/promises";
import nodemailer, { type Transporter } from "nodemailer";
import { and, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db";
import { env } from "../env";
import { blobStore } from "../platform/storage";
import { decryptSecret } from "../security/crypto";
import { PermanentJobError } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { domainOf } from "./address";
import { ingestRaw, resolveRecipient } from "./ingest";
import { recordStat } from "../reports/stats";

export interface SmtpSendResult {
  accepted: string[];
  rejected: { address: string; response: string; permanent: boolean }[];
}

export interface Transport {
  send(raw: Buffer, envelope: { from: string; to: string[] }, dkim?: { domainName: string; keySelector: string; privateKey: string }): Promise<SmtpSendResult>;
}

function errInfo(err: unknown): { response: string; permanent: boolean } {
  const e = err as { responseCode?: number; response?: string; message?: string; code?: string };
  const code = e.responseCode ?? 0;
  return { response: e.response ?? e.message ?? String(err), permanent: code >= 500 && code < 600 };
}

export class NodemailerTransport implements Transport {
  async send(raw: Buffer, envelope: { from: string; to: string[] }, dkim?: { domainName: string; keySelector: string; privateKey: string }): Promise<SmtpSendResult> {
    const e = env();
    if (e.OUTBOUND_MODE === "relay") {
      if (!e.SMTP_RELAY_HOST) throw new Error("SMTP_RELAY_HOST is not configured; outbound mail cannot be delivered");
      const t = nodemailer.createTransport({
        host: e.SMTP_RELAY_HOST, port: e.SMTP_RELAY_PORT, secure: e.SMTP_RELAY_SECURE, requireTLS: !e.SMTP_RELAY_SECURE && e.NODE_ENV === "production",
        auth: e.SMTP_RELAY_USER ? { user: e.SMTP_RELAY_USER, pass: e.SMTP_RELAY_PASS ?? "" } : undefined, dkim,
      });
      return this.sendVia(t, raw, envelope);
    }
    // Direct-to-MX: group recipients by domain and try MX hosts in preference order.
    const byDomain = new Map<string, string[]>();
    for (const r of envelope.to) byDomain.set(domainOf(r), [...(byDomain.get(domainOf(r)) ?? []), r]);
    const result: SmtpSendResult = { accepted: [], rejected: [] };
    for (const [domain, rcpts] of byDomain) {
      let mx: { exchange: string; priority: number }[] = [];
      try {
        mx = (await resolveMx(domain)).sort((a, b) => a.priority - b.priority);
      } catch (err) {
        const code = (err as { code?: string }).code;
        const permanent = code === "ENOTFOUND" || code === "ENODATA";
        if (!permanent) throw err;
        mx = [{ exchange: domain, priority: 0 }]; // RFC 5321 §5.1 implicit MX
      }
      let lastErr: unknown;
      let done = false;
      for (const host of mx) {
        try {
          const t = nodemailer.createTransport({ host: host.exchange, port: 25, secure: false, opportunisticTLS: true, name: e.SMTP_HOSTNAME, dkim, connectionTimeout: 30_000 });
          const r = await this.sendVia(t, raw, { from: envelope.from, to: rcpts });
          result.accepted.push(...r.accepted);
          result.rejected.push(...r.rejected);
          done = true;
          break;
        } catch (err) {
          lastErr = err;
          if (errInfo(err).permanent) {
            result.rejected.push(...rcpts.map((address) => ({ address, ...errInfo(err) })));
            done = true;
            break;
          }
        }
      }
      if (!done) throw lastErr ?? new Error(`No MX host accepted mail for ${domain}`);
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
    } finally {
      t.close();
    }
  }
}

let transport: Transport = new NodemailerTransport();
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
export async function deliverGroupRelay(payload: { from: string; rawKey: string; to: string[]; tries?: number }): Promise<void> {
  if (!payload.to.length) return;
  const raw = await blobStore().get(payload.rawKey);
  const result = await transport.send(raw, { from: payload.from, to: payload.to }, await dkimFor(payload.from));
  const retry = result.rejected.filter((r) => !r.permanent).map((r) => r.address);
  for (const r of result.rejected.filter((x) => x.permanent)) console.warn("[group.relay]", payload.from, "->", r.address, r.response);
  const tries = Number(payload.tries ?? 0) + 1;
  if (retry.length && tries < 10) {
    const { enqueue, backoffMs } = await import("../platform/jobs");
    await enqueue("group.relay", { ...payload, to: retry, tries }, { runAt: new Date(Date.now() + backoffMs(tries)), maxAttempts: 10 });
  }
}

/** Job handler: deliver one outbound message to the listed remote recipients. */
export async function deliverRemote(payload: { messageId: string; deliveryIds: string[] }, attempt: number): Promise<void> {
  const db = getDb();
  const msg = await db.query.messages.findFirst({ where: eq(schema.messages.id, payload.messageId) });
  if (!msg?.rawBlobKey || !msg.fromAddress) throw new PermanentJobError("Message missing or not built");
  const pending = await db.select().from(schema.deliveries)
    .where(and(inArray(schema.deliveries.id, payload.deliveryIds), inArray(schema.deliveries.state, ["queued", "deferred"])));
  if (!pending.length) return;
  const raw = await blobStore().get(msg.rawBlobKey);
  await db.update(schema.deliveries).set({ state: "sending", attempts: attempt, updatedAt: new Date() }).where(inArray(schema.deliveries.id, pending.map((p) => p.id)));
  // Send mail as: through the person's own SMTP server, or from us with the mailbox as envelope sender (and its DKIM key).
  const { sendAsFor, smtpConfigOf, getUserSmtp, noteSendAsError } = await import("./send-as");
  const sendAs = await sendAsFor(msg.mailboxId, msg.fromAddress);
  const smtp = sendAs ? smtpConfigOf(sendAs) : null;
  const mailbox = sendAs && !smtp ? await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, msg.mailboxId) }) : null;
  const envFrom = mailbox?.address ?? msg.fromAddress;
  let result: SmtpSendResult;
  try {
    const to = pending.map((p) => p.recipient);
    result = smtp ? await getUserSmtp().send(smtp, raw, { from: msg.fromAddress, to }) : await transport.send(raw, { from: envFrom, to }, await dkimFor(envFrom));
    if (smtp) await noteSendAsError(msg.mailboxId, msg.fromAddress, null);
  } catch (err) {
    const info = errInfo(err);
    if (smtp) await noteSendAsError(msg.mailboxId, msg.fromAddress, `Sending through ${smtp.host} failed: ${info.response}`);
    await db.update(schema.deliveries).set({ state: info.permanent ? "failed" : "deferred", lastError: info.response, updatedAt: new Date() })
      .where(inArray(schema.deliveries.id, pending.map((p) => p.id)));
    if (info.permanent) {
      await bounce(msg.mailboxId, msg, pending.map((p) => ({ address: p.recipient, response: info.response })));
      throw new PermanentJobError(info.response);
    }
    await publish({ type: "mail.changed", mailboxId: msg.mailboxId, messageIds: [msg.id] });
    throw err; // retry with backoff
  }
  const accepted = new Set(result.accepted.map((a) => a.toLowerCase()));
  for (const p of pending) {
    const rej = result.rejected.find((r) => r.address.toLowerCase() === p.recipient.toLowerCase());
    const state = accepted.has(p.recipient.toLowerCase()) ? "sent" : rej?.permanent ? "bounced" : "deferred";
    await db.update(schema.deliveries).set({ state, remoteResponse: rej?.response ?? "250 accepted", lastError: rej?.response ?? null, updatedAt: new Date() }).where(eq(schema.deliveries.id, p.id));
  }
  const bounced = result.rejected.filter((r) => r.permanent);
  if (bounced.length) await bounce(msg.mailboxId, msg, bounced);
  await publish({ type: "mail.changed", mailboxId: msg.mailboxId, messageIds: [msg.id] });
  if (result.rejected.some((r) => !r.permanent)) throw new Error("Some recipients deferred; will retry");
}

/** Generates a delivery status notification (RFC 3464-style) into the sender's mailbox. */
export async function bounce(mailboxId: string, msg: { subject: string; fromAddress: string | null; messageIdHeader: string | null }, failures: { address: string; response: string }[]) {
  const mailbox = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  if (!mailbox) return;
  await recordStat(mailbox.orgId, mailbox.id, "bounced", failures.length);
  const host = env().SMTP_HOSTNAME;
  const boundary = `dsn-${crypto.randomUUID()}`;
  const lines = failures.map((f) => `${f.address}: ${f.response}`).join("\r\n");
  const raw = Buffer.from([
    `From: "Mail Delivery System" <mailer-daemon@${host}>`,
    `To: ${mailbox.address}`,
    `Subject: Undelivered Mail Returned to Sender: ${msg.subject.replace(/[\r\n]/g, " ")}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${host}>`,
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
    ...failures.flatMap((f) => [``, `Final-Recipient: rfc822; ${f.address}`, `Action: failed`, `Status: 5.0.0`, `Diagnostic-Code: smtp; ${f.response.replace(/[\r\n]/g, " ")}`]),
    ``,
    `--${boundary}--`,
    ``,
  ].join("\r\n"));
  await ingestRaw(raw, { mailFrom: "", rcptTo: [mailbox.address] }, { trustedLocal: true });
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
  const raw = redirectedRaw(await blobStore().get(msg.rawBlobKey), mailbox.address, allowed);
  const local: string[] = [], remote: string[] = [];
  for (const to of allowed) ((await resolveRecipient(to, { senderOrgId: mailbox.orgId })) ? local : remote).push(to);
  if (local.length) {
    const verdict = msg.authResults ?? {};
    await ingestRaw(raw, { mailFrom: mailbox.address, rcptTo: local }, { authenticator: async () => verdict });
  }
  if (!remote.length) return;
  let result: SmtpSendResult;
  try {
    result = await transport.send(raw, { from: mailbox.address, to: remote }, await dkimFor(mailbox.address));
  } catch (err) {
    const info = errInfo(err);
    if (info.permanent || attempt >= 10) {
      await bounce(mailbox.id, msg, remote.map((address) => ({ address, response: `Forwarding failed: ${info.response}` })));
      throw new PermanentJobError(info.response);
    }
    throw err;
  }
  const failed = result.rejected.filter((r) => r.permanent);
  if (failed.length) await bounce(mailbox.id, msg, failed.map((r) => ({ address: r.address, response: `Forwarding failed: ${r.response}` })));
  // Temporary refusals: retry only those addresses in a new job, so accepted ones never get a second copy.
  const retry = result.rejected.filter((r) => !r.permanent);
  if (retry.length) {
    const tries = Number((payload as { tries?: number }).tries ?? 0) + 1;
    if (tries >= 10) { await bounce(mailbox.id, msg, retry.map((r) => ({ address: r.address, response: `Forwarding failed: ${r.response}` }))); return; }
    const { enqueue, backoffMs } = await import("../platform/jobs");
    await enqueue("mail.redirect", { ...payload, to: retry.map((r) => r.address), tries }, { runAt: new Date(Date.now() + backoffMs(tries)), maxAttempts: 10 });
  }
}

/** `orgId`: the organization the email is about (null or missing in older jobs: delivered locally only to verified domains). */
export async function deliverAccountEmail(payload: { from: string; to: string; orgId?: string | null; rawEnc: string }, attempt: number): Promise<void> {
  const raw = Buffer.from(decryptSecret(payload.rawEnc), "base64");
  if (await resolveRecipient(payload.to, { senderOrgId: payload.orgId ?? null })) {
    await ingestRaw(raw, { mailFrom: payload.from, rcptTo: [payload.to] }, { trustedLocal: true });
    return;
  }
  let result: SmtpSendResult;
  try {
    result = await transport.send(raw, { from: payload.from, to: [payload.to] }, await dkimFor(payload.from));
  } catch (err) {
    const info = errInfo(err);
    if (info.permanent || attempt >= 6) throw new PermanentJobError(info.response);
    throw err;
  }
  const rej = result.rejected.find((r) => r.address.toLowerCase() === payload.to.toLowerCase());
  if (rej?.permanent) throw new PermanentJobError(rej.response);
  if (rej) throw new Error(rej.response); // temporary: retry
}
