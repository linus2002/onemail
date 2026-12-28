/**
 * Organization security policies, stored in organizations.policies.security:
 *   password rules (length, character types, expiry, reuse), two-factor
 *   enforcement, session limits (idle timeout, maximum length) and allowed
 *   IP addresses / ranges for signing in and using the app.
 *
 * Enforcement lives in auth/service.ts (login, password changes, sessions)
 * and api/http.ts (per-request IP check and required account actions).
 */
import { BlockList, isIP } from "node:net";
import { and, asc, desc, eq, gt, inArray, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { verifyPassword } from "../security/crypto";

const ipEntry = z.string().trim().toLowerCase().refine((v) => parseIpEntry(v) !== null, "Enter an IP address such as 203.0.113.5 or a range such as 203.0.113.0/24");

export const securitySchema = z.object({
  password: z.object({
    minLength: z.number().int().min(8).max(64).default(10),
    requireUpper: z.boolean().default(false),
    requireLower: z.boolean().default(false),
    requireNumber: z.boolean().default(false),
    requireSymbol: z.boolean().default(false),
    /** Days before a password must be changed; null = never. */
    expiryDays: z.number().int().min(1).max(365).nullable().default(null),
    /** How many recent passwords (including the current one) cannot be reused; 0 = no check. */
    preventReuse: z.number().int().min(0).max(10).default(0),
  }).prefault({}),
  mfa: z.object({ enforce: z.enum(["off", "admins", "everyone"]).default("off") }).prefault({}),
  sessions: z.object({
    idleTimeoutMinutes: z.number().int().min(15).max(43_200).nullable().default(null),
    maxLifetimeHours: z.number().int().min(1).max(720).nullable().default(null),
    /** Most devices a person can be signed in on at once; signing in on one more signs out the least recently used. null = no limit. */
    maxPerUser: z.number().int().min(1).max(100).nullable().default(null),
  }).prefault({}),
  ipRestriction: z.object({
    enabled: z.boolean().default(false),
    allowed: z.array(ipEntry).max(200).default([]),
  }).prefault({}),
  /** Features people can use to connect other apps and devices; an admin can turn each off. */
  integrations: z.object({
    apiTokens: z.boolean().default(true),
    webhooks: z.boolean().default(true),
    dav: z.boolean().default(true),
    push: z.boolean().default(true),
    smime: z.boolean().default(true),
  }).prefault({}),
});
export type SecuritySettings = z.output<typeof securitySchema>;
export const DEFAULT_SECURITY: SecuritySettings = securitySchema.parse({});

export function parseSecurity(raw: unknown): SecuritySettings {
  const r = securitySchema.safeParse(raw ?? {});
  return r.success ? r.data : DEFAULT_SECURITY;
}

export async function securityForOrg(orgId: string | null | undefined): Promise<SecuritySettings> {
  if (!orgId) return DEFAULT_SECURITY;
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) });
  return parseSecurity((org?.policies as { security?: unknown } | undefined)?.security);
}

export type Integration = keyof SecuritySettings["integrations"];
const INTEGRATION_NAMES: Record<Integration, string> = { apiTokens: "API tokens", webhooks: "Webhooks", dav: "Calendar and contacts sync (CalDAV / CardDAV)", push: "Push notifications", smime: "S/MIME" };
/** Whether the person's organization allows this integration. */
export async function integrationAllowed(userId: string, what: Integration): Promise<boolean> {
  return (await securityForOrg((await membershipOf(userId))?.orgId)).integrations[what];
}
/** Throws when the organization turned this integration off. */
export async function assertIntegration(userId: string, what: Integration) {
  if (!(await integrationAllowed(userId, what))) throw new AppError("forbidden", `${INTEGRATION_NAMES[what]} is turned off for your organization`);
}

export async function membershipOf(userId: string) {
  // Oldest membership first (a stable choice; access/auth.ts clientCredentialStamp picks the same one).
  const m = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId), orderBy: [asc(schema.orgMembers.createdAt), asc(schema.orgMembers.orgId)] });
  return m ? { orgId: m.orgId, role: m.role } : null;
}

// ================================================================ passwords
/** Human-readable list of the rules a password must meet. */
export function passwordRules(p: SecuritySettings["password"]): string[] {
  const out = [`At least ${p.minLength} characters`];
  if (p.requireUpper) out.push("An uppercase letter");
  if (p.requireLower) out.push("A lowercase letter");
  if (p.requireNumber) out.push("A number");
  if (p.requireSymbol) out.push("A symbol such as ! or #");
  return out;
}

export function passwordProblem(p: SecuritySettings["password"], pw: string): string | null {
  if (pw.length < p.minLength) return `Password must be at least ${p.minLength} characters`;
  if (pw.length > 256) return "Password is too long";
  if (p.requireUpper && !/[A-Z]/.test(pw)) return "Password must include an uppercase letter";
  if (p.requireLower && !/[a-z]/.test(pw)) return "Password must include a lowercase letter";
  if (p.requireNumber && !/[0-9]/.test(pw)) return "Password must include a number";
  if (p.requireSymbol && !/[^A-Za-z0-9]/.test(pw)) return "Password must include a symbol such as ! or #";
  return null;
}

/**
 * Throws when a new password breaks the organization's password policy.
 * `previous` = the current hash followed by the stored history, newest first.
 */
export async function assertPasswordAllowed(settings: SecuritySettings, pw: string, previous: string[] = []) {
  const problem = passwordProblem(settings.password, pw);
  if (problem) throw new AppError("invalid_input", problem);
  const n = settings.password.preventReuse;
  for (const hash of previous.slice(0, n)) {
    if (await verifyPassword(pw, hash)) throw new AppError("invalid_input", `Choose a password you have not used for your last ${n} password${n === 1 ? "" : "s"}`);
  }
}

export const passwordExpired = (p: SecuritySettings["password"], changedAt: Date) =>
  p.expiryDays !== null && Date.now() - changedAt.getTime() > p.expiryDays * 86400_000;

export const mfaRequired = (s: SecuritySettings, role: string | null | undefined) =>
  s.mfa.enforce === "everyone" || (s.mfa.enforce === "admins" && (role === "admin" || role === "super_admin"));

// ================================================================ IP restriction
type ParsedEntry = { net: string; prefix: number; family: "ipv4" | "ipv6" };
const plain = (ip: string) => ip.trim().toLowerCase().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");

export function parseIpEntry(entry: string): ParsedEntry | null {
  const [addr, bits, ...rest] = plain(entry).split("/");
  if (!addr || rest.length) return null;
  const fam = isIP(addr);
  if (!fam) return null;
  const max = fam === 4 ? 32 : 128;
  const prefix = bits === undefined ? max : Number(bits);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max || (bits !== undefined && !/^\d+$/.test(bits))) return null;
  return { net: addr, prefix, family: fam === 4 ? "ipv4" : "ipv6" };
}

/** Whether `ip` may use the app. Always true when the restriction is off; false for an unknown IP when it is on. */
export function ipAllowed(r: SecuritySettings["ipRestriction"], ip: string | null | undefined): boolean {
  if (!r.enabled) return true;
  if (!ip) return false;
  const addr = plain(ip);
  const fam = isIP(addr);
  if (!fam) return false;
  const list = new BlockList();
  for (const e of r.allowed) {
    const p = parseIpEntry(e);
    if (p) list.addSubnet(p.net, p.prefix, p.family);
  }
  return list.check(addr, fam === 4 ? "ipv4" : "ipv6");
}

export const ipBlockedError = (ip: string | null | undefined) =>
  new AppError("forbidden", `Your organization does not allow access from this network${ip ? ` (${plain(ip)})` : ""}. Contact your administrator.`);

// ================================================================ required account actions
export type RequiredAction = "mfa_setup" | "password_change";

/** groupMfa: one of the person's groups requires two-factor (mail/group-policy.ts). */
export function requiredActions(s: SecuritySettings, u: { role: string | null; mfaEnabled: boolean; mustChangePassword: boolean; passwordChangedAt: Date; groupMfa?: boolean }): RequiredAction[] {
  const out: RequiredAction[] = [];
  if (u.mustChangePassword || passwordExpired(s.password, u.passwordChangedAt)) out.push("password_change");
  if (!u.mfaEnabled && (mfaRequired(s, u.role) || u.groupMfa)) out.push("mfa_setup");
  return out;
}

// ================================================================ how many devices at once
/**
 * The organization's "most devices per person" limit: once a sign-in is complete, the least recently
 * used other sessions beyond the limit are signed out. `keepSessionId` (the new sign-in) always stays.
 */
export async function enforceSessionCap(userId: string, keepSessionId: string) {
  const max = (await securityForOrg((await membershipOf(userId))?.orgId)).sessions.maxPerUser;
  if (!max) return;
  const S = schema.sessions;
  const others = await getDb().select({ id: S.id }).from(S)
    .where(and(eq(S.userId, userId), ne(S.id, keepSessionId), isNull(S.revokedAt), eq(S.mfaPending, false), gt(S.expiresAt, new Date())))
    .orderBy(desc(S.lastSeenAt), desc(S.createdAt));
  const extra = others.slice(max - 1).map((o) => o.id);
  if (extra.length) await getDb().update(S).set({ revokedAt: new Date() }).where(inArray(S.id, extra));
}
