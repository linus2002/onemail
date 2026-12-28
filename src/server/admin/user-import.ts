/**
 * Bulk user import from CSV (Admin console → Users → Import CSV).
 *
 * Two modes:
 * - invite: one invitation per row (single-use 7-day link), emailed to the
 *   person's current address when the file gives one; otherwise the links are
 *   returned for the admin to share.
 * - create: accounts and mailboxes are created immediately (needed before
 *   migrating mail into them). The password comes from the file or is
 *   generated; either way the person must choose a new one at first sign-in.
 *   Generated passwords are returned once and never stored in clear.
 *
 * Every row is checked with the same rules as adding one person (address on
 * an organization domain and free, password policy, who may create admins),
 * and `preview` shows the result without changing anything.
 */
import { randomInt } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import { hashPassword } from "../security/crypto";
import { passwordProblem, securityForOrg } from "../auth/security-policy";
import { adoptInvitationEmail } from "../auth/recovery";
import { createMailbox, UNVERIFIED_DOMAIN_ERROR } from "../org/provisioning";
import { allowUnverifiedDomainAccounts } from "../env";
import { parseCsvRows } from "../apps/formats";
import { assertAddressFree, createInvitation, type AdminCtx } from "./admin";

export const MAX_INVITE_ROWS = 1000;
export const MAX_CREATE_ROWS = 200; // passwords are hashed with scrypt, which is deliberately slow
const GB = 1024 ** 3;

const COLUMNS = {
  email: ["email", "email address", "address", "new email", "username", "user name", "login"],
  domain: ["domain"],
  name: ["name", "display name", "full name"],
  first: ["first name", "given name", "firstname"],
  last: ["last name", "surname", "family name", "lastname"],
  role: ["role"],
  adminRole: ["admin role", "custom role"],
  quota: ["quota", "quota gb", "quota (gb)", "storage", "storage gb", "storage (gb)", "mailbox size (gb)"],
  notify: ["personal email", "notify email", "current email", "invite email", "recovery email", "alternate email", "secondary email"],
  password: ["password", "temporary password"],
} satisfies Record<string, string[]>;
type Col = keyof typeof COLUMNS;

export type ImportRow = {
  line: number; address: string; displayName: string; role: "user" | "admin"; adminRole: string | null; quotaGb: number | null;
  notifyEmail: string | null; hasPassword: boolean; errors: string[];
  /** internal */ _domainId?: string; _localPart?: string; _password?: string; _roleId?: string | null;
};

const localRe = /^[a-z0-9._+-]{1,64}$/;
const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function parseImport(ctx: AdminCtx, csv: string, mode: "invite" | "create"): Promise<{ rows: ImportRow[]; columns: string[]; unknownColumns: string[] }> {
  if (csv.length > 2_000_000) throw new AppError("invalid_input", "The file is too large (2 MB at most)");
  const [head, ...body] = parseCsvRows(csv.replace(/^﻿/, ""));
  if (!head) throw new AppError("invalid_input", "The file is empty");
  const norm = head.map((h) => h.trim().toLowerCase().replace(/\s+/g, " "));
  const col = Object.fromEntries((Object.entries(COLUMNS) as [Col, string[]][]).map(([k, names]) => [k, norm.findIndex((h) => names.includes(h))])) as Record<Col, number>;
  if (col.email < 0) throw new AppError("invalid_input", 'The file needs an "Email" column (the new address, or just the part before @)');
  if (col.name < 0 && col.first < 0) throw new AppError("invalid_input", 'The file needs a "Name" column (or "First name" and "Last name")');
  const max = mode === "create" ? MAX_CREATE_ROWS : MAX_INVITE_ROWS;
  if (body.length > max) throw new AppError("invalid_input", `${mode === "create" ? "Creating accounts" : "Inviting"} works for up to ${max} people at a time. This file has ${body.length}; split it into smaller files.`);

  const db = getDb();
  const domains = await db.select({ id: schema.domains.id, name: schema.domains.name, isPrimary: schema.domains.isPrimary, verifiedAt: schema.domains.verifiedAt }).from(schema.domains).where(eq(schema.domains.orgId, ctx.orgId));
  const primary = domains.find((d) => d.isPrimary) ?? domains[0];
  const roles = await db.select({ id: schema.adminRoles.id, name: schema.adminRoles.name, permissions: schema.adminRoles.permissions }).from(schema.adminRoles).where(eq(schema.adminRoles.orgId, ctx.orgId));
  const policy = (await securityForOrg(ctx.orgId)).password;
  const seen = new Map<string, number>();
  const get = (r: string[], i: number) => (i >= 0 ? (r[i] ?? "").trim().replace(/^'(?=[=+\-@])/, "") : "");

  const rows: ImportRow[] = [];
  for (const [n, r] of body.entries()) {
    const errors: string[] = [];
    const rawEmail = get(r, col.email).toLowerCase();
    let localPart = rawEmail, domainName = get(r, col.domain).toLowerCase() || primary?.name || "";
    if (rawEmail.includes("@")) [localPart, domainName] = rawEmail.split("@") as [string, string];
    const domain = domains.find((d) => d.name.toLowerCase() === domainName);
    if (!rawEmail) errors.push("Email is missing");
    else if (!localRe.test(localPart)) errors.push("The part before @ can only use letters, numbers, dots, dashes or underscores");
    if (rawEmail && !domain) errors.push(`${domainName || "(no domain)"} isn't one of your organization's domains`);
    if (domain && !domain.verifiedAt && !allowUnverifiedDomainAccounts()) errors.push(UNVERIFIED_DOMAIN_ERROR);
    const address = domain ? `${localPart}@${domain.name}`.toLowerCase() : rawEmail;
    const displayName = (get(r, col.name) || `${get(r, col.first)} ${get(r, col.last)}`).trim().slice(0, 100);
    if (!displayName) errors.push("Name is missing");
    const roleRaw = get(r, col.role).toLowerCase();
    const role: "user" | "admin" = roleRaw === "admin" || roleRaw === "administrator" ? "admin" : "user";
    if (roleRaw && !["user", "admin", "administrator", "member"].includes(roleRaw)) errors.push(`Role "${roleRaw}" should be user or admin`);
    if (role === "admin" && !ctx.full) errors.push("Only administrators can add administrators");
    const adminRoleName = get(r, col.adminRole);
    const adminRole = adminRoleName ? roles.find((x) => x.name.toLowerCase() === adminRoleName.toLowerCase()) : undefined;
    if (adminRoleName) {
      if (!adminRole) errors.push(`There's no admin role called "${adminRoleName}"`);
      else if (!ctx.full) errors.push("Only administrators can give admin roles");
      else if (adminRole.permissions.includes("ediscovery") && ctx.role !== "super_admin") errors.push("Only the super admin can give a role that includes eDiscovery");
      if (role === "admin") errors.push("Administrators can't also have a custom admin role");
    }
    const quotaRaw = get(r, col.quota).replace(/\s*gb$/i, "");
    const quotaGb = quotaRaw ? Number(quotaRaw.replace(",", ".")) : null;
    if (quotaRaw && (!Number.isFinite(quotaGb) || quotaGb! < 0.1 || quotaGb! > 1024)) errors.push("Quota should be a number of GB between 0.1 and 1024");
    const notify = get(r, col.notify).toLowerCase() || null;
    if (notify && !emailRe.test(notify)) errors.push("The personal email address isn't valid");
    if (notify && notify === address) errors.push("The personal email must be a different address");
    const password = get(r, col.password);
    if (password && mode === "invite") errors.push("Invitations don't use passwords (people choose their own). Remove the Password column or choose “Create accounts”.");
    if (password && mode === "create") { const p = passwordProblem(policy, password); if (p) errors.push(`Password: ${p}`); }
    if (address && seen.has(address)) errors.push(`Same address as line ${seen.get(address)}`);
    else if (address) seen.set(address, n + 2);
    if (domain && localRe.test(localPart) && !errors.some((e) => e.startsWith("Same address"))) {
      await assertAddressFree(address).catch((e: Error) => errors.push(e.message));
    }
    rows.push({ line: n + 2, address, displayName, role, adminRole: adminRole?.name ?? (adminRoleName || null), quotaGb, notifyEmail: notify, hasPassword: Boolean(password), errors,
      _domainId: domain?.id, _localPart: localPart, _password: password || undefined, _roleId: adminRole?.id ?? null });
  }
  return { rows, columns: (Object.keys(COLUMNS) as Col[]).filter((k) => col[k] >= 0), unknownColumns: head.filter((_h, i) => !Object.values(col).includes(i)).map((h) => h.trim()).filter(Boolean) };
}

const strip = (r: ImportRow) => { const { _domainId, _localPart, _password, _roleId, ...pub } = r; return pub; };

export async function previewImport(ctx: AdminCtx, raw: unknown) {
  const v = z.object({ csv: z.string(), mode: z.enum(["invite", "create"]) }).parse(raw);
  const p = await parseImport(ctx, v.csv, v.mode);
  return { ...p, rows: p.rows.map(strip), ready: p.rows.filter((r) => !r.errors.length).length };
}

/** A password that meets any password policy (all character classes, policy length or 16). */
function generatePassword(minLength: number) {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789", "!#%+=?@"];
  const all = sets.join("");
  const chars = sets.map((s) => s[randomInt(s.length)]!);
  while (chars.length < Math.max(16, minLength)) chars.push(all[randomInt(all.length)]!);
  for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j]!, chars[i]!]; }
  return chars.join("");
}

export type ImportResult = { line: number; address: string; status: "invited" | "created" | "skipped" | "failed"; message?: string; link?: string; emailed?: boolean; password?: string };

export async function runImport(ctx: AdminCtx, raw: unknown) {
  const v = z.object({ csv: z.string(), mode: z.enum(["invite", "create"]), sendEmails: z.boolean().default(true) }).parse(raw);
  const { rows } = await parseImport(ctx, v.csv, v.mode);
  const db = getDb();
  const org = await db.query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) });
  const minLength = (await securityForOrg(ctx.orgId)).password.minLength;
  const results: ImportResult[] = [];
  for (const r of rows) {
    if (r.errors.length) { results.push({ line: r.line, address: r.address, status: "skipped", message: r.errors.join("; ") }); continue; }
    try {
      if (v.mode === "invite") {
        const inv = await createInvitation(ctx, { displayName: r.displayName, localPart: r._localPart!, domainId: r._domainId!, role: r.role, notifyEmail: r.notifyEmail ?? undefined },
          { quotaBytes: r.quotaGb ? Math.round(r.quotaGb * GB) : undefined, customRoleId: r._roleId ?? undefined, sendEmail: v.sendEmails });
        results.push({ line: r.line, address: inv.address, status: "invited", link: inv.url, emailed: inv.emailed });
      } else {
        const password = r._password ?? generatePassword(minLength);
        const passwordHash = await hashPassword(password);
        await assertAddressFree(r.address); // again: another admin may have taken it since the preview
        const userId = await db.transaction(async (tx) => {
          const [user] = await tx.insert(schema.users).values({ email: r.address, passwordHash, displayName: r.displayName, emailVerifiedAt: new Date(), mustChangePassword: true }).returning({ id: schema.users.id });
          await tx.insert(schema.orgMembers).values({ orgId: ctx.orgId, userId: user!.id, role: r.role, customRoleId: r.role === "user" ? r._roleId ?? null : null });
          await createMailbox(tx, { orgId: ctx.orgId, domainId: r._domainId!, address: r.address, displayName: r.displayName, quotaBytes: r.quotaGb ? Math.round(r.quotaGb * GB) : org!.defaultQuotaBytes, ownerUserId: user!.id });
          return user!.id;
        });
        // A personal address becomes the (unconfirmed) recovery email, so they can reset their password later.
        if (r.notifyEmail && v.sendEmails) await adoptInvitationEmail(userId, r.notifyEmail).catch(() => undefined);
        results.push({ line: r.line, address: r.address, status: "created", password: r._password ? undefined : password });
      }
    } catch (e) {
      results.push({ line: r.line, address: r.address, status: "failed", message: (e as Error).message });
    }
  }
  const count = (s: ImportResult["status"]) => results.filter((x) => x.status === s).length;
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.import", targetType: "org", targetId: ctx.orgId,
    meta: { mode: v.mode, invited: count("invited"), created: count("created"), skipped: count("skipped"), failed: count("failed") } });
  return { results, invited: count("invited"), created: count("created"), skipped: count("skipped"), failed: count("failed") };
}

