/**
 * Organization mail policies and spam control settings.
 *
 * Mail policy (per mailbox, from its assigned policy or the org default):
 *   who the user may send to / receive from, recipients per message, hourly
 *   and daily sending limits, attachment size and blocked file types, and
 *   automatic forwarding to external addresses, and content rules (dlp.ts) that stop
 *   outgoing mail carrying card numbers, IBANs, SSNs or chosen keywords.
 *
 * Spam control (per organization): spam sensitivity, what to do with mail that
 * fails SPF / DKIM / DMARC or scores very high, and allow / block lists of
 * addresses, domains and IP addresses.
 */
import { isIP } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { groupPolicyId } from "./group-policy";
import { AppError } from "../platform/errors";
import { domainOf, isValidEmail, normalizeEmail } from "./address";
import { isSealerDomain } from "./arc";
import { checkContent, dlpRuleSchema } from "./dlp";
import { MANAGED_APPS, SETTING_AREAS, settingModeSchema, type SettingArea } from "./managed-areas";
import { allowUnverifiedSending } from "../env";

// ================================================================ mail policy rules
const domainName = z.string().trim().toLowerCase().transform((s) => s.replace(/^@/, ""))
  .pipe(z.string().regex(/^(?=.{1,253}$)([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/, "Enter a domain such as example.com"));
const scopeSchema = z.object({
  /** anyone; org = this organization's domains only; domains = this organization plus the listed domains. */
  scope: z.enum(["anyone", "org", "domains"]).default("anyone"),
  domains: z.array(domainName).max(200).default([]),
});
const extension = z.string().trim().toLowerCase().transform((s) => s.replace(/^\*?\./, ""))
  .pipe(z.string().regex(/^[a-z0-9]{1,12}$/, "File types are extensions such as exe or zip"));
const limit = (max: number) => z.number().int().min(1).max(max).nullable().default(null);

export const policyRulesSchema = z.object({
  sending: scopeSchema.prefault({}),
  receiving: scopeSchema.prefault({}),
  maxRecipients: z.number().int().min(1).max(500).default(500),
  hourlyLimit: limit(100_000),
  dailyLimit: limit(1_000_000),
  maxAttachmentMb: z.number().min(1).max(100).nullable().default(null),
  blockedExtensions: z.array(extension).max(100).default([]),
  externalForwarding: z.boolean().default(true),
  /** Whether people may connect outside mail accounts (Settings → External accounts). */
  externalAccounts: z.boolean().default(true),
  /** Whether people may add their outside addresses and send as them (Settings → Send mail as). */
  sendMailAs: z.boolean().default(true),
  /** Mail clients: IMAP (with SMTP sending) and POP. */
  imapAccess: z.boolean().default(true),
  popAccess: z.boolean().default(true),
  /** Message links anyone can open without signing in (organization-only links are always allowed). */
  publicLinks: z.boolean().default(true),
  /** Content rules (data-loss prevention): outgoing mail that matches is refused. */
  contentRules: z.array(dlpRuleSchema).max(50).default([]),
  /** Which personal settings people can change, see read-only, or not see at all (managed-settings.ts). */
  settingsAccess: z.object(Object.fromEntries(SETTING_AREAS.map((a) => [a, settingModeSchema])) as Record<SettingArea, typeof settingModeSchema>).prefault({}),
  /** Apps turned off for the people this policy covers (managed-settings.ts). */
  hiddenApps: z.array(z.enum(MANAGED_APPS)).max(MANAGED_APPS.length).default([]),
});
export type PolicyRules = z.output<typeof policyRulesSchema>;
export const DEFAULT_RULES: PolicyRules = policyRulesSchema.parse({});

export function parseRules(raw: unknown): PolicyRules {
  const r = policyRulesSchema.safeParse(raw ?? {});
  return r.success ? r.data : DEFAULT_RULES;
}

/** The policy in force for a mailbox: its assigned policy, else its group's (group-policy.ts), else the org default, else no restrictions. */
export async function policyForMailbox(mailboxId: string): Promise<{ orgId: string; rules: PolicyRules; policyId: string | null }> {
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  if (!mb) return { orgId: "", rules: DEFAULT_RULES, policyId: null };
  // Assigned to the person > from one of their groups > the organization's default.
  const assigned = mb.policyId ?? (await groupPolicyId(mb.id));
  const policy = assigned
    ? await db.query.mailPolicies.findFirst({ where: eq(schema.mailPolicies.id, assigned) })
    : await db.query.mailPolicies.findFirst({ where: and(eq(schema.mailPolicies.orgId, mb.orgId), eq(schema.mailPolicies.isDefault, true)) });
  return { orgId: mb.orgId, rules: parseRules(policy?.rules), policyId: policy?.id ?? null };
}

export async function orgDomainNames(orgId: string): Promise<Set<string>> {
  const rows = await getDb().select({ name: schema.domains.name }).from(schema.domains).where(eq(schema.domains.orgId, orgId));
  return new Set(rows.map((r) => r.name.toLowerCase()));
}

const domainMatches = (domain: string, entry: string) => domain === entry || domain.endsWith(`.${entry}`);

/** Whether an address is inside a send/receive scope. `internal` = the organization's own domains. */
export function addressInScope(s: PolicyRules["sending"], address: string, internal: Set<string>): boolean {
  if (s.scope === "anyone") return true;
  const d = domainOf(normalizeEmail(address));
  if (internal.has(d)) return true;
  return s.scope === "domains" && s.domains.some((x) => domainMatches(d, x));
}

/** First file whose extension is blocked, if any. */
export function blockedFile(rules: PolicyRules, filenames: string[]): string | null {
  if (!rules.blockedExtensions.length) return null;
  const blocked = new Set(rules.blockedExtensions);
  return filenames.find((f) => {
    const parts = f.toLowerCase().split(".");
    return parts.length > 1 && blocked.has(parts[parts.length - 1]!.trim());
  }) ?? null;
}

async function sentSince(mailboxId: string, ms: number): Promise<number> {
  const { rows } = await getDb().execute(sql`select count(*)::int as n from messages
    where mailbox_id = ${mailboxId} and direction = 'outbound' and coalesce(sent_at, received_at) > now() - make_interval(secs => ${ms / 1000})`);
  return Number((rows[0] as { n: number } | undefined)?.n ?? 0);
}

/**
 * Mail to outside addresses needs the sending mailbox's domain to be verified (Admin console →
 * Domains): until then anyone could sign up with a domain they don't own and send as it.
 * Mail inside the organization (its own domains) is always allowed, so a new setup can be tried
 * before DNS is in place. ALLOW_UNVERIFIED_SENDING (tests only) turns the check off.
 */
export async function assertSendingDomainVerified(mailboxId: string, orgId: string, recipients: string[]): Promise<void> {
  if (allowUnverifiedSending() || !recipients.length) return;
  const internal = await orgDomainNames(orgId);
  const outside = recipients.some((r) => !internal.has(domainOf(normalizeEmail(r))));
  if (!outside) return;
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId), columns: { address: true, orgId: true } });
  if (!mb) return;
  const name = domainOf(normalizeEmail(mb.address));
  const domain = await db.query.domains.findFirst({ where: and(eq(schema.domains.name, name), eq(schema.domains.orgId, mb.orgId)), columns: { verifiedAt: true } });
  if (!domain?.verifiedAt) {
    throw new AppError("forbidden", `Verify ${name} in Admin console → Domains before sending to outside addresses. Until then you can send to people in your organization.`);
  }
}

/**
 * Checks a message a user is about to send against their mail policy.
 * Throws a user-facing error naming the rule that blocks it.
 */
export async function checkOutbound(mailboxId: string, recipients: string[], attachments: { filename: string; sizeBytes: number }[], content?: string) {
  const { orgId, rules } = await policyForMailbox(mailboxId);
  if (recipients.length > rules.maxRecipients) {
    throw new AppError("forbidden", `Your organization's mail policy allows at most ${rules.maxRecipients} recipient${rules.maxRecipients === 1 ? "" : "s"} per message`);
  }
  if (rules.sending.scope !== "anyone") {
    const internal = await orgDomainNames(orgId);
    const outside = [...new Set(recipients.filter((r) => !addressInScope(rules.sending, r, internal)))];
    if (outside.length) {
      throw new AppError("forbidden", `Your organization's mail policy does not allow sending to ${outside.slice(0, 5).join(", ")}${outside.length > 5 ? ` and ${outside.length - 5} more` : ""}`);
    }
  }
  await assertSendingDomainVerified(mailboxId, orgId, recipients);
  const bad = blockedFile(rules, attachments.map((a) => a.filename));
  if (bad) throw new AppError("forbidden", `Your organization's mail policy does not allow sending this type of file: ${bad}`);
  if (rules.maxAttachmentMb) {
    const total = attachments.reduce((n, a) => n + a.sizeBytes, 0);
    if (total > rules.maxAttachmentMb * 1024 * 1024) throw new AppError("forbidden", `Attachments can be at most ${rules.maxAttachmentMb} MB in total under your organization's mail policy`);
  }
  if (rules.hourlyLimit && (await sentSince(mailboxId, 3600_000)) >= rules.hourlyLimit) {
    throw new AppError("rate_limited", `You have reached your sending limit of ${rules.hourlyLimit} messages per hour. Try again later.`);
  }
  if (rules.dailyLimit && (await sentSince(mailboxId, 86400_000)) >= rules.dailyLimit) {
    throw new AppError("rate_limited", `You have reached your sending limit of ${rules.dailyLimit} messages per day. Try again tomorrow.`);
  }
  if (content !== undefined && rules.contentRules.length) {
    const internal = await orgDomainNames(orgId);
    const external = recipients.some((r) => !internal.has(domainOf(normalizeEmail(r))));
    const hit = checkContent(rules.contentRules, content, external);
    if (hit) throw new AppError("forbidden", `This message can't be sent: ${hit.reason}, which your organization's content rule "${hit.rule}" doesn't allow`);
  }
  return rules;
}

/**
 * Automatic forwarding (filters, account forwarding): the organization's content rules (DLP) apply as when the person
 * sends the message on themselves. Returns why it can't be forwarded, or null.
 */
export async function forwardContentBlock(mailboxId: string, message: { id: string; subject: string; textBody: string | null }, recipients: string[]): Promise<string | null> {
  const { orgId, rules } = await policyForMailbox(mailboxId);
  if (!rules.contentRules.length || !recipients.length) return null;
  const atts = await getDb().select({ filename: schema.attachments.filename, textContent: schema.attachments.textContent, blobKey: schema.attachments.blobKey,
    contentType: schema.attachments.contentType, scanStatus: schema.attachments.scanStatus })
    .from(schema.attachments).where(eq(schema.attachments.messageId, message.id));
  // A document not read yet (incoming mail reads PDFs only briefly; the backfill finishes them later) is read now, in
  // full, so text past what was read on arrival can't slip past the rules.
  const { attachmentText } = await import("./attachment-text");
  const { blobStore } = await import("../platform/storage");
  const texts = await Promise.all(atts.map(async (a) => a.textContent ?? (a.scanStatus === "infected" ? "" : await blobStore().get(a.blobKey)
    .then((data) => attachmentText(data, a.contentType, a.filename)).catch(() => null) ?? "")));
  const content = [message.subject, message.textBody ?? "", ...atts.map((a, i) => `${a.filename}\n${texts[i] ?? ""}`)].join("\n");
  const internal = await orgDomainNames(orgId);
  const hit = checkContent(rules.contentRules, content, recipients.some((r) => !internal.has(domainOf(normalizeEmail(r)))));
  return hit ? `${hit.reason} (content rule "${hit.rule}")` : null;
}

// ================================================================ spam control
const authAction = z.enum(["score", "spam", "quarantine", "reject"]);
export const spamSettingsSchema = z.object({
  /** Score at or above which mail goes to the recipient's Spam folder. */
  threshold: z.number().min(1).max(30).default(5),
  /** Score at or above which `highScoreAction` applies instead. */
  highScore: z.number().min(2).max(100).default(15),
  highScoreAction: z.enum(["spam", "quarantine", "reject"]).default("spam"),
  spfFail: authAction.default("score"),
  dkimFail: authAction.default("score"),
  /** "policy" follows the sender domain's published DMARC policy (see spam.ts). */
  dmarcFail: z.enum(["policy", "score", "spam", "quarantine", "reject"]).default("policy"),
  /** Forwarders (ARC-Seal d= domains) trusted to vouch for mail they changed; see arc.ts. */
  trustedArcSealers: z.array(z.string().trim().toLowerCase().transform((d) => d.replace(/^@/, "").replace(/\.$/, ""))
    .refine(isSealerDomain, "Enter a domain such as google.com")).max(50, "Up to 50 trusted forwarders")
    .transform((list) => [...new Set(list)]).default([]),
  /** Once a day, tell people about mail quarantined for them (sender, subject, time). */
  quarantineDigest: z.boolean().default(false),
  /** Show senders' BIMI brand logos on mail that passed DMARC under an enforced policy (mail/bimi.ts). */
  senderLogos: z.boolean().default(true),
  /** Check links in received mail when they're clicked (mail/safe-links.ts). */
  safeLinks: z.boolean().default(true),
  /** From the warning page, people may still open a link found dangerous. */
  safeLinksAllowContinue: z.boolean().default(true),
  /** A small "External" tag on received mail from outside the organization (mail/sender-check.ts). */
  externalTag: z.boolean().default(true),
});
export type SpamSettings = z.output<typeof spamSettingsSchema>;
export const DEFAULT_SPAM: SpamSettings = spamSettingsSchema.parse({});

export type OrgListEntry = { id: string; list: "allow" | "block"; kind: "email" | "domain" | "ip"; value: string };
export type OrgSpam = { settings: SpamSettings; allow: OrgListEntry[]; block: OrgListEntry[] };

export function parseSpamSettings(raw: unknown): SpamSettings {
  const r = spamSettingsSchema.safeParse(raw ?? {});
  return r.success ? r.data : DEFAULT_SPAM;
}

export async function orgSpam(orgId: string): Promise<OrgSpam> {
  const db = getDb();
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) });
  const rows = await db.select().from(schema.orgSenderLists).where(eq(schema.orgSenderLists.orgId, orgId));
  const entries = rows.map((r) => ({ id: r.id, list: r.list, kind: r.kind, value: r.value.toLowerCase() }));
  return {
    settings: parseSpamSettings((org?.policies as { spam?: unknown } | undefined)?.spam),
    allow: entries.filter((e) => e.list === "allow"),
    block: entries.filter((e) => e.list === "block"),
  };
}

/** Classifies a list entry typed by an admin: IP address, @domain / domain, or email address. */
export function parseListValue(input: string): { kind: OrgListEntry["kind"]; value: string } {
  const v = input.trim().toLowerCase();
  if (isIP(v)) return { kind: "ip", value: v };
  if (v.includes("@") && !v.startsWith("@")) {
    if (!isValidEmail(v)) throw new AppError("invalid_input", "That is not a valid email address");
    return { kind: "email", value: v };
  }
  const d = domainName.safeParse(v);
  if (!d.success) throw new AppError("invalid_input", "Enter an email address, a domain such as example.com, or an IP address");
  return { kind: "domain", value: d.data };
}

const plainIp = (ip?: string) => (ip ?? "").toLowerCase().replace(/^::ffff:/, "");

/** The first entry matching the sender address (or connecting IP), if any. Domains also match their subdomains. */
export function listMatch(list: OrgListEntry[], sender: string, remoteIp?: string): OrgListEntry | undefined {
  const addr = normalizeEmail(sender);
  const d = domainOf(addr);
  const ip = plainIp(remoteIp);
  return list.find((e) => (e.kind === "email" && e.value === addr) || (e.kind === "domain" && domainMatches(d, e.value)) || (e.kind === "ip" && ip !== "" && e.value === ip));
}
