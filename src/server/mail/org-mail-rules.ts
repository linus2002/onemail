/**
 * Organization mail rules (Admin console → Mail policies → Mail rules): conditions on the sender, the recipient or
 * the subject, and one action — refuse the message (at SMTP for incoming mail, at sending for outgoing mail), hold it
 * in quarantine (incoming only), add a tag or a header, deliver it to another mailbox instead, or send a copy to a
 * compliance address. Rules apply in their order to incoming and/or outgoing mail; one that refuses, holds or
 * redirects ends the list, the others add up. Every match is written to the audit log.
 *
 * Stored in organizations.policies.mailRules (platform/org-policies.ts) and cached per organization for CACHE_MS,
 * since every incoming message asks; saving clears this process's cache (the SMTP service catches up within it).
 *
 * "matches" is a wildcard pattern (* any text, ? one character), never a regular expression: an administrator's
 * pattern can't make matching slow.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { audit } from "../platform/audit";
import { enqueue } from "../platform/jobs";
import { blobStore } from "../platform/storage";
import { domainOf, isValidEmail, normalizeEmail } from "./address";
import { claimOnce } from "./once";

export const RULE_COPY_QUEUE = "mail.rule_copy";
const CACHE_MS = 30_000;
export const MAX_MAIL_RULES = 100;

const conditionSchema = z.object({
  field: z.enum(["sender", "recipient", "subject"]),
  /** is: the whole value; contains: part of it; domain: the address's domain or a subdomain; matches: a wildcard pattern. */
  op: z.enum(["is", "contains", "domain", "matches"]),
  value: z.string().trim().min(1).max(300),
}).refine((c) => !(c.field === "subject" && c.op === "domain"), { message: "A subject can't be compared with a domain", path: ["op"] });

const headerName = z.string().trim().regex(/^[A-Za-z0-9-]{1,60}$/, "Header names use letters, digits and hyphens, such as X-Compliance");
const noLineBreaks = (max: number) => z.string().trim().max(max).refine((v) => !/[\r\n]/.test(v), "Use a single line");

const actionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reject"), message: noLineBreaks(200).default("") }),
  z.object({ type: z.literal("quarantine") }),
  z.object({ type: z.literal("tag"), tag: z.string().trim().min(1).max(25) }),
  z.object({ type: z.literal("header"), name: headerName, value: noLineBreaks(200).pipe(z.string().min(1)) }),
  z.object({ type: z.literal("redirect"), address: z.string().trim().toLowerCase().refine(isValidEmail, "Enter an email address") }),
  z.object({ type: z.literal("bcc"), address: z.string().trim().toLowerCase().refine(isValidEmail, "Enter an email address") }),
]);

export const mailRuleSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(80),
  enabled: z.boolean().default(true),
  direction: z.enum(["inbound", "outbound", "both"]).default("inbound"),
  match: z.enum(["all", "any"]).default("all"),
  conditions: z.array(conditionSchema).min(1, "Add at least one condition").max(10),
  action: actionSchema,
}).refine((r) => r.action.type !== "quarantine" || r.direction === "inbound", { message: "Only incoming mail can be held in quarantine", path: ["action"] });
export type MailRule = z.output<typeof mailRuleSchema> & { id: string };
export const mailRulesSchema = z.array(mailRuleSchema).max(MAX_MAIL_RULES);

export const DEFAULT_REJECT_MESSAGE = "Message refused by the organization's mail policy";

/** Stored rules, each with an id; anything unreadable is left out. */
export function parseMailRules(raw: unknown): MailRule[] {
  const list = Array.isArray((raw as { rules?: unknown } | null)?.rules) ? (raw as { rules: unknown[] }).rules : [];
  const out: MailRule[] = [];
  for (const item of list) {
    const r = mailRuleSchema.safeParse(item);
    if (r.success) out.push({ ...r.data, id: r.data.id ?? randomUUID() });
  }
  return out;
}

// ================================================================ matching
/**
 * Wildcard pattern (* any run, ? one character), whole-text and case-insensitive. Matched with the classic
 * greedy two-pointer walk (at most pattern x text steps), never a regular expression: ".*a.*a.*b" style
 * expressions backtrack for minutes on long subjects.
 */
export function wildcard(pattern: string): { test: (text: string) => boolean } {
  const p = pattern.toLowerCase().replace(/\*+/g, "*");
  return {
    test(text: string) {
      const t = text.toLowerCase();
      let i = 0, j = 0, star = -1, mark = 0;
      while (i < t.length) {
        if (j < p.length && (p[j] === "?" || p[j] === t[i])) { i++; j++; }
        else if (j < p.length && p[j] === "*") { star = j++; mark = i; }
        else if (star >= 0) { j = star + 1; i = ++mark; }
        else return false;
      }
      while (j < p.length && p[j] === "*") j++;
      return j === p.length;
    },
  };
}

function test(op: z.output<typeof conditionSchema>["op"], value: string, candidate: string, isAddress: boolean): boolean {
  const c = candidate.toLowerCase().trim(), v = value.toLowerCase().trim();
  if (!c) return false;
  switch (op) {
    case "is": return isAddress ? normalizeEmail(c) === normalizeEmail(v) : c === v;
    case "contains": return c.includes(v);
    case "domain": { const d = domainOf(c), want = v.replace(/^@/, ""); return d === want || d.endsWith(`.${want}`); }
    case "matches": return wildcard(v).test(c);
  }
}

export type RuleMessage = { senders: string[]; recipients: string[]; subject: string };

export function ruleMatches(rule: MailRule, m: RuleMessage): boolean {
  const results = rule.conditions.map((c) => c.field === "subject" ? test(c.op, c.value, m.subject, false)
    : (c.field === "sender" ? m.senders : m.recipients).some((a) => test(c.op, c.value, a, true)));
  return rule.match === "all" ? results.every(Boolean) : results.some(Boolean);
}

export type RuleOutcome = {
  matched: MailRule[];
  reject: { rule: MailRule; message: string } | null;
  quarantine: MailRule | null;
  redirect: { rule: MailRule; address: string } | null;
  tags: string[];
  headers: [string, string][];
  bcc: string[];
};

/** Applies rules in order to one message in one direction. A refusal, a hold or a redirect ends the list. */
export function evaluateMailRules(rules: MailRule[], direction: "inbound" | "outbound", m: RuleMessage): RuleOutcome {
  const out: RuleOutcome = { matched: [], reject: null, quarantine: null, redirect: null, tags: [], headers: [], bcc: [] };
  for (const rule of rules) {
    if (!rule.enabled || (rule.direction !== "both" && rule.direction !== direction)) continue;
    if (rule.action.type === "quarantine" && direction !== "inbound") continue;
    if (!ruleMatches(rule, m)) continue;
    out.matched.push(rule);
    const a = rule.action;
    if (a.type === "reject") { out.reject = { rule, message: a.message || DEFAULT_REJECT_MESSAGE }; break; }
    if (a.type === "quarantine") { out.quarantine = rule; break; }
    if (a.type === "redirect") { out.redirect = { rule, address: a.address }; break; }
    if (a.type === "tag" && !out.tags.some((t) => t.toLowerCase() === a.tag.toLowerCase())) out.tags.push(a.tag);
    if (a.type === "header") out.headers.push([a.name, a.value]);
    if (a.type === "bcc" && !out.bcc.includes(a.address)) out.bcc.push(a.address);
  }
  return out;
}

// ================================================================ storage (cached per organization)
const cache = new Map<string, { at: number; value: Promise<MailRule[]> }>();
export function clearMailRulesCache(orgId?: string) { if (orgId) cache.delete(orgId); else cache.clear(); }

async function loadRules(orgId: string): Promise<MailRule[]> {
  const { rows } = await getDb().execute(sql`select policies->'mailRules' as r from organizations where id = ${orgId}`);
  return parseMailRules((rows[0] as { r: unknown } | undefined)?.r);
}

export function orgMailRules(orgId: string): Promise<MailRule[]> {
  const hit = cache.get(orgId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const value = loadRules(orgId).catch((e: unknown) => { cache.delete(orgId); throw e; });
  cache.set(orgId, { at: Date.now(), value });
  return value;
}

/** The outcome for one message, or null when no rule matched (or the organization has none). */
export async function mailRuleOutcome(orgId: string, direction: "inbound" | "outbound", m: RuleMessage): Promise<RuleOutcome | null> {
  const rules = await orgMailRules(orgId);
  if (!rules.length) return null;
  const o = evaluateMailRules(rules, direction, m);
  return o.matched.length ? o : null;
}

/** Each matching rule in the audit log (a problem writing it never stops the mail). */
export async function auditMatches(orgId: string, direction: "inbound" | "outbound", o: RuleOutcome, m: RuleMessage, tx?: DBOrTx) {
  for (const rule of o.matched) {
    await audit({ orgId, action: "mail.rule.match", targetType: "mail_rule", targetId: rule.id, meta: {
      rule: rule.name, direction, action: rule.action.type, sender: m.senders[0] ?? "", recipients: m.recipients.slice(0, 20), subject: m.subject.slice(0, 200),
    } }, tx).catch((e: unknown) => console.error("[mail rules] couldn't write the audit entry", e));
  }
}

// ================================================================ actions
/** A copy of the message for a compliance address, sent by a job (mail here or out through the transport). */
export async function queueRuleCopies(orgId: string, rawKey: string, to: string[], tx?: DBOrTx) {
  for (const address of to) await enqueue(RULE_COPY_QUEUE, { orgId, rawKey, to: address }, { tx, maxAttempts: 8 });
}

export async function ruleCopyJob(p: Record<string, unknown>, ctx: { attempt: number; maxAttempts?: number }): Promise<void> {
  const { deliverSystemRaw } = await import("./delivery");
  const raw = await blobStore().get(String(p.rawKey ?? ""));
  // An empty envelope sender: a copy that can't be delivered doesn't bounce back to the original sender.
  await deliverSystemRaw({ from: "", to: String(p.to ?? ""), orgId: typeof p.orgId === "string" ? p.orgId : null, raw }, ctx.attempt, { maxAttempts: ctx.maxAttempts ?? 8 });
}

/** Tags (made in the mailbox when missing) and headers a rule adds, on a delivered or sent message. */
export async function applyTagsAndHeaders(mailboxId: string, messageId: string, tags: string[], headers: [string, string][], tx?: DBOrTx) {
  const db = tx ?? getDb();
  for (const name of tags) {
    await db.insert(schema.tags).values({ mailboxId, name, color: "#64748b" }).onConflictDoNothing();
    const [tag] = await db.select({ id: schema.tags.id }).from(schema.tags).where(and(eq(schema.tags.mailboxId, mailboxId), sql`lower(${schema.tags.name}) = lower(${name})`)).limit(1);
    if (tag) await db.insert(schema.messageTags).values({ messageId, tagId: tag.id }).onConflictDoNothing();
  }
  if (headers.length) {
    await db.execute(sql`update messages set headers = coalesce(headers, '[]'::jsonb) || ${JSON.stringify(headers)}::jsonb where id = ${messageId}`);
  }
}

/** Puts header lines on top of a message (outgoing mail, before it is signed and sent). */
export function withHeaders(raw: Buffer, headers: [string, string][]): Buffer {
  if (!headers.length) return raw;
  return Buffer.concat([Buffer.from(headers.map(([k, v]) => `${k}: ${v.replace(/[\r\n]+/g, " ")}\r\n`).join(""), "utf8"), raw]);
}

/** Holds an incoming message in the organization's quarantine for this mailbox (once per message). */
export async function quarantineByRule(rule: MailRule, q: { orgId: string; mailboxId: string; onceId: string; rawBlobKey: string; mailFrom: string | null; fromAddress: string; fromName: string | null; subject: string; snippet: string; remoteIp: string | null; sizeBytes: number }): Promise<void> {
  await getDb().transaction(async (tx) => {
    if (!(await claimOnce(`quarantine:${q.mailboxId}:${q.onceId}`, tx))) return;
    await tx.insert(schema.quarantinedMessages).values({
      orgId: q.orgId, mailboxId: q.mailboxId, rawBlobKey: q.rawBlobKey, mailFrom: q.mailFrom, fromAddress: q.fromAddress, fromName: q.fromName,
      subject: q.subject, snippet: q.snippet, reason: `Mail rule: ${rule.name}`.slice(0, 1000), score: null, remoteIp: q.remoteIp, sizeBytes: q.sizeBytes,
    });
  });
}

/**
 * Outgoing mail: the organization's rules applied to a message about to leave. Returns the message to send (headers
 * added), the envelope (redirected), tags for the sender's copy and compliance copies; or the refusal.
 */
export async function applyOutboundRules(orgId: string, msg: { raw: Buffer; from: string; to: string[]; subject: string }): Promise<{ raw: Buffer; to: string[]; tags: string[]; bcc: string[]; refused: string | null }> {
  const m: RuleMessage = { senders: [msg.from], recipients: msg.to, subject: msg.subject };
  const o = await mailRuleOutcome(orgId, "outbound", m);
  if (!o) return { raw: msg.raw, to: msg.to, tags: [], bcc: [], refused: null };
  await auditMatches(orgId, "outbound", o, m);
  if (o.reject) return { raw: msg.raw, to: msg.to, tags: [], bcc: [], refused: o.reject.message };
  return { raw: withHeaders(msg.raw, o.headers), to: o.redirect ? [o.redirect.address] : msg.to, tags: o.tags, bcc: o.bcc, refused: null };
}

/** At sending time (web, mail apps): refuses a message an outgoing rule refuses, with the rule's message. */
export async function refusedByOutboundRule(orgId: string, m: RuleMessage): Promise<string | null> {
  const rules = await orgMailRules(orgId);
  if (!rules.length) return null;
  const o = evaluateMailRules(rules, "outbound", m);
  if (!o.reject) return null; // other matches are recorded when the message leaves (applyOutboundRules)
  await auditMatches(orgId, "outbound", o, m);
  return o.reject.message;
}
