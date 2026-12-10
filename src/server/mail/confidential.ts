/**
 * Confidential mail. The message itself never leaves Relaymail: every recipient (colleague or outsider)
 * gets a short notice with a personal link, and reads the message on this server. It expires after the
 * time the sender chose, the sender can take access away at any time, and with a passcode the recipient
 * first gets a one-time code by email (proving they control that inbox). The viewer has no forward,
 * download or print, and discourages copying (it can't stop a screenshot, and says so).
 */
import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type Tx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { enqueue } from "../platform/jobs";
import { encryptSecret, keyedHash, randomToken } from "../security/crypto";
import { env } from "../env";
import { composeMime } from "./system-send";
import { ACCOUNT_EMAIL_QUEUE } from "./delivery";

export const confidentialInput = z.object({
  /** Days until it can't be opened any more. */
  expiresDays: z.number().int().min(1).max(365),
  /** Recipients confirm a one-time code sent to their email before reading. */
  passcode: z.boolean().default(false),
});
export type ConfidentialSetting = { expiresDays: number; passcode: boolean; expiresAt?: string; revokedAt?: string };

const S = schema.secureLinks;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const CODE_TTL_MS = 10 * 60_000, MAX_CODE_TRIES = 5, ACCESS_TTL_MS = 60 * 60_000;
/**
 * Over the link's whole life: wrong guesses before it locks (a new code doesn't give five fresh guesses
 * forever), and codes sent per day (so the recipient can't be flooded with code emails).
 */
export const MAX_LINK_TRIES = 20, MAX_CODES_PER_DAY = 10;

/**
 * code_hash carries the code's bookkeeping with it, so no extra columns are needed:
 * "<sha256 of the code, or - once used>|<code_tries when it was sent>|<UTC day>|<codes sent that day>".
 * code_tries counts guesses across codes (reset only by a correct code); a code allows MAX_CODE_TRIES of them.
 */
type CodeState = { hash: string | null; base: number; day: string; sent: number };
function codeState(v: string | null): CodeState {
  const [h, b, d, n] = (v ?? "").split("|");
  return { hash: h && h !== "-" ? h : null, base: Number(b) || 0, day: d ?? "", sent: Number(n) || 0 };
}
const codeValue = (c: CodeState) => `${c.hash ?? "-"}|${c.base}|${c.day}|${c.sent}`;
/** Notice delivery attempts: with the job engine's backoff (capped at 6 hours) about a day and a half. */
export const NOTICE_ATTEMPTS = 16;

/** At sending: one link per recipient, and a notice email to each (instead of the message). */
export async function sendNotices(tx: Tx, msg: { id: string; subject: string; fromAddress: string | null; fromName: string | null; confidential: ConfidentialSetting | null }, recipients: string[], orgId: string | null) {
  const c = msg.confidential!;
  const expiresAt = new Date(Date.now() + c.expiresDays * 86400_000);
  await tx.update(schema.messages).set({ confidential: { ...c, expiresAt: expiresAt.toISOString() } }).where(eq(schema.messages.id, msg.id));
  const from = msg.fromAddress ?? "";
  const who = msg.fromName ? `${msg.fromName} <${from}>` : from;
  const base = env().APP_ORIGIN.replace(/\/$/, "");
  for (const to of [...new Set(recipients.map((r) => r.toLowerCase()))]) {
    const token = randomToken(32);
    await tx.insert(S).values({ messageId: msg.id, recipient: to, tokenHash: hash(token) });
    const lines = [
      `${who} sent you a confidential message: "${msg.subject || "(no subject)"}".`, "",
      `Read it here: ${base}/secure/${token}`, "",
      c.passcode ? "You'll be asked for a one-time code, which we'll send to this address." : "Don't forward this email: the link opens the message.",
      `The message can be read until ${expiresAt.toUTCString()}. It can't be forwarded, downloaded or printed.`,
    ];
    const raw = await composeMime({ from: { name: msg.fromName ?? from, address: from }, to, subject: `Confidential: ${msg.subject || "(no subject)"}`, text: lines.join("\n"), headers: { "X-Relaymail-Confidential": "notice" } });
    // Retried for many hours (a short outage mustn't lose it); if it never gets through, the sender gets a bounce.
    await enqueue(ACCOUNT_EMAIL_QUEUE, { from, to, orgId, rawEnc: encryptSecret(raw.toString("base64")), notice: { messageId: msg.id } }, { tx, maxAttempts: NOTICE_ATTEMPTS });
  }
}

type Link = typeof S.$inferSelect;
async function linkFor(token: string): Promise<{ link: Link; msg: typeof schema.messages.$inferSelect }> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) throw notFound("Message");
  const link = await getDb().query.secureLinks.findFirst({ where: eq(S.tokenHash, hash(token)) });
  if (!link) throw notFound("Message");
  const msg = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, link.messageId) });
  if (!msg) throw notFound("Message");
  return { link, msg };
}

function stateOf(msg: { confidential: ConfidentialSetting | null }): "ok" | "expired" | "revoked" {
  const c = msg.confidential;
  if (!c) return "revoked";
  if (c.revokedAt) return "revoked";
  if (c.expiresAt && Date.parse(c.expiresAt) <= Date.now()) return "expired";
  return "ok";
}

/** A short-lived proof that the recipient confirmed their code (kept by the viewer page, sent with each request). */
const accessProof = (linkId: string, until: number) => `${until}.${keyedHash("secure-access", `${linkId}:${until}`).slice(0, 40)}`;
function validProof(linkId: string, proof: string | null): boolean {
  const [u, sig] = (proof ?? "").split(".");
  const until = Number(u);
  if (!until || until < Date.now() || !sig) return false;
  const want = Buffer.from(accessProof(linkId, until).split(".")[1]!);
  return sig.length === want.length && timingSafeEqual(Buffer.from(sig), want);
}

/** What the viewer page shows. Without a confirmed code (when one is needed) only who sent it and that a code is needed. */
export async function viewSecure(token: string, proof: string | null) {
  const { link, msg } = await linkFor(token);
  const state = stateOf(msg);
  const head = { from: msg.fromName ? `${msg.fromName} <${msg.fromAddress}>` : msg.fromAddress, subject: msg.subject, sentAt: msg.sentAt, expiresAt: msg.confidential?.expiresAt ?? null, recipient: link.recipient };
  if (state !== "ok") return { state, ...head, subject: "" };
  if (msg.confidential?.passcode && !validProof(link.id, proof)) return { state: "passcode" as const, ...head, subject: "" };
  if (!link.viewedAt) await getDb().update(S).set({ viewedAt: new Date() }).where(eq(S.id, link.id));
  const atts = await getDb().select({ filename: schema.attachments.filename, sizeBytes: schema.attachments.sizeBytes }).from(schema.attachments).where(eq(schema.attachments.messageId, msg.id));
  return { state: "ok" as const, ...head, html: msg.htmlBody, text: msg.htmlBody ? null : msg.textBody, attachments: atts };
}

/** Emails a one-time code to the recipient's address (at most one a minute, MAX_CODES_PER_DAY a day). */
export async function sendCode(token: string) {
  const { link, msg } = await linkFor(token);
  if (stateOf(msg) !== "ok" || !msg.confidential?.passcode) throw new AppError("invalid_input", "No code is needed for this message");
  if (link.codeExpiresAt && link.codeExpiresAt.getTime() - CODE_TTL_MS > Date.now() - 60_000) throw new AppError("rate_limited", "A code was just sent. Check your email, or wait a minute.");
  if (link.codeTries >= MAX_LINK_TRIES) throw new AppError("rate_limited", "Too many wrong codes were tried for this link, so it's locked. Ask the sender to send the message again.");
  const prev = codeState(link.codeHash);
  const today = new Date().toISOString().slice(0, 10);
  const sentToday = prev.day === today ? prev.sent : 0;
  if (sentToday >= MAX_CODES_PER_DAY) throw new AppError("rate_limited", "Too many codes were sent for this message today. Try again tomorrow.");
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  // Tries aren't reset: this code allows MAX_CODE_TRIES more guesses from where the count stands now.
  // Conditional on the row being as read, so two requests at once send one code.
  const [issued] = await getDb().update(S)
    .set({ codeHash: codeValue({ hash: hash(`${link.id}:${code}`), base: link.codeTries, day: today, sent: sentToday + 1 }), codeExpiresAt: new Date(Date.now() + CODE_TTL_MS) })
    .where(and(eq(S.id, link.id), link.codeHash === null ? isNull(S.codeHash) : eq(S.codeHash, link.codeHash), eq(S.codeTries, link.codeTries))).returning({ id: S.id });
  if (!issued) throw new AppError("rate_limited", "A code was just sent. Check your email, or wait a minute.");
  const from = (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, msg.mailboxId), columns: { address: true, orgId: true } }))!;
  const raw = await composeMime({ from: { name: "Relaymail", address: from.address }, to: link.recipient, subject: `Your code: ${code}`,
    text: `Your one-time code to read "${msg.subject || "(no subject)"}" is ${code}. It works for 10 minutes.\n\nIf you didn't ask for it, ignore this email.`, headers: { "Auto-Submitted": "auto-generated" } });
  await enqueue(ACCOUNT_EMAIL_QUEUE, { from: from.address, to: link.recipient, orgId: from.orgId, rawEnc: encryptSecret(raw.toString("base64")) }, { maxAttempts: 6 });
  return { sentTo: link.recipient.replace(/^(.).*(@.*)$/, "$1…$2") };
}

/** Checks a code; the answer is the proof the viewer sends with its next requests (an hour). */
export async function verifyCode(token: string, code: string) {
  const { link } = await linkFor(token);
  if (!link.codeHash || !link.codeExpiresAt || link.codeExpiresAt.getTime() < Date.now()) throw new AppError("invalid_input", "The code expired. Ask for a new one.");
  const st = codeState(link.codeHash);
  if (!st.hash) throw new AppError("invalid_input", "The code expired. Ask for a new one.");
  // Every guess takes one try atomically before it is compared, so parallel guesses can't get past the limit:
  // five for this code, and never past the link's overall limit.
  const limit = Math.min(st.base + MAX_CODE_TRIES, MAX_LINK_TRIES);
  const [claimed] = await getDb().update(S).set({ codeTries: sql`${S.codeTries} + 1` })
    .where(and(eq(S.id, link.id), lt(S.codeTries, limit), eq(S.codeHash, link.codeHash))).returning({ codeHash: S.codeHash });
  if (!claimed) throw new AppError("rate_limited", "Too many wrong codes. Ask for a new one.");
  const ok = hash(`${link.id}:${code.trim()}`) === st.hash;
  if (!ok) throw new AppError("invalid_input", "That code isn't right");
  // Single use: only the request that clears this code gets the proof. The day's code count stays.
  const [used] = await getDb().update(S).set({ codeHash: codeValue({ ...st, hash: null, base: 0 }), codeExpiresAt: null, codeTries: 0 })
    .where(and(eq(S.id, link.id), eq(S.codeHash, claimed.codeHash!))).returning({ id: S.id });
  if (!used) throw new AppError("invalid_input", "The code expired. Ask for a new one.");
  return { access: accessProof(link.id, Date.now() + ACCESS_TTL_MS) };
}

/** The sender takes access away (every recipient's link stops working). */
export async function revoke(mailboxId: string, messageId: string) {
  const msg = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.id, messageId), eq(schema.messages.mailboxId, mailboxId)) });
  if (!msg?.confidential) throw notFound("Confidential message");
  await getDb().update(schema.messages).set({ confidential: { ...msg.confidential, revokedAt: new Date().toISOString() } }).where(eq(schema.messages.id, messageId));
  return { ok: true };
}

/** For the sender's Sent copy: who has opened it. */
export async function linkStatus(messageId: string) {
  return getDb().select({ recipient: S.recipient, viewedAt: S.viewedAt }).from(S).where(eq(S.messageId, messageId));
}
