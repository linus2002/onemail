/**
 * Mailbox backups and restore.
 *
 * Every night (job backup.run) each mailbox gets a snapshot in BACKUP_DIR (default ./backups):
 *   snapshots/<orgId>/<mailboxId>/<snapshotId>.rmb   the folders, every message's flags and file,
 *                                                     and the owner's contacts and calendars (gzip, encrypted)
 *   blobs/ab/cd/<sha256>.rmb                          message files, copied once (they never change)
 * Everything is encrypted (AES-256-GCM) with a key derived from APP_ENCRYPTION_KEY, so keep a copy of
 * that key with the backups: without it they can't be read. Put BACKUP_DIR on another disk or a mounted
 * network or cloud drive. Snapshots are kept BACKUP_KEEP_DAYS (default 30); message files no snapshot
 * needs are then removed.
 *
 * Restore (Admin console → Backups) puts back what a mailbox had at a snapshot and no longer has:
 * messages missing now (by Message-ID, or the file itself) go into a "Restored <date>" folder that mirrors
 * the original folders; deleted contacts and calendar events come back. Nothing current is overwritten.
 *
 * Deleted people: deleting a user suspends the account and turns its mailbox off (admin.ts); restoring
 * them turns both back on with everything they had.
 *
 * This is for mistakes and lost mail. For losing the whole server, also back up PostgreSQL
 * (pg_dump) and STORAGE_LOCAL_DIR (see DEPLOYMENT.md).
 */
import { access, mkdir, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { enqueue } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { blobStore } from "../platform/storage";
import { openBuffer, randomToken, sealBuffer } from "../security/crypto";
import { createHash } from "node:crypto";
import { ingestRaw } from "../mail/ingest";
import type { AdminCtx } from "./admin";
import { roleBeyondActor } from "./roles";

export const BACKUP_QUEUE = "backup.run";
export const RESTORE_QUEUE = "backup.restore";
const PURPOSE = "backup";
const dir = () => path.resolve(process.env.BACKUP_DIR || "./backups");
export const backupsEnabled = () => (process.env.BACKUP || "on") !== "off";
const keepDays = () => Math.max(1, Number(process.env.BACKUP_KEEP_DAYS || 30) || 30);

type SnapFolder = { id: string; parentId: string | null; name: string; kind: string };
type SnapMessage = { folderId: string; blob: string; messageId: string | null; subject: string; isRead: boolean; flagged: boolean; answered: boolean; receivedAt: string; direction: string };
export type Snapshot = {
  version: 1; createdAt: string;
  mailbox: { id: string; address: string; displayName: string; kind: string };
  owner: { id: string; email: string; displayName: string } | null;
  folders: SnapFolder[]; messages: SnapMessage[];
  contacts: Record<string, unknown>[]; calendars: Record<string, unknown>[]; events: Record<string, unknown>[];
};

const blobPath = (key: string) => {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid blob key");
  return path.join(dir(), "blobs", key.slice(0, 2), key.slice(2, 4), `${key}.rmb`);
};
const exists = (p: string) => access(p).then(() => true, () => false);

// ---------------------------------------------------------------- taking snapshots

/** Snapshot of one mailbox. Returns null when there is nothing to back up. */
export async function snapshotMailbox(mailboxId: string, now = new Date()) {
  const db = getDb();
  const mb = await db.query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) });
  if (!mb) return null;
  const ownerRow = (await db.select({ id: schema.users.id, email: schema.users.email, displayName: schema.users.displayName }).from(schema.mailboxAccess)
    .innerJoin(schema.users, eq(schema.users.id, schema.mailboxAccess.userId))
    .where(and(eq(schema.mailboxAccess.mailboxId, mailboxId), eq(schema.mailboxAccess.permission, "owner"))).limit(1))[0] ?? null;
  const folders = await db.select({ id: schema.folders.id, parentId: schema.folders.parentId, name: schema.folders.name, kind: schema.folders.kind }).from(schema.folders).where(eq(schema.folders.mailboxId, mailboxId));
  const m = schema.messages;
  const rows = await db.select({ folderId: m.folderId, blob: m.rawBlobKey, messageId: m.messageIdHeader, subject: m.subject, isRead: m.isRead, flag: m.flag, answered: m.isAnswered, receivedAt: m.receivedAt, direction: m.direction })
    .from(m).where(and(eq(m.mailboxId, mailboxId), sql`${m.rawBlobKey} is not null`));
  // Message files are copied once; later snapshots only add new ones.
  const messages: SnapMessage[] = [];
  let bytes = 0;
  for (const r of rows) {
    const target = blobPath(r.blob!);
    if (!(await exists(target))) {
      let data: Buffer;
      try { data = await blobStore().get(r.blob!); } catch { continue; } // file already gone from storage
      await mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.${randomToken(4)}.tmp`;
      await writeFile(tmp, sealBuffer(PURPOSE, data));
      await rename(tmp, target).catch(async () => { await rm(tmp, { force: true }); }); // another run published it first
      bytes += data.length;
    }
    messages.push({ folderId: r.folderId, blob: r.blob!, messageId: r.messageId, subject: r.subject.slice(0, 200), isRead: r.isRead, flagged: r.flag !== "none", answered: r.answered, receivedAt: r.receivedAt.toISOString(), direction: r.direction });
  }
  const contacts = ownerRow ? await db.select().from(schema.contacts).where(and(eq(schema.contacts.ownerUserId, ownerRow.id), isNull(schema.contacts.deletedAt))) : [];
  const calendars = ownerRow ? await db.select().from(schema.calendars).where(eq(schema.calendars.userId, ownerRow.id)) : [];
  const events = calendars.length ? await db.select().from(schema.events).where(inArray(schema.events.calendarId, calendars.map((c) => c.id))) : [];
  const strip = <T extends Record<string, unknown>>(r: T) => { const { davRaw: _r, davRawVersion: _v, davVersion: _d, davName: _n, searchVector: _s, feedTokenHash: _f, ...rest } = r as Record<string, unknown>; return rest; };
  const snap: Snapshot = {
    version: 1, createdAt: now.toISOString(),
    mailbox: { id: mb.id, address: mb.address, displayName: mb.displayName, kind: mb.kind }, owner: ownerRow,
    folders, messages, contacts: contacts.map(strip), calendars: calendars.map(strip), events: events.map(strip),
  };
  const sealed = sealBuffer(PURPOSE, gzipSync(Buffer.from(JSON.stringify(snap))));
  const [row] = await db.insert(schema.backupSnapshots).values({ orgId: mb.orgId, mailboxId: mb.id, address: mb.address, displayName: mb.displayName, file: "", messageCount: messages.length,
    contactCount: contacts.length, eventCount: events.length, sizeBytes: sealed.length + bytes, createdAt: now }).returning();
  const file = path.join("snapshots", mb.orgId, mb.id, `${row!.id}.rmb`);
  await mkdir(path.dirname(path.join(dir(), file)), { recursive: true });
  await writeFile(path.join(dir(), file), sealed);
  await db.update(schema.backupSnapshots).set({ file }).where(eq(schema.backupSnapshots.id, row!.id));
  return { ...row!, file };
}

export async function readSnapshot(snapshot: { file: string }): Promise<Snapshot> {
  if (!snapshot.file) throw new AppError("not_found", "This snapshot wasn't finished");
  const sealed = await readFile(path.join(dir(), snapshot.file)).catch(() => { throw new AppError("not_found", "The snapshot file is missing from the backup folder"); });
  return JSON.parse(gunzipSync(openBuffer(PURPOSE, sealed)).toString("utf8")) as Snapshot;
}

/** Job: snapshot every mailbox (every 24 hours), then drop expired snapshots. */
export async function backupJob() {
  if (backupsEnabled()) {
    const ids = await getDb().select({ id: schema.mailboxes.id }).from(schema.mailboxes);
    for (const { id } of ids) {
      try { await snapshotMailbox(id); } catch (e) { console.error(`[backup] mailbox ${id} failed`, e); }
    }
    await pruneBackups().catch((e: unknown) => console.error("[backup] pruning failed", e));
  }
  return { requeueAt: new Date(Date.now() + 24 * 3600_000) };
}

/** Removes snapshots past the retention period (each mailbox keeps at least its latest) and message files nothing needs. */
export async function pruneBackups(now = new Date()) {
  const db = getDb();
  const cutoff = new Date(now.getTime() - keepDays() * 86400_000);
  const old = await db.select().from(schema.backupSnapshots).where(and(lt(schema.backupSnapshots.createdAt, cutoff),
    sql`${schema.backupSnapshots.id} <> (select s2.id from backup_snapshots s2 where s2.mailbox_id = ${schema.backupSnapshots.mailboxId} order by s2.created_at desc limit 1)`));
  for (const s of old) {
    if (s.file) await rm(path.join(dir(), s.file), { force: true });
    await db.delete(schema.backupSnapshots).where(eq(schema.backupSnapshots.id, s.id));
  }
  if (!old.length) return { snapshots: 0, files: 0 };
  // Message files referenced by the snapshots that remain.
  const keep = new Set<string>();
  for (const s of await db.select().from(schema.backupSnapshots)) {
    try { for (const m of (await readSnapshot(s)).messages) keep.add(m.blob); } catch { /* unreadable: its files are left alone below */ return { snapshots: old.length, files: 0 }; }
  }
  let files = 0;
  const root = path.join(dir(), "blobs");
  for (const a of await readdir(root).catch(() => [] as string[])) {
    for (const b of await readdir(path.join(root, a)).catch(() => [] as string[])) {
      for (const f of await readdir(path.join(root, a, b)).catch(() => [] as string[])) {
        if (f.endsWith(".rmb") && !keep.has(f.slice(0, -4))) { await rm(path.join(root, a, b, f), { force: true }); files++; }
      }
    }
  }
  return { snapshots: old.length, files };
}

// ---------------------------------------------------------------- admin

/** Backups cover every mailbox: an administrator limited to some domains or groups can't see or restore them. */
function assertWholeOrg(ctx: AdminCtx) {
  if (ctx.scope) throw new AppError("forbidden", "Backups need an administrator for the whole organization");
}

export async function backupOverview(ctx: AdminCtx) {
  assertWholeOrg(ctx);
  const db = getDb();
  const s = schema.backupSnapshots;
  const latest = await db.execute<{ mailbox_id: string; address: string; display_name: string; snapshots: number; last_at: string; message_count: number; size: string; disabled: boolean | null; exists: boolean }>(sql`
    select s.mailbox_id, s.address, s.display_name, count(*)::int as snapshots, max(s.created_at) as last_at,
      (array_agg(s.message_count order by s.created_at desc))[1] as message_count, sum(s.size_bytes)::text as size,
      (m.disabled_at is not null) as disabled, (m.id is not null) as exists
    from backup_snapshots s left join mailboxes m on m.id = s.mailbox_id
    where s.org_id = ${ctx.orgId} group by s.mailbox_id, s.address, s.display_name, m.disabled_at, m.id order by s.address`);
  const restores = await db.select().from(schema.backupRestores).where(eq(schema.backupRestores.orgId, ctx.orgId)).orderBy(desc(schema.backupRestores.createdAt)).limit(20);
  const deleted = await db.select({ id: schema.users.id, email: schema.users.email, displayName: schema.users.displayName, updatedAt: schema.users.updatedAt })
    .from(schema.orgMembers).innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
    .where(and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.users.status, "deleted")));
  const lastRun = await db.select({ at: sql<string>`max(${s.createdAt})` }).from(s).where(eq(s.orgId, ctx.orgId));
  return {
    enabled: backupsEnabled(), keepDays: keepDays(), lastRun: lastRun[0]?.at ?? null,
    mailboxes: latest.rows.map((r) => ({ mailboxId: r.mailbox_id, address: r.address, displayName: r.display_name, snapshots: r.snapshots, lastAt: r.last_at, messageCount: r.message_count, sizeBytes: Number(r.size), state: !r.exists ? "gone" : r.disabled ? "disabled" : "active" })),
    restores, deletedUsers: deleted,
  };
}

export async function listSnapshots(ctx: AdminCtx, mailboxId: string) {
  assertWholeOrg(ctx);
  const s = schema.backupSnapshots;
  return getDb().select({ id: s.id, createdAt: s.createdAt, messageCount: s.messageCount, contactCount: s.contactCount, eventCount: s.eventCount, sizeBytes: s.sizeBytes })
    .from(s).where(and(eq(s.orgId, ctx.orgId), eq(s.mailboxId, mailboxId))).orderBy(desc(s.createdAt)).limit(400);
}

/** Admin: back up one mailbox now (e.g. before a risky change). */
export async function backupNow(ctx: AdminCtx, mailboxId: string) {
  assertWholeOrg(ctx);
  const mb = await getDb().query.mailboxes.findFirst({ where: and(eq(schema.mailboxes.id, mailboxId), eq(schema.mailboxes.orgId, ctx.orgId)) });
  if (!mb) throw notFound("Mailbox");
  const snap = await snapshotMailbox(mb.id);
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.backup.snapshot", targetType: "mailbox", targetId: mb.id, meta: { address: mb.address } });
  return snap;
}

export async function startRestore(ctx: AdminCtx, snapshotId: string, parts: { mail: boolean; contacts: boolean; calendar: boolean }) {
  assertWholeOrg(ctx);
  const db = getDb();
  const snap = await db.query.backupSnapshots.findFirst({ where: and(eq(schema.backupSnapshots.id, snapshotId), eq(schema.backupSnapshots.orgId, ctx.orgId)) });
  if (!snap) throw notFound("Snapshot");
  const mb = await db.query.mailboxes.findFirst({ where: and(eq(schema.mailboxes.id, snap.mailboxId), eq(schema.mailboxes.orgId, ctx.orgId)) });
  if (!mb) throw new AppError("invalid_input", "This mailbox no longer exists, so there is nothing to restore into");
  if (!parts.mail && !parts.contacts && !parts.calendar) throw new AppError("invalid_input", "Choose what to restore");
  const [row] = await db.insert(schema.backupRestores).values({ orgId: ctx.orgId, snapshotId, mailboxId: mb.id, requestedBy: ctx.userId, parts }).returning();
  await enqueue(RESTORE_QUEUE, { restoreId: row!.id }, { maxAttempts: 2 });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.backup.restore", targetType: "mailbox", targetId: mb.id, meta: { address: mb.address, snapshot: snap.createdAt, parts } });
  return row!;
}

/** Job: puts back what the snapshot had and the mailbox no longer has. */
export async function restoreJob(p: Record<string, unknown>, ctx?: { attempt?: number }) {
  const db = getDb();
  const r = await db.query.backupRestores.findFirst({ where: eq(schema.backupRestores.id, String(p.restoreId ?? "")) });
  // A restore the worker died in the middle of is picked up again (restoring skips what is already back).
  if (!r || !(r.status === "pending" || (r.status === "running" && (ctx?.attempt ?? 1) > 1))) return;
  await db.update(schema.backupRestores).set({ status: "running" }).where(eq(schema.backupRestores.id, r.id));
  const restored = { messages: 0, contacts: 0, events: 0, skipped: 0 };
  let folderName: string | null = null;
  try {
    const snapRow = (await db.query.backupSnapshots.findFirst({ where: eq(schema.backupSnapshots.id, r.snapshotId) }))!;
    const snap = await readSnapshot(snapRow);
    // A snapshot file is only ever used for its own mailbox (files swapped in the backup folder are refused).
    if (snap.mailbox.id !== snapRow.mailboxId) throw new AppError("invalid_input", "This snapshot file belongs to another mailbox");
    if (r.parts.mail) {
      const m = schema.messages;
      const current = await db.select({ messageId: m.messageIdHeader, blob: m.rawBlobKey }).from(m).where(eq(m.mailboxId, r.mailboxId));
      const haveIds = new Set(current.map((c) => c.messageId).filter(Boolean)), haveBlobs = new Set(current.map((c) => c.blob).filter(Boolean));
      const missing = snap.messages.filter((x) => !(x.messageId ? haveIds.has(x.messageId) : haveBlobs.has(x.blob)));
      if (missing.length) {
        // "Restored 2026-12-07" with the original folders inside it, created as needed.
        folderName = `Restored ${snap.createdAt.slice(0, 10)}`;
        let n = 1;
        while (await db.query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, r.mailboxId), isNull(schema.folders.parentId), eq(schema.folders.name, folderName)) })) folderName = `Restored ${snap.createdAt.slice(0, 10)} (${++n})`;
        const [root] = await db.insert(schema.folders).values({ mailboxId: r.mailboxId, name: folderName, kind: "custom", position: 2000 }).returning();
        const made = new Map<string, string>();
        const byId = new Map(snap.folders.map((f) => [f.id, f]));
        const folderFor = async (id: string): Promise<string> => {
          if (made.has(id)) return made.get(id)!;
          const f = byId.get(id);
          const parent = f?.parentId && byId.has(f.parentId) ? await folderFor(f.parentId) : root!.id;
          const [row] = await db.insert(schema.folders).values({ mailboxId: r.mailboxId, parentId: parent, name: (f?.name ?? "Other").slice(0, 200), kind: "custom", position: 0 }).returning();
          made.set(id, row!.id);
          return row!.id;
        };
        for (const x of missing) {
          try {
            const raw = openBuffer(PURPOSE, await readFile(blobPath(x.blob)));
            // Message files are named by their content's hash: one that doesn't match was replaced, so it is skipped.
            if (createHash("sha256").update(raw).digest("hex") !== x.blob) { restored.skipped++; continue; }
            const [res] = await ingestRaw(raw, { mailFrom: "", rcptTo: [] }, { importToFolderId: await folderFor(x.folderId), importMailboxId: r.mailboxId,
              importMeta: { receivedAt: new Date(x.receivedAt), isRead: x.isRead, flagged: x.flagged, answered: x.answered, direction: x.direction === "outbound" ? "outbound" : "inbound", silent: true } });
            if (res?.status === "delivered") restored.messages++;
            else if (res?.status === "over_quota") throw new AppError("quota_exceeded", "The mailbox is full; the restore stopped. Raise its quota and restore again (messages already back are skipped).");
            else restored.skipped++;
          } catch (e) {
            if (e instanceof AppError) throw e;
            restored.skipped++;
          }
          if ((restored.messages + restored.skipped) % 200 === 0) await db.update(schema.backupRestores).set({ restored: { ...restored }, folderName }).where(eq(schema.backupRestores.id, r.id));
        }
        await publish({ type: "folders.changed", mailboxId: r.mailboxId });
        await publish({ type: "mail.changed", mailboxId: r.mailboxId });
      }
    }
    if (r.parts.contacts && snap.owner) {
      for (const c of snap.contacts) {
        const id = String(c.id);
        const cur = await db.query.contacts.findFirst({ where: eq(schema.contacts.id, id) });
        if (cur && !cur.deletedAt) continue;
        if (cur) await db.update(schema.contacts).set({ deletedAt: null }).where(eq(schema.contacts.id, id));
        else await db.insert(schema.contacts).values(revive(c) as typeof schema.contacts.$inferInsert).onConflictDoNothing();
        restored.contacts++;
      }
    }
    if (r.parts.calendar && snap.owner) {
      for (const c of snap.calendars) {
        if (!(await db.query.calendars.findFirst({ where: eq(schema.calendars.id, String(c.id)) }))) await db.insert(schema.calendars).values({ ...(revive(c) as typeof schema.calendars.$inferInsert), isDefault: false }).onConflictDoNothing();
      }
      for (const e of snap.events) {
        if (await db.query.events.findFirst({ where: eq(schema.events.id, String(e.id)) })) continue;
        const ins = await db.insert(schema.events).values(revive(e) as typeof schema.events.$inferInsert).onConflictDoNothing().returning({ id: schema.events.id });
        if (ins.length) restored.events++;
      }
    }
    await db.update(schema.backupRestores).set({ status: "done", restored, folderName, finishedAt: new Date() }).where(eq(schema.backupRestores.id, r.id));
  } catch (e) {
    await db.update(schema.backupRestores).set({ status: "failed", restored, folderName, error: (e as Error).message.slice(0, 500), finishedAt: new Date() }).where(eq(schema.backupRestores.id, r.id));
  }
}

/** JSON dates back to Dates (snapshot rows were serialized). */
function revive(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === "string" && /At$|^(startsAt|endsAt)$/.test(k) && !Number.isNaN(Date.parse(v)) ? new Date(v) : v;
  return out;
}

/** Brings a deleted person back: account, membership and mailbox on again, with everything they had. */
export async function restoreDeletedUser(ctx: AdminCtx, userId: string) {
  assertWholeOrg(ctx);
  const db = getDb();
  const u = await db.query.users.findFirst({ where: eq(schema.users.id, userId) });
  const member = await db.query.orgMembers.findFirst({ where: and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, userId)) });
  if (!u || !member || u.status !== "deleted") throw notFound("Deleted user");
  // Bringing back an administrator (or an admin-role holder) brings back their admin access: as deleting another
  // administrator, only the super admin may.
  if (member.role !== "user" || member.customRoleId) {
    if (!ctx.full) throw new AppError("forbidden", "Only a full administrator can restore an administrator");
    // Administrators: the super admin only. A custom-role holder: any full administrator, unless the role gives
    // access they don't have themselves (eDiscovery).
    if (member.role !== "user" && ctx.role !== "super_admin") throw new AppError("forbidden", "Only the super admin can restore an administrator");
    if (await roleBeyondActor(ctx, member.customRoleId)) throw new AppError("forbidden", "Only the super admin can restore an administrator");
  }
  await db.transaction(async (tx) => {
    await tx.update(schema.users).set({ status: "active", updatedAt: new Date() }).where(eq(schema.users.id, userId));
    await tx.update(schema.orgMembers).set({ status: "active" }).where(and(eq(schema.orgMembers.orgId, ctx.orgId), eq(schema.orgMembers.userId, userId)));
    const owned = await tx.select({ id: schema.mailboxAccess.mailboxId }).from(schema.mailboxAccess).where(and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner")));
    if (owned.length) await tx.update(schema.mailboxes).set({ disabledAt: null }).where(inArray(schema.mailboxes.id, owned.map((o) => o.id)));
    await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.user.restore", targetType: "user", targetId: userId, meta: { address: u.email } }, tx);
  });
  return { ok: true };
}

/** Used by the status page. */
export async function backupHealth() {
  const last = await getDb().select({ at: sql<string | null>`max(${schema.backupSnapshots.createdAt})` }).from(schema.backupSnapshots);
  let free: number | null = null;
  try { await mkdir(dir(), { recursive: true }); const s = await statfs(dir()); free = s.bavail * s.bsize; } catch { /* unknown */ }
  return { enabled: backupsEnabled(), dir: dir(), lastSnapshotAt: last[0]?.at ?? null, freeBytes: free, writable: await stat(dir()).then(() => true, () => false) };
}
