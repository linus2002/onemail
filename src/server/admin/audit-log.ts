/**
 * Admin console → Audit log: CSV export and retention. Retention (how long entries are
 * kept) can only be changed by the super admin, never below 90 days, and the change is
 * itself logged; the hourly maintenance job deletes older entries.
 */
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";
import { audit } from "../platform/audit";
import type { AdminCtx } from "./admin";
import { csvCell } from "./user-export";

const A = schema.auditLogs;
const MAX_EXPORT = 100_000;

export const auditSettingsSchema = z.object({ retentionDays: z.number().int().min(90, "Keep entries at least 90 days").max(3650).nullable() });
type AuditSettings = z.infer<typeof auditSettingsSchema>;

export async function auditSettings(orgId: string): Promise<AuditSettings> {
  const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) });
  const r = auditSettingsSchema.safeParse((org?.policies as { audit?: unknown } | undefined)?.audit ?? { retentionDays: null });
  return r.success ? r.data : { retentionDays: null };
}

export async function setAuditSettings(ctx: AdminCtx, raw: unknown) {
  if (ctx.role !== "super_admin") throw new AppError("forbidden", "Only the super admin can change how long the audit log is kept");
  const v = auditSettingsSchema.parse(raw);
  const before = await auditSettings(ctx.orgId);
  await getDb().update(schema.organizations).set({ policies: sql`jsonb_set(${schema.organizations.policies}, '{audit}', ${JSON.stringify(v)}::jsonb, true)`, updatedAt: new Date() })
    .where(eq(schema.organizations.id, ctx.orgId));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.audit.retention", meta: { from: before.retentionDays, to: v.retentionDays } });
  return v;
}

/** CSV of the organization's audit log, newest first (optional action prefix and date range). */
export async function exportAudit(ctx: AdminCtx, q: { action?: string | null; from?: Date | null; to?: Date | null }) {
  const db = getDb();
  const rows = await db.select({ log: A, actor: schema.users.displayName, actorEmail: schema.users.email }).from(A)
    .leftJoin(schema.users, eq(schema.users.id, A.actorUserId))
    .where(and(eq(A.orgId, ctx.orgId), q.action ? sql`${A.action} like ${`${q.action.replace(/[%_\\]/g, "")}%`}` : undefined,
      q.from ? gte(A.createdAt, q.from) : undefined, q.to ? lt(A.createdAt, q.to) : undefined))
    .orderBy(desc(A.createdAt)).limit(MAX_EXPORT);
  const lines = [["Time (UTC)", "Action", "Actor", "Actor email", "Target type", "Target", "IP address", "Details"].map(csvCell).join(",")];
  for (const r of rows) {
    lines.push([r.log.createdAt.toISOString(), r.log.action, r.actor ?? "", r.actorEmail ?? "", r.log.targetType ?? "", r.log.targetId ?? "", r.log.ip ?? "", r.log.meta ? JSON.stringify(r.log.meta) : ""].map(csvCell).join(","));
  }
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.audit.export", meta: { rows: rows.length, action: q.action ?? null } });
  return { csv: `﻿${lines.join("\r\n")}\r\n`, rows: rows.length, truncated: rows.length === MAX_EXPORT };
}

/** Maintenance: delete entries older than each organization's retention. */
export async function purgeAuditLogs(): Promise<number> {
  const db = getDb();
  const orgs = await db.select({ id: schema.organizations.id }).from(schema.organizations).where(sql`(${schema.organizations.policies}->'audit'->>'retentionDays') is not null`);
  let n = 0;
  for (const o of orgs) {
    const { retentionDays } = await auditSettings(o.id);
    if (!retentionDays) continue;
    const res = await db.delete(A).where(and(eq(A.orgId, o.id), lt(A.createdAt, new Date(Date.now() - retentionDays * 86400_000)))).returning({ id: A.id });
    n += res.length;
  }
  return n;
}
