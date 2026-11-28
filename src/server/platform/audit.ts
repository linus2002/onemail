import { getDb, schema, type DBOrTx } from "../db";

export interface AuditEntry {
  orgId?: string | null;
  actorUserId?: string | null;
  action: string; // e.g. "user.login", "admin.user.suspend", "mail.permanent_delete"
  targetType?: string;
  targetId?: string;
  ip?: string | null;
  meta?: Record<string, unknown>;
}

export async function audit(entry: AuditEntry, tx?: DBOrTx): Promise<void> {
  await (tx ?? getDb()).insert(schema.auditLogs).values({
    orgId: entry.orgId ?? null,
    actorUserId: entry.actorUserId ?? null,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    ip: entry.ip ?? null,
    meta: entry.meta,
  });
}
