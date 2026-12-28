import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, desc, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation, updateUser } from "@/server/admin/admin";
import * as d from "@/server/mail/delegation";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { senderProblem, SEND_SENDER_NO_ACCESS } from "@/server/mail/sender-active";
import { submitRaw } from "@/server/access/submission";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const out: { from: string; raw: string }[] = [];
let ann: string, ben: string, cat: string, olga: string, annMb: string, benMb: string, orgId: string;
let annCtx: MailboxContext, admin: Awaited<ReturnType<typeof adminContext>>;

const compose = (subject: string): ComposeInput => ({
  from: "ann@dlg.test", to: "client@far.example", cc: "", bcc: "", subject, html: "<p>hi</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false,
});
const sent = (subject: string) => out.find((o) => o.raw.includes(`Subject: ${subject}`))!;
const canOpen = (userId: string, cap: "read" | "write" | "send" = "read") => requireMailbox(userId, annMb, cap).then(() => true, () => false);
const lastNote = async (userId: string) => getDb().query.notifications.findFirst({ where: eq(schema.notifications.userId, userId), orderBy: desc(schema.notifications.createdAt) });
const ownMailbox = async (userId: string) => (await getDb().query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner")) }))!.mailboxId;

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(raw, env) { out.push({ from: env.from, raw: raw.toString() }); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Dlg", domain: "dlg.test", localPart: "ann", displayName: "Ann Lee", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id; orgId = r.org.id;
  admin = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  const join = async (local: string, name: string) => (await acceptInvitation((await createInvitation(admin, { displayName: name, localPart: local, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  ben = await join("ben", "Ben Ray");
  cat = await join("cat", "Cat Ng");
  olga = (await register({ orgName: "Other", domain: "other-dlg.test", localPart: "olga", displayName: "Olga", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" })).user.id;
  annMb = await ownMailbox(ann);
  benMb = await ownMailbox(ben);
  annCtx = await requireMailbox(ann, annMb, "admin");
});

describe("personal mailbox delegation", () => {
  it("lets the owner add a colleague read only; they see the mailbox, are notified, and it is audited", async () => {
    expect(await canOpen(ben)).toBe(false);
    await d.addDelegate(annCtx, ann, { address: "ben@dlg.test", read: "read" });
    expect(await canOpen(ben, "read")).toBe(true);
    expect(await canOpen(ben, "write")).toBe(false);
    expect((await listAccessibleMailboxes(ben)).map((m) => m.id)).toContain(annMb);
    expect(await lastNote(ben)).toMatchObject({ kind: "mailbox.delegation", title: "Ann Lee gave you access to their mailbox ann@dlg.test", link: `mailbox:${annMb}` });
    const log = await getDb().query.auditLogs.findFirst({ where: and(eq(schema.auditLogs.action, "user.delegate_add"), eq(schema.auditLogs.targetId, annMb)) });
    expect(log?.actorUserId).toBe(ann);
    expect((await d.listDelegates(annCtx)).delegates).toMatchObject([{ userId: ben, read: "read", send: "none", managedByAdmin: false }]);
    expect(await d.delegatedToMe(ben)).toMatchObject([{ mailboxId: annMb, live: true, read: "read", send: "none", ownerName: "Ann Lee" }]);
  });

  it("refuses outsiders, yourself, sending without organize, and delegates re-delegating", async () => {
    await expect(d.addDelegate(annCtx, ann, { address: "olga@other-dlg.test", read: "read" })).rejects.toThrow(d.DELEGATION_NOT_COLLEAGUE);
    await expect(d.addDelegate(annCtx, ann, { address: "ann@dlg.test", read: "read" })).rejects.toThrow(d.DELEGATION_SELF);
    await expect(d.addDelegate(annCtx, ann, { address: "cat@dlg.test", read: "read", send: "as" })).rejects.toThrow(d.DELEGATION_SEND_NEEDS_ORGANIZE);
    await expect(requireMailbox(ben, annMb, "admin")).rejects.toThrow();
    // Olga can't see Ann's mailbox, whatever she asks.
    expect(await canOpen(olga)).toBe(false);
  });

  it("sends on behalf of the owner: From the owner, Sender the delegate, the copy in the owner's Sent", async () => {
    await d.updateDelegate(annCtx, ann, ben, { read: "organize", send: "on_behalf" });
    expect(await canOpen(ben, "send")).toBe(true);
    const benCtx = await requireMailbox(ben, annMb, "send");
    const r = await sendMessage(benCtx, compose("Behalf"), { undoSeconds: 0, actorUserId: ben });
    await drainJobs();
    const m = sent("Behalf");
    expect(m.raw).toMatch(/^From: .*ann@dlg\.test/m);
    expect(m.raw).toMatch(/^Sender: .*Ben Ray.*ben@dlg\.test/m);
    const row = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, r.messageId) });
    const folder = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, row!.folderId) });
    expect(folder).toMatchObject({ mailboxId: annMb, kind: "sent" });
    expect(await lastNote(ben)).toMatchObject({ title: "Ann Lee changed your access to their mailbox ann@dlg.test" });
  });

  it("sends as the owner without a Sender header", async () => {
    await d.updateDelegate(annCtx, ann, ben, { read: "organize", send: "as" });
    await sendMessage(await requireMailbox(ben, annMb, "send"), compose("AsOwner"), { undoSeconds: 0, actorUserId: ben });
    await drainJobs();
    const m = sent("AsOwner");
    expect(m.raw).toMatch(/^From: .*ann@dlg\.test/m);
    expect(m.raw).not.toMatch(/^Sender:/m);
  });

  it("mail apps (SMTP submission): on behalf gets our Sender header, and a read-only delegate can't send", async () => {
    await d.updateDelegate(annCtx, ann, ben, { read: "organize", send: "on_behalf" });
    const benUser = { userId: ben, email: "ben@dlg.test", displayName: "Ben Ray", mailboxId: benMb, orgId };
    const raw = (subject: string, extra = "") => Buffer.from(`From: Ann Lee <ann@dlg.test>\r\n${extra}To: client@far.example\r\nSubject: ${subject}\r\n\r\nhello\r\n`);
    await submitRaw(benUser, "ann@dlg.test", ["client@far.example"], raw("SmtpBehalf", "Sender: ann@dlg.test\r\n"));
    await drainJobs();
    const m = sent("SmtpBehalf");
    expect(m.raw).toMatch(/^Sender: .*ben@dlg\.test/m);
    expect(m.raw.match(/^Sender:/gm)).toHaveLength(1);
    await d.updateDelegate(annCtx, ann, ben, { read: "organize", send: "none" });
    await expect(submitRaw(benUser, "ann@dlg.test", ["client@far.example"], raw("SmtpNoRight"))).rejects.toThrow(/can't send as/);
  });

  it("keeps access an administrator gave out of the owner's hands", async () => {
    await getDb().insert(schema.mailboxAccess).values({ mailboxId: annMb, userId: cat, permission: "read" });
    await expect(d.addDelegate(annCtx, ann, { address: "cat@dlg.test", read: "organize" })).rejects.toThrow(d.DELEGATION_ADMIN_GIVEN);
    await expect(d.updateDelegate(annCtx, ann, cat, { read: "organize", send: "none" })).rejects.toThrow(d.DELEGATION_ADMIN_GIVEN);
    await expect(d.removeDelegate(annCtx, ann, cat)).rejects.toThrow(d.DELEGATION_ADMIN_GIVEN);
    expect((await d.listDelegates(annCtx)).delegates.find((x) => x.userId === cat)).toMatchObject({ managedByAdmin: true });
    // Admin-given access is not affected by the delegation policy or listed as a delegation.
    expect((await d.listOrgDelegations(admin)).delegations.map((x) => x.userId)).not.toContain(cat);
    await getDb().delete(schema.mailboxAccess).where(and(eq(schema.mailboxAccess.mailboxId, annMb), eq(schema.mailboxAccess.userId, cat)));
  });

  it("pauses delegations while the organization doesn't allow them, and while the owner is suspended", async () => {
    await d.setDelegationAllowed(admin, { allowUsers: false });
    expect(await canOpen(ben)).toBe(false);
    expect((await listAccessibleMailboxes(ben)).map((m) => m.id)).not.toContain(annMb);
    await expect(d.addDelegate(annCtx, ann, { address: "cat@dlg.test", read: "read" })).rejects.toThrow(d.DELEGATION_OFF);
    expect(await d.delegatedToMe(ben)).toMatchObject([{ mailboxId: annMb, live: false }]);
    await d.setDelegationAllowed(admin, { allowUsers: true });
    expect(await canOpen(ben)).toBe(true);

    await d.updateDelegate(annCtx, ann, ben, { read: "organize", send: "as" });
    await d.addDelegate(annCtx, ann, { address: "cat@dlg.test", read: "read" });
    await getDb().update(schema.users).set({ status: "suspended" }).where(eq(schema.users.id, ann));
    expect(await canOpen(ben)).toBe(false);
    expect(await senderProblem(annMb, ben)).toBe(SEND_SENDER_NO_ACCESS);
    await getDb().update(schema.users).set({ status: "active" }).where(eq(schema.users.id, ann));
    expect(await canOpen(ben)).toBe(true);
    expect(await senderProblem(annMb, ben)).toBeNull();
  });

  it("a suspended delegate has no access", async () => {
    await updateUser(admin, cat, { status: "suspended" });
    expect(await canOpen(cat)).toBe(false);
    await updateUser(admin, cat, { status: "active" });
    expect(await canOpen(cat)).toBe(true);
  });

  it("removal takes effect at once (scheduled mail can no longer go out) and tells the delegate", async () => {
    await d.removeDelegate(annCtx, ann, ben);
    expect(await canOpen(ben)).toBe(false);
    expect(await senderProblem(annMb, ben)).toBe(SEND_SENDER_NO_ACCESS);
    expect(await lastNote(ben)).toMatchObject({ title: "Ann Lee removed your access to their mailbox ann@dlg.test", link: null });
    expect(await getDb().query.auditLogs.findFirst({ where: eq(schema.auditLogs.action, "user.delegate_remove") })).toBeTruthy();
  });

  it("administrators see and revoke delegations", async () => {
    const list = await d.listOrgDelegations(admin);
    expect(list.allowUsers).toBe(true);
    expect(list.delegations).toMatchObject([{ mailboxId: annMb, userId: cat, read: "read", send: "none", ownerName: "Ann Lee" }]);
    await d.adminRevokeDelegation(admin, annMb, cat);
    expect(await canOpen(cat)).toBe(false);
    expect(await lastNote(cat)).toMatchObject({ title: "An administrator removed your access to the mailbox ann@dlg.test" });
    await expect(d.adminRevokeDelegation(admin, annMb, cat)).rejects.toThrow(/not found/);
  });

  it("a delegate can give the access back", async () => {
    await d.addDelegate(annCtx, ann, { address: "ben@dlg.test", read: "read" });
    await d.leaveDelegation(ben, annMb);
    expect(await canOpen(ben)).toBe(false);
  });
});
