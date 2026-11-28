/**
 * Send Mail As: send from an outside address you own (for example your
 * personal Gmail), after proving it with a code emailed to that address.
 *
 * Two ways to send:
 * - Through that provider's SMTP server (recommended): the message really
 *   comes from the provider, so it passes the sender domain's SPF/DKIM/DMARC.
 * - Through Relaymail: the envelope sender and a Sender: header name the
 *   mailbox (honest about who sent it). Domains with a strict DMARC policy
 *   (Yahoo, AOL…) may reject this, so the UI recommends SMTP.
 *
 * Addresses on any domain registered in Relaymail can't be added: colleagues'
 * addresses are admin-managed aliases, so no one can send as a co-worker.
 */
import { randomInt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import nodemailer from "nodemailer";
import { and, count, eq, gt, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { decryptSecret, encryptSecret, sha256Hex } from "../security/crypto";
import { HOST_RE, vetHost } from "../migration/source";
import { queueAccountEmail } from "../auth/recovery";
import { normalizeEmail, domainOf } from "./address";
import { policyForMailbox } from "./policy";
import type { MailboxContext } from "../auth/authz";

export const MAX_SEND_AS = 10;
const CODE_TTL_MS = 30 * 60_000;
const MAX_CODE_ATTEMPTS = 5;
const MAX_CODES_PER_DAY = 10;
const S = schema.sendAsAddresses;

export type SmtpConfig = { host: string; port: number; security: "ssl" | "starttls"; username: string; password: string };
export type SmtpResult = { accepted: string[]; rejected: { address: string; response: string; permanent: boolean }[] };
export interface UserSmtp {
  verify(cfg: SmtpConfig): Promise<void>;
  send(cfg: SmtpConfig, raw: Buffer, envelope: { from: string; to: string[] }): Promise<SmtpResult>;
}

/** Connects to the vetted IP (no internal networks) and checks TLS against the typed hostname. */
const nodemailerSmtp: UserSmtp = {
  async verify(cfg) {
    const t = await transportFor(cfg);
    try { await t.verify(); } finally { t.close(); }
  },
  async send(cfg, raw, envelope) {
    const t = await transportFor(cfg);
    try {
      const info = await t.sendMail({ envelope, raw });
      const errs = (info as unknown as { rejectedErrors?: { responseCode?: number; response?: string }[] }).rejectedErrors ?? [];
      return { accepted: (info.accepted as string[]).map(String), rejected: (info.rejected as string[]).map((address, i) => ({ address: String(address), response: errs[i]?.response ?? "rejected", permanent: (errs[i]?.responseCode ?? 550) >= 500 })) };
    } finally { t.close(); }
  },
};
async function transportFor(cfg: SmtpConfig) {
  const ip = await vetHost(cfg.host);
  return nodemailer.createTransport({
    host: ip, port: cfg.port, secure: cfg.security === "ssl", requireTLS: cfg.security === "starttls",
    tls: { servername: isIP(cfg.host) ? undefined : cfg.host }, auth: { user: cfg.username, pass: cfg.password },
    connectionTimeout: 20_000, greetingTimeout: 15_000, socketTimeout: 60_000,
  });
}
let userSmtp: UserSmtp = nodemailerSmtp;
export const getUserSmtp = () => userSmtp;
/** Tests: replace the network SMTP client. */
export function setUserSmtp(s: UserSmtp | null) { userSmtp = s ?? nodemailerSmtp; }

const smtpInput = z.object({
  host: z.string().trim().toLowerCase().max(253).regex(HOST_RE, "Enter a server name such as smtp.gmail.com"),
  port: z.number().int().min(1).max(65535).default(587),
  security: z.enum(["ssl", "starttls"]).default("starttls"),
  username: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(1000),
});
const addInput = z.object({
  address: z.string().trim().toLowerCase().email("Enter a valid email address").max(320),
  displayName: z.string().trim().min(1).max(100),
  replyTo: z.string().trim().toLowerCase().email().max(320).nullable().optional(),
  smtp: smtpInput.nullable().optional(),
});
const patchInput = z.object({
  displayName: z.string().trim().min(1).max(100),
  replyTo: z.string().trim().toLowerCase().email().max(320).nullable(),
  smtp: smtpInput.nullable(),
}).partial();

async function assertAllowed(mailboxId: string) {
  const { rules } = await policyForMailbox(mailboxId);
  if (!rules.sendMailAs) throw new AppError("forbidden", "Your organization doesn't allow sending as outside addresses");
}

const codeHash = (id: string, code: string) => sha256Hex(`${id}:${code}`);
const publicRow = (r: typeof S.$inferSelect) => ({
  id: r.id, address: r.address, displayName: r.displayName, replyTo: r.replyTo, verified: Boolean(r.verifiedAt),
  via: r.smtpHost ? "smtp" as const : "relaymail" as const, smtp: r.smtpHost ? { host: r.smtpHost, port: r.smtpPort, security: r.smtpSecurity, username: r.smtpUsername } : null,
  lastError: r.lastError, codePending: Boolean(!r.verifiedAt && r.codeExpiresAt && r.codeExpiresAt > new Date()),
});

export async function listSendAs(mailboxId: string) {
  const rows = await getDb().select().from(S).where(eq(S.mailboxId, mailboxId)).orderBy(S.createdAt);
  const { rules } = await policyForMailbox(mailboxId);
  return { allowed: rules.sendMailAs, max: MAX_SEND_AS, addresses: rows.map(publicRow) };
}

/** Verified, policy-allowed send-as addresses (used for the composer's From list and send checks). */
export async function verifiedSendAs(mailboxId: string) {
  const { rules } = await policyForMailbox(mailboxId);
  if (!rules.sendMailAs) return [];
  return getDb().select().from(S).where(and(eq(S.mailboxId, mailboxId), isNotNull(S.verifiedAt)));
}

export async function sendAsFor(mailboxId: string, address: string) {
  const row = await getDb().query.sendAsAddresses.findFirst({ where: and(eq(S.mailboxId, mailboxId), eq(S.address, address.toLowerCase()), isNotNull(S.verifiedAt)) });
  return row ?? null;
}

export function smtpConfigOf(row: typeof S.$inferSelect): SmtpConfig | null {
  if (!row.smtpHost || !row.smtpPort || !row.smtpUsername || !row.smtpPasswordEnc) return null;
  return { host: row.smtpHost, port: row.smtpPort, security: row.smtpSecurity === "ssl" ? "ssl" : "starttls", username: row.smtpUsername, password: decryptSecret(row.smtpPasswordEnc) };
}

async function checkSmtp(cfg: z.infer<typeof smtpInput>) {
  try { await getUserSmtp().verify(cfg); } catch (e) {
    if (e instanceof AppError) throw e;
    const err = e as { responseCode?: number; message?: string };
    throw new AppError("invalid_input", err.responseCode === 535 || /auth/i.test(err.message ?? "")
      ? "The SMTP server rejected the username or password. Gmail, Outlook and Yahoo need an app password."
      : `Couldn't connect to the SMTP server: ${err.message ?? "connection failed"}`);
  }
}

async function sendCode(ctx: MailboxContext, userId: string, row: { id: string; address: string }) {
  const db = getDb();
  const [{ n }] = await db.select({ n: count() }).from(schema.auditLogs).where(and(eq(schema.auditLogs.actorUserId, userId), eq(schema.auditLogs.action, "mail.send_as_code"), gt(schema.auditLogs.createdAt, new Date(Date.now() - 86400_000)))) as [{ n: number }];
  if (n >= MAX_CODES_PER_DAY) throw new AppError("rate_limited", "Too many verification codes today. Try again tomorrow.");
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await db.update(S).set({ codeHash: codeHash(row.id, code), codeExpiresAt: new Date(Date.now() + CODE_TTL_MS), codeAttempts: 0 }).where(eq(S.id, row.id));
  await queueAccountEmail(ctx.orgId, row.address, `Your verification code: ${code}`, [
    `${ctx.displayName} (${ctx.address}) wants to send email as ${row.address} from Relaymail.`, "",
    `Verification code: ${code}`, "",
    "Enter it in Relaymail Settings → Send mail as. It expires in 30 minutes.", "",
    "If you didn't ask for this, ignore this email. Nobody can send as this address without the code.",
  ]);
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.send_as_code", targetType: "mailbox", targetId: ctx.mailboxId, meta: { address: row.address } });
}

export async function addSendAs(ctx: MailboxContext, userId: string, raw: unknown) {
  await assertAllowed(ctx.mailboxId);
  const v = addInput.parse(raw);
  const address = normalizeEmail(v.address);
  const db = getDb();
  if (address === ctx.address) throw new AppError("invalid_input", "That's this mailbox's own address");
  if (await db.query.domains.findFirst({ where: eq(schema.domains.name, domainOf(address)) })) {
    throw new AppError("forbidden", `Addresses on ${domainOf(address)} are managed by its administrator. Ask them to add it as an email alias.`);
  }
  const existing = await db.select({ address: S.address }).from(S).where(eq(S.mailboxId, ctx.mailboxId));
  if (existing.some((e) => e.address === address)) throw new AppError("conflict", "This address is already in the list");
  if (existing.length >= MAX_SEND_AS) throw new AppError("invalid_input", `You can add up to ${MAX_SEND_AS} addresses`);
  if (v.smtp) await checkSmtp(v.smtp);
  const [row] = await db.insert(S).values({
    mailboxId: ctx.mailboxId, address, displayName: v.displayName, replyTo: v.replyTo ?? null,
    ...(v.smtp ? { smtpHost: v.smtp.host, smtpPort: v.smtp.port, smtpSecurity: v.smtp.security, smtpUsername: v.smtp.username, smtpPasswordEnc: encryptSecret(v.smtp.password) } : {}),
  }).returning();
  await sendCode(ctx, userId, row!);
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.send_as_add", targetType: "mailbox", targetId: ctx.mailboxId, meta: { address, via: v.smtp ? `smtp ${v.smtp.host}` : "relaymail" } });
  return publicRow((await db.query.sendAsAddresses.findFirst({ where: eq(S.id, row!.id) }))!);
}

async function mine(mailboxId: string, id: string) {
  const r = await getDb().query.sendAsAddresses.findFirst({ where: and(eq(S.id, id), eq(S.mailboxId, mailboxId)) });
  if (!r) throw notFound("Address");
  return r;
}

export async function resendCode(ctx: MailboxContext, userId: string, id: string) {
  const r = await mine(ctx.mailboxId, id);
  if (r.verifiedAt) throw new AppError("conflict", "This address is already verified");
  await sendCode(ctx, userId, r);
}

export async function verifySendAs(ctx: MailboxContext, userId: string, id: string, code: string) {
  const r = await mine(ctx.mailboxId, id);
  if (r.verifiedAt) return publicRow(r);
  const db = getDb();
  if (!r.codeHash || !r.codeExpiresAt || r.codeExpiresAt < new Date()) throw new AppError("invalid_input", "This code has expired. Send a new one.");
  if (r.codeAttempts >= MAX_CODE_ATTEMPTS) throw new AppError("rate_limited", "Too many wrong codes. Send a new one.");
  // Count the attempt first, atomically, so parallel guesses can't exceed the limit.
  const [counted] = await db.update(S).set({ codeAttempts: r.codeAttempts + 1 }).where(and(eq(S.id, r.id), eq(S.codeAttempts, r.codeAttempts))).returning();
  if (!counted) throw new AppError("conflict", "Try again");
  const given = Buffer.from(codeHash(r.id, z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code").parse(code)));
  if (!timingSafeEqual(given, Buffer.from(r.codeHash))) {
    const left = MAX_CODE_ATTEMPTS - counted.codeAttempts;
    throw new AppError("invalid_input", left > 0 ? `That code isn't right. ${left} ${left === 1 ? "try" : "tries"} left.` : "Too many wrong codes. Send a new one.");
  }
  const [done] = await db.update(S).set({ verifiedAt: new Date(), codeHash: null, codeExpiresAt: null, codeAttempts: 0 }).where(eq(S.id, r.id)).returning();
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.send_as_verify", targetType: "mailbox", targetId: ctx.mailboxId, meta: { address: r.address } });
  return publicRow(done!);
}

export async function updateSendAs(ctx: MailboxContext, userId: string, id: string, raw: unknown) {
  const r = await mine(ctx.mailboxId, id);
  const v = patchInput.parse(raw);
  const set: Partial<typeof S.$inferInsert> = {};
  if (v.displayName) set.displayName = v.displayName;
  if (v.replyTo !== undefined) set.replyTo = v.replyTo;
  if (v.smtp === null) Object.assign(set, { smtpHost: null, smtpPort: null, smtpSecurity: null, smtpUsername: null, smtpPasswordEnc: null, lastError: null });
  else if (v.smtp) {
    await checkSmtp(v.smtp);
    Object.assign(set, { smtpHost: v.smtp.host, smtpPort: v.smtp.port, smtpSecurity: v.smtp.security, smtpUsername: v.smtp.username, smtpPasswordEnc: encryptSecret(v.smtp.password), lastError: null });
  }
  if (!Object.keys(set).length) return publicRow(r);
  const [row] = await getDb().update(S).set(set).where(eq(S.id, r.id)).returning();
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.send_as_update", targetType: "mailbox", targetId: ctx.mailboxId, meta: { address: r.address, via: v.smtp ? `smtp ${v.smtp.host}` : v.smtp === null ? "relaymail" : undefined } });
  return publicRow(row!);
}

export async function removeSendAs(ctx: MailboxContext, userId: string, id: string) {
  const r = await mine(ctx.mailboxId, id);
  await getDb().delete(S).where(eq(S.id, r.id));
  await audit({ orgId: ctx.orgId, actorUserId: userId, action: "mail.send_as_remove", targetType: "mailbox", targetId: ctx.mailboxId, meta: { address: r.address } });
}

/** Record a sending problem on the address so Settings can show it (e.g. a changed SMTP password). */
export async function noteSendAsError(mailboxId: string, address: string, error: string | null) {
  await getDb().update(S).set({ lastError: error?.slice(0, 500) ?? null }).where(and(eq(S.mailboxId, mailboxId), eq(S.address, address.toLowerCase())));
}
