import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import MailComposer from "nodemailer/lib/mail-composer";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation, deleteUser } from "@/server/admin/admin";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { ensureDefaultCalendar } from "@/server/apps/routes";
import { backupOverview, pruneBackups, readSnapshot, restoreDeletedUser, restoreJob, snapshotMailbox, startRestore } from "@/server/admin/backups";
import { getDb, schema } from "@/server/db";

const BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "rm-backups-"));
process.env.BACKUP_DIR = BACKUP_DIR;
let ctx: Awaited<ReturnType<typeof adminContext>>;
let mailboxId: string, userId: string, benId: string;

const deliver = async (subject: string) => {
  const raw = await new MailComposer({ from: "x@outside.example", to: "ann@bk.test", subject, text: `Body of ${subject}`, messageId: `<${subject.replace(/\W/g, "")}@outside.example>` }).compile().build();
  await ingestRaw(raw, { mailFrom: "x@outside.example", rcptTo: ["ann@bk.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
};

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Bk", domain: "bk.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  ctx = await adminContext(userId);
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  benId = (await acceptInvitation((await createInvitation(ctx, { displayName: "Ben", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: "a-very-strong-password" })).user.id;
  for (const s of ["Quarterly report", "Contract draft", "Lunch?"]) await deliver(s);
  await getDb().insert(schema.contacts).values({ orgId: r.org.id, ownerUserId: userId, displayName: "Carla Client", emails: ["carla@client.example"] });
  const cal = (await ensureDefaultCalendar(userId))[0]!;
  await getDb().insert(schema.events).values({ calendarId: cal.id, uid: "board@bk", title: "Board meeting", startsAt: new Date("2027-01-10T09:00:00Z"), endsAt: new Date("2027-01-10T10:00:00Z") });
});

describe("backups", () => {
  it("snapshots a mailbox, encrypted, copying each message file once", async () => {
    const snap = (await snapshotMailbox(mailboxId))!;
    expect(snap).toMatchObject({ messageCount: 3, contactCount: 1, eventCount: 1 });
    const file = readFileSync(path.join(BACKUP_DIR, snap.file));
    expect(file.toString("latin1")).not.toContain("Quarterly");
    const blobs = () => readdirSync(path.join(BACKUP_DIR, "blobs"), { recursive: true }).filter((f) => String(f).endsWith(".rmb"));
    const first = blobs().length;
    expect(first).toBe(3);
    for (const f of blobs()) expect(readFileSync(path.join(BACKUP_DIR, "blobs", String(f))).toString("latin1")).not.toContain("Body of");
    await snapshotMailbox(mailboxId);
    expect(blobs().length).toBe(first); // nothing copied twice
    expect((await readSnapshot(snap)).messages.map((m) => m.subject).sort()).toEqual(["Contract draft", "Lunch?", "Quarterly report"]);
  });

  it("restores missing mail into a Restored folder, and deleted contacts and events; nothing twice", async () => {
    const [snap] = await getDb().select().from(schema.backupSnapshots).where(eq(schema.backupSnapshots.mailboxId, mailboxId)).limit(1);
    await getDb().delete(schema.messages).where(and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, "Contract draft")));
    await getDb().update(schema.contacts).set({ deletedAt: new Date() }).where(eq(schema.contacts.displayName, "Carla Client"));
    await getDb().delete(schema.events).where(eq(schema.events.uid, "board@bk"));
    const r = await startRestore(ctx, snap!.id, { mail: true, contacts: true, calendar: true });
    await restoreJob({ restoreId: r.id });
    const done = (await getDb().query.backupRestores.findFirst({ where: eq(schema.backupRestores.id, r.id) }))!;
    expect(done).toMatchObject({ status: "done", restored: { messages: 1, contacts: 1, events: 1, skipped: 0 } });
    const back = (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, "Contract draft")) }))!;
    const folder = (await getDb().query.folders.findFirst({ where: eq(schema.folders.id, back.folderId) }))!;
    const parent = (await getDb().query.folders.findFirst({ where: eq(schema.folders.id, folder.parentId!) }))!;
    expect(folder.name).toBe("Inbox");
    expect(parent.name).toMatch(/^Restored \d{4}-\d{2}-\d{2}$/);
    expect((await getDb().query.contacts.findFirst({ where: eq(schema.contacts.displayName, "Carla Client") }))!.deletedAt).toBeNull();
    expect(await getDb().query.events.findFirst({ where: eq(schema.events.uid, "board@bk") })).toBeTruthy();
    // Again: everything is there now, so nothing is added.
    const again = await startRestore(ctx, snap!.id, { mail: true, contacts: true, calendar: true });
    await restoreJob({ restoreId: again.id });
    expect((await getDb().query.backupRestores.findFirst({ where: eq(schema.backupRestores.id, again.id) }))!.restored).toEqual({ messages: 0, contacts: 0, events: 0, skipped: 0 });
  });

  it("brings back a deleted person with their mailbox", async () => {
    await deleteUser(ctx, benId);
    expect((await backupOverview(ctx)).deletedUsers.map((u) => u.email)).toEqual(["ben@bk.test"]);
    await restoreDeletedUser(ctx, benId);
    expect((await getDb().query.users.findFirst({ where: eq(schema.users.id, benId) }))!.status).toBe("active");
    const mb = (await listAccessibleMailboxes(benId))[0]!;
    expect((await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mb.id) }))!.disabledAt).toBeNull();
    await expect(restoreDeletedUser(ctx, benId)).rejects.toThrow(/not found/i);
  });

  it("drops expired snapshots (keeping each mailbox's latest) and message files nothing needs", async () => {
    const old = (await getDb().select().from(schema.backupSnapshots).where(eq(schema.backupSnapshots.mailboxId, mailboxId)))!;
    await getDb().update(schema.backupSnapshots).set({ createdAt: new Date(Date.now() - 90 * 86400_000) }).where(eq(schema.backupSnapshots.mailboxId, mailboxId));
    await getDb().delete(schema.messages).where(eq(schema.messages.mailboxId, mailboxId));
    const fresh = (await snapshotMailbox(mailboxId))!;
    expect(fresh.messageCount).toBe(0);
    const r = await pruneBackups();
    expect(r.snapshots).toBe(old.length);
    expect(old.every((s) => !existsSync(path.join(BACKUP_DIR, s.file)))).toBe(true);
    expect(r.files).toBe(3);
  });
});
