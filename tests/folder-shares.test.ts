import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { ingestRaw } from "@/server/mail/ingest";
import { createFolder } from "@/server/mail/mailbox-service";
import * as fs from "@/server/mail/folder-shares";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ann: string, ben: string, cat: string, outsider: string, annMb: string, annCtx: MailboxContext;
let projectId: string, inboxId: string, trashId: string, projMsg: string, inboxMsg: string, attId: string;

const deliver = (subject: string, extra = "") => ingestRaw(Buffer.from(`From: x@far.example\r\nTo: ann@fs.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@far>\r\n${extra}`), { mailFrom: "x@far.example", rcptTo: ["ann@fs.test"] }, { authenticator: async () => ({}) });
const msgBySubject = async (subject: string) => (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, annMb), eq(schema.messages.subject, subject)) }))!;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Fs", domain: "fs.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const join = async (local: string) => (await acceptInvitation((await createInvitation(ctx, { displayName: local, localPart: local, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  ben = await join("ben");
  cat = await join("cat");
  outsider = (await register({ orgName: "Other", domain: "other.test", localPart: "olga", displayName: "Olga", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" })).user.id;
  annMb = (await getDb().query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.userId, ann), eq(schema.mailboxAccess.permission, "owner")) }))!.mailboxId;
  annCtx = await requireMailbox(ann, annMb, "admin");
  const folders = await getDb().select().from(schema.folders).where(eq(schema.folders.mailboxId, annMb));
  inboxId = folders.find((f) => f.kind === "inbox")!.id;
  trashId = folders.find((f) => f.kind === "trash")!.id;
  projectId = (await createFolder(annMb, "Project", null)).id;

  await deliver("Project plan", "MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nsee file\r\n--b\r\nContent-Type: text/plain; name=plan.txt\r\nContent-Disposition: attachment; filename=plan.txt\r\n\r\nthe plan\r\n--b--\r\n");
  await deliver("Private note", "\r\nnot for others\r\n");
  const p = await msgBySubject("Project plan");
  await getDb().update(schema.messages).set({ folderId: projectId }).where(eq(schema.messages.id, p.id));
  projMsg = p.id;
  inboxMsg = (await msgBySubject("Private note")).id;
  attId = (await getDb().query.attachments.findFirst({ where: eq(schema.attachments.messageId, projMsg) }))!.id;
});

describe("folder sharing", () => {
  let benShare: string;

  it("shares a folder with a colleague and notifies them", async () => {
    const s = await fs.shareFolder(annCtx, ann, projectId, { email: "ben@fs.test", permission: "read" });
    benShare = s.id;
    expect(await fs.listFolderShares(annCtx, projectId)).toMatchObject([{ email: "ben@fs.test", permission: "read" }]);
    const note = await getDb().query.notifications.findFirst({ where: eq(schema.notifications.userId, ben) });
    expect(note).toMatchObject({ kind: "folder.shared", link: `folder-share:${s.id}` });
    expect(await fs.foldersSharedWith(ben)).toMatchObject([{ id: s.id, folderName: "Project", ownerAddress: "ann@fs.test", unread: 1 }]);
    expect(await fs.sharedFolderIds(annMb)).toEqual([projectId]);
  });

  it("refuses people outside the organization, yourself, and unshareable folders", async () => {
    await expect(fs.shareFolder(annCtx, ann, projectId, { email: "olga@other.test" })).rejects.toThrow(/people in your organization/);
    await expect(fs.shareFolder(annCtx, ann, projectId, { email: "nobody@fs.test" })).rejects.toThrow(/people in your organization/);
    await expect(fs.shareFolder(annCtx, ann, projectId, { email: "ann@fs.test" })).rejects.toThrow(/your own folder/);
    await expect(fs.shareFolder(annCtx, ann, trashId, { email: "ben@fs.test" })).rejects.toThrow(/can't be shared/);
  });

  it("lets the recipient list, open and download only what is in that folder", async () => {
    const s = await fs.requireFolderShare(ben, benShare);
    const list = await fs.listSharedMessages(s, {});
    expect(list.items.map((i) => i.id)).toEqual([projMsg]);
    expect(list.items[0]).toMatchObject({ tagIds: [], assignedUserId: null });
    // Paging and search parameters are accepted; view and folder can't be changed.
    expect((await fs.listSharedMessages(s, { view: "all", folderId: inboxId } as never)).items.map((i) => i.id)).toEqual([projMsg]);
    expect((await fs.listSharedMessages(s, { q: "private" })).items).toEqual([]);
    const m = await fs.getSharedMessage(s, projMsg);
    expect(m).toMatchObject({ subject: "Project plan", deliveries: [], tagIds: [] });
    expect(m.isRead).toBe(false); // opening never marks it read for the owner
    await expect(fs.getSharedMessage(s, inboxMsg)).rejects.toThrow(/not found/i);
    expect((await fs.sharedAttachment(s, attId)).filename).toBe("plan.txt");
    const inboxAtt = await getDb().insert(schema.attachments).values({ mailboxId: annMb, messageId: inboxMsg, filename: "x.txt", contentType: "text/plain", sizeBytes: 1, blobKey: "none" }).returning();
    await expect(fs.sharedAttachment(s, inboxAtt[0]!.id)).rejects.toThrow(/not found/i);
  });

  it("keeps other people and other users' shares out", async () => {
    await expect(fs.requireFolderShare(cat, benShare)).rejects.toThrow(/not found/i);
    await expect(fs.requireFolderShare(outsider, benShare)).rejects.toThrow(/not found/i);
    await expect(fs.leaveFolderShare(cat, benShare)).rejects.toThrow(/not found/i);
    const catCtx = await requireMailbox(cat, (await getDb().query.mailboxAccess.findFirst({ where: eq(schema.mailboxAccess.userId, cat) }))!.mailboxId, "admin");
    await expect(fs.removeFolderShare(catCtx, cat, benShare)).rejects.toThrow(/not found/i);
  });

  it("enforces read < write < delete, and only touches messages in the folder", async () => {
    await expect(fs.sharedAction(ben, benShare, { ids: [projMsg], action: { op: "mark_read" } })).rejects.toThrow(/fewer permissions/);
    await fs.updateFolderShare(annCtx, ann, benShare, "write");
    expect((await fs.sharedAction(ben, benShare, { ids: [projMsg, inboxMsg], action: { op: "flag", flag: "important" } })).affected).toBe(1);
    expect((await getDb().query.messages.findFirst({ where: eq(schema.messages.id, inboxMsg) }))!.flag).toBe("none");
    await expect(fs.sharedAction(ben, benShare, { ids: [inboxMsg], action: { op: "mark_read" } })).rejects.toThrow(/not found/i);
    await expect(fs.sharedAction(ben, benShare, { ids: [projMsg], action: { op: "trash" } })).rejects.toThrow(/fewer permissions/);
    await expect(fs.sharedAction(ben, benShare, { ids: [projMsg], action: { op: "move", folderId: inboxId } })).rejects.toThrow();
    await fs.updateFolderShare(annCtx, ann, benShare, "delete");
    expect((await fs.sharedAction(ben, benShare, { ids: [projMsg], action: { op: "trash" } })).affected).toBe(1);
    expect((await getDb().query.messages.findFirst({ where: eq(schema.messages.id, projMsg) }))!.folderId).toBe(trashId);
    // Now in Trash, so out of reach of the share.
    await expect(fs.getSharedMessage(await fs.requireFolderShare(ben, benShare), projMsg)).rejects.toThrow(/not found/i);
  });

  it("ends access when the mailbox is disabled, the owner removes it, or the recipient leaves", async () => {
    await getDb().update(schema.mailboxes).set({ disabledAt: new Date() }).where(eq(schema.mailboxes.id, annMb));
    await expect(fs.requireFolderShare(ben, benShare)).rejects.toThrow(/not found/i);
    expect(await fs.foldersSharedWith(ben)).toEqual([]);
    await getDb().update(schema.mailboxes).set({ disabledAt: null }).where(eq(schema.mailboxes.id, annMb));

    await fs.removeFolderShare(annCtx, ann, benShare);
    await expect(fs.requireFolderShare(ben, benShare)).rejects.toThrow(/not found/i);

    const again = await fs.shareFolder(annCtx, ann, projectId, { email: "cat@fs.test" });
    await fs.leaveFolderShare(cat, again.id);
    expect(await fs.foldersSharedWith(cat)).toEqual([]);
  });
});
