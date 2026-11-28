/**
 * CSV export of the organization's users (Admin console → Users → Export CSV).
 *
 * The first columns use the import's headings (Name, Email, Role, Admin role,
 * Quota (GB), Personal email), so an exported file can be edited and imported
 * again; the importer ignores the rest. Dates are ISO 8601 in UTC so
 * spreadsheets and scripts read them reliably. Cells that a spreadsheet would
 * run as a formula are prefixed with ', and the file starts with a UTF-8 BOM so
 * Excel shows names with accents correctly. The export contains personal
 * data, so each download is audit-logged.
 */
import { sql } from "drizzle-orm";
import { getDb } from "../db";
import { audit } from "../platform/audit";
import type { AdminCtx } from "./admin";

const HEADER = ["Name", "Email", "Role", "Admin role", "Quota (GB)", "Personal email", "Status", "Aliases", "Groups", "Mail policy", "Storage used (MB)",
  "Two-factor", "Recovery email confirmed", "Forwarding", "Last sign-in (UTC)", "Created (UTC)"];

export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const iso = (v: unknown) => (v ? new Date(v as string).toISOString().replace(/\.\d{3}Z$/, "Z") : ""); // whole seconds, UTC
const gb = (b: unknown) => (b ? String(Math.round((Number(b) / 1024 ** 3) * 100) / 100) : "");
const mb = (b: unknown) => (b === null || b === undefined ? "" : String(Math.round((Number(b) / 1024 ** 2) * 10) / 10));
const ROLE: Record<string, string> = { super_admin: "super admin", admin: "admin", user: "user" };

export async function exportUsers(ctx: AdminCtx, opts: { invitations: boolean }) {
  const db = getDb();
  const rows = await db.execute<Record<string, unknown>>(sql`
    select u.email, u.display_name, u.status as user_status, u.totp_enabled_at is not null as mfa, u.created_at,
           u.recovery_email, u.recovery_email_verified_at is not null as recovery_verified,
           m.role, m.status as member_status, (select name from admin_roles ar where ar.id = m.custom_role_id) as admin_role,
           mb.used_bytes, mb.quota_bytes,
           coalesce((select string_agg(p.name, '') from mail_policies p where p.id = mb.policy_id), 'Default') as policy,
           (mb.forward_enabled and exists (select 1 from forwarding_addresses fa where fa.mailbox_id = mb.id and fa.verified_at is not null)) as forwarding,
           coalesce((select string_agg(al.address::text, '; ' order by al.address) from mailbox_aliases al where al.mailbox_id = mb.id), '') as aliases,
           coalesce((select string_agg(g.address::text, '; ' order by g.address) from mail_group_members gm join mail_groups g on g.id = gm.group_id where gm.mailbox_id = mb.id), '') as groups,
           (select max(created_at) from login_events le where le.user_id = u.id and le.success and le.reason is distinct from 'password_reset') as last_login
    from org_members m join users u on u.id = m.user_id
    left join lateral (select b.* from mailbox_access a join mailboxes b on b.id = a.mailbox_id where a.user_id = u.id and a.permission = 'owner' order by b.created_at limit 1) mb on true
    where m.org_id = ${ctx.orgId}
    order by (u.status = 'deleted'), lower(u.display_name)`);

  const lines = [HEADER.map(csvCell).join(",")];
  for (const r of rows.rows) {
    const status = r.user_status === "deleted" ? "deleted" : r.member_status === "suspended" || r.user_status === "suspended" ? "suspended" : "active";
    lines.push([r.display_name, r.email, ROLE[String(r.role)] ?? r.role, r.admin_role ?? "", gb(r.quota_bytes), r.recovery_email ?? "", status, r.aliases, r.groups, r.policy,
      mb(r.used_bytes), r.mfa ? "on" : "off", r.recovery_email ? (r.recovery_verified ? "yes" : "no") : "", r.forwarding ? "on" : "off", iso(r.last_login), iso(r.created_at)].map(csvCell).join(","));
  }
  let invited = 0;
  if (opts.invitations) {
    const inv = await db.execute<{ email: string; meta: { displayName?: string; role?: string; notifyEmail?: string; quotaBytes?: number; customRoleId?: string }; created_at: string; expires_at: string }>(sql`
      select email, meta, created_at, expires_at from auth_tokens where org_id = ${ctx.orgId} and kind = 'org_invite' and used_at is null order by created_at`);
    const roleNames = new Map((await db.execute<{ id: string; name: string }>(sql`select id, name from admin_roles where org_id = ${ctx.orgId}`)).rows.map((x) => [x.id, x.name]));
    for (const r of inv.rows) {
      invited++;
      const expired = new Date(r.expires_at) < new Date();
      lines.push([r.meta.displayName ?? "", r.email, r.meta.role ?? "user", r.meta.customRoleId ? roleNames.get(r.meta.customRoleId) ?? "" : "", gb(r.meta.quotaBytes), r.meta.notifyEmail ?? "",
        expired ? "invitation expired" : "invited", "", "", "", "", "", "", "", "", iso(r.created_at)].map(csvCell).join(","));
    }
  }
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.export", targetType: "org", targetId: ctx.orgId, meta: { users: rows.rows.length, invitations: invited } });
  return { csv: `﻿${lines.join("\r\n")}\r\n`, users: rows.rows.length, invitations: invited };
}
