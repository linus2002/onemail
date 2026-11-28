import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation, updateUser } from "@/server/admin/admin";
import { addAlias, addMembers, createGroup, groupDetail, removeAlias } from "@/server/admin/groups";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { ingestRaw, resolveRecipient } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
type Person = { userId: string; mailboxId: string; ctx: MailboxContext };
let ctx: Awaited<ReturnType<typeof adminContext>>;
let domainId: string;
let ann: Person, ben: Person, cat: Person;

const compose = (c: MailboxContext, over: Partial<ComposeInput>): ComposeInput => ({
  from: c.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
const inboxSubjects = async (mailboxId: string) => {
  const inbox = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.kind, "inbox")) });
  return (await getDb().select({ s: schema.messages.subject }).from(schema.messages).where(eq(schema.messages.folderId, inbox!.id))).map((r) => r.s);
};
const raw = (from: string, to: string, subject: string) => Buffer.from(`From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nbody\r\n`);

async function person(userId: string): Promise<Person> {
  const mb = (await listAccessibleMailboxes(userId))[0]!;
  return { userId, mailboxId: mb.id, ctx: await requireMailbox(userId, mb.id, "send") };
}
async function invite(local: string, name: string) {
  const inv = await createInvitation(ctx, { displayName: name, localPart: local, domainId, role: "user" });
  const { user } = await acceptInvitation(inv.url.split("/").pop()!, { password: PW });
  return person(user.id);
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Team", domain: "team.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ctx = await adminContext(r.user.id);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  ann = await person(r.user.id);
  ben = await invite("ben", "Ben Ito");
  cat = await invite("cat", "Cat Roy");
});

describe("email aliases", () => {
  it("adds an alias that receives mail and can be used as From", async () => {
    expect((await addAlias(ctx, ben.userId, { localPart: "sales", domainId })).address).toBe("sales@team.test");
    await ingestRaw(raw("client@far.example", "sales@team.test", "Quote request"), { mailFrom: "client@far.example", rcptTo: ["sales@team.test"] }, { authenticator: async () => ({}) });
    expect(await inboxSubjects(ben.mailboxId)).toContain("Quote request");
    expect((await listAccessibleMailboxes(ben.userId))[0]!.aliases).toEqual(["sales@team.test"]);
    await sendMessage(ben.ctx, compose(ben.ctx, { from: "sales@team.test", to: "ann@team.test", subject: "From the alias" }), { undoSeconds: 0 });
    await drainJobs();
    const got = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ann.mailboxId), eq(schema.messages.subject, "From the alias")) });
    expect(got?.fromAddress).toBe("sales@team.test");
  });

  it("refuses addresses already in use and removes aliases", async () => {
    await expect(addAlias(ctx, cat.userId, { localPart: "sales", domainId })).rejects.toThrow(/already in use/);
    await expect(addAlias(ctx, cat.userId, { localPart: "ben", domainId })).rejects.toThrow(/already in use/);
    await removeAlias(ctx, ben.userId, "sales@team.test");
    expect(await resolveRecipient("sales@team.test")).toBeNull();
  });
});

describe("groups", () => {
  let groupId: string;

  it("creates a group whose address delivers to every member once", async () => {
    const g = await createGroup(ctx, { name: "Support", localPart: "support", domainId, access: "org" }, [ben.mailboxId, cat.mailboxId]);
    groupId = g.id;
    await expect(createGroup(ctx, { name: "Dup", localPart: "support", domainId })).rejects.toThrow(/already in use/);
    await expect(addAlias(ctx, cat.userId, { localPart: "support", domainId })).rejects.toThrow(/already in use/);
    // Group and a member in the same message: the member gets one copy.
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "support@team.test", cc: "ben@team.test", subject: "Ticket 42" }), { undoSeconds: 0 });
    await drainJobs();
    expect((await inboxSubjects(ben.mailboxId)).filter((s) => s === "Ticket 42")).toHaveLength(1);
    expect(await inboxSubjects(cat.mailboxId)).toContain("Ticket 42");
  });

  it("enforces who can send: outsiders and spoofed internal senders are refused", async () => {
    const outside = await ingestRaw(raw("someone@far.example", "support@team.test", "Spam"), { mailFrom: "someone@far.example", rcptTo: ["support@team.test"] }, { authenticator: async () => ({}) });
    expect(outside[0]!.status).toBe("rejected");
    const spoof = await ingestRaw(raw("ann@team.test", "support@team.test", "Spoof"), { mailFrom: "ann@team.test", rcptTo: ["support@team.test"] }, { authenticator: async () => ({}) });
    expect(spoof[0]!.status).toBe("rejected");

    await getDb().update(schema.mailGroups).set({ access: "public" }).where(eq(schema.mailGroups.id, groupId));
    const pub = await ingestRaw(raw("someone@far.example", "support@team.test", "Public question"), { mailFrom: "someone@far.example", rcptTo: ["support@team.test"] }, { authenticator: async () => ({}) });
    expect(pub.every((r) => r.status === "delivered")).toBe(true);
  });

  it("members-only groups bounce a non-member's message back to them", async () => {
    await getDb().update(schema.mailGroups).set({ access: "members" }).where(eq(schema.mailGroups.id, groupId));
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "support@team.test", subject: "Not a member" }), { undoSeconds: 0 });
    await drainJobs();
    expect(await inboxSubjects(cat.mailboxId)).not.toContain("Not a member");
    expect((await inboxSubjects(ann.mailboxId)).some((s) => /undeliver|failure|returned/i.test(s))).toBe(true);

    await sendMessage(ben.ctx, compose(ben.ctx, { to: "support@team.test", subject: "From a member" }), { undoSeconds: 0 });
    await drainJobs();
    expect(await inboxSubjects(cat.mailboxId)).toContain("From a member");
  });

  it("moderator-only groups accept moderators only", async () => {
    await getDb().update(schema.mailGroups).set({ access: "moderators" }).where(eq(schema.mailGroups.id, groupId));
    await addMembers(ctx, groupId, [ann.mailboxId], "moderator");
    await sendMessage(ben.ctx, compose(ben.ctx, { to: "support@team.test", subject: "Member post" }), { undoSeconds: 0 });
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "support@team.test", subject: "Moderator post" }), { undoSeconds: 0 });
    await drainJobs();
    const cats = await inboxSubjects(cat.mailboxId);
    expect(cats).toContain("Moderator post");
    expect(cats).not.toContain("Member post");
  });

  it("skips disabled mailboxes and keeps groups inside their organization", async () => {
    await updateUser(ctx, cat.userId, { status: "suspended" }); // suspended users still receive mail
    const other = await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: PW }, client);
    await expect(addMembers(ctx, groupId, [other.mailbox.id], "member")).rejects.toThrow(/this organization/);
    await expect(groupDetail(await adminContext(other.user.id), groupId)).rejects.toThrow(/not found/);
    await getDb().update(schema.mailboxes).set({ disabledAt: new Date() }).where(eq(schema.mailboxes.id, cat.mailboxId));
    expect((await resolveRecipient("support@team.test"))!.mailboxIds.sort()).toEqual([ann.mailboxId, ben.mailboxId].sort());
  });
});
