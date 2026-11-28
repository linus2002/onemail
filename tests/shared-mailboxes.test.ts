import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { addMembers, createShared, listShared, removeMember, setMemberAccess, sharedDetail, updateShared } from "@/server/admin/shared";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { ingestRaw } from "@/server/mail/ingest";
import { listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
const allMail = listQuerySchema.parse({ view: "all", conversation: false });
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ctx: Awaited<ReturnType<typeof adminContext>>;
let ann: string, ben: string, cy: string, domainId: string, sharedId: string;
const remote: { from: string; to: string[] }[] = [];

const inbound = (to: string, subject: string) => ingestRaw(
  Buffer.from(`From: customer@far.example\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@far>\r\n\r\nhelp please\r\n`),
  { mailFrom: "customer@far.example", rcptTo: [to] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
const compose = (from: string, over: Partial<ComposeInput>): ComposeInput => ({
  from, to: "", cc: "", bcc: "", subject: "", html: "<p>hi</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
async function invite(localPart: string, name: string) {
  const inv = await createInvitation(ctx, { displayName: name, localPart, domainId, role: "user" });
  return (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { remote.push(env); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Sh", domain: "sh.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ann = r.user.id;
  ctx = await adminContext(ann);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  ben = await invite("ben", "Ben Ito");
  cy = await invite("cy", "Cy Park");
});

describe("shared mailboxes", () => {
  it("creates one with members and refuses taken addresses or outsiders", async () => {
    const r = await createShared(ctx, { displayName: "Support", localPart: "support", domainId, members: [{ userId: ann, access: "delegate" }, { userId: ben, access: "read" }] });
    sharedId = r.id;
    expect(r.address).toBe("support@sh.test");
    await expect(createShared(ctx, { displayName: "X", localPart: "support", domainId })).rejects.toThrow(/already in use/);
    await expect(createShared(ctx, { displayName: "X", localPart: "ben", domainId })).rejects.toThrow(/already in use/);
    const other = await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: PW }, client);
    await expect(addMembers(ctx, sharedId, { userIds: [other.user.id], access: "read" })).rejects.toThrow(/active people in this organization/);
    expect((await listShared(ctx))[0]).toMatchObject({ address: "support@sh.test", members: 2, senders: 1, disabled: false });
  });

  it("receives one copy that every member sees, with unread counts and own mailbox first", async () => {
    const res = await inbound("support@sh.test", "Order 1234 is late");
    expect(res).toEqual([expect.objectContaining({ status: "delivered", mailboxId: sharedId })]);
    const mine = await listAccessibleMailboxes(ben);
    expect(mine.map((m) => [m.address, m.permission])).toEqual([["ben@sh.test", "owner"], ["support@sh.test", "read"]]);
    expect(mine[1]!.unread).toBe(1);
    const benOwn = mine[0]!.id;
    expect((await listMessages(benOwn, allMail)).items.some((i) => i.subject === "Order 1234 is late")).toBe(false);
    const ctxRead = await requireMailbox(ben, sharedId, "read");
    expect((await listMessages(ctxRead.mailboxId, allMail)).items.map((i) => i.subject)).toContain("Order 1234 is late");
  });

  it("enforces access levels: read can't organize or send; write can organize but not send", async () => {
    await expect(requireMailbox(ben, sharedId, "write")).rejects.toThrow(/permission/);
    await expect(requireMailbox(ben, sharedId, "send")).rejects.toThrow(/permission/);
    await expect(requireMailbox(cy, sharedId, "read")).rejects.toThrow(/not found/); // not a member: same answer as a missing mailbox
    await setMemberAccess(ctx, sharedId, ben, { access: "write" });
    await expect(requireMailbox(ben, sharedId, "write")).resolves.toBeTruthy();
    await expect(requireMailbox(ben, sharedId, "send")).rejects.toThrow(/permission/); // filters/vacation changes need send too
  });

  it("lets senders send as the shared address, with the Sent copy in the shared mailbox", async () => {
    const sctx = await requireMailbox(ann, sharedId, "send");
    await sendMessage(sctx, compose("support@sh.test", { to: "customer@far.example", subject: "Re: Order 1234 is late" }), { undoSeconds: 0 });
    await drainJobs();
    expect(remote.at(-1)).toMatchObject({ from: "support@sh.test", to: ["customer@far.example"] });
    const sentFolder = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, sharedId), eq(schema.folders.kind, "sent")) });
    const sent = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.folderId, sentFolder!.id), eq(schema.messages.subject, "Re: Order 1234 is late")) });
    expect(sent?.fromAddress).toBe("support@sh.test");
    // A sender can't use the shared mailbox to send as someone else.
    await expect(sendMessage(sctx, compose("ann@sh.test", { to: "x@far.example", subject: "spoof" }), { undoSeconds: 0 })).rejects.toThrow();
  });

  it("removing a member ends access at once", async () => {
    await removeMember(ctx, sharedId, ben);
    await expect(requireMailbox(ben, sharedId, "read")).rejects.toThrow(/not found/);
    expect((await listAccessibleMailboxes(ben)).map((m) => m.address)).toEqual(["ben@sh.test"]);
    await expect(removeMember(ctx, sharedId, ben)).rejects.toThrow(/not found/);
    expect((await sharedDetail(ctx, sharedId)).members.map((m) => m.email)).toEqual(["ann@sh.test"]);
  });

  it("turning it off stops mail and hides it; turning it on restores both, with mail kept", async () => {
    await expect(updateShared(ctx, sharedId, { quotaGb: 0.1 })).resolves.toBeUndefined();
    await getDb().update(schema.mailboxes).set({ usedBytes: 200 * 1024 ** 2 }).where(eq(schema.mailboxes.id, sharedId));
    await expect(updateShared(ctx, sharedId, { quotaGb: 0.1 })).rejects.toThrow(/lower than the space already used/);
    await updateShared(ctx, sharedId, { disabled: true });
    expect((await inbound("support@sh.test", "While off"))[0]!.status).toBe("unknown");
    expect((await listAccessibleMailboxes(ann)).map((m) => m.address)).toEqual(["ann@sh.test"]);
    await expect(requireMailbox(ann, sharedId, "read")).rejects.toThrow(/not found/);
    await updateShared(ctx, sharedId, { disabled: false });
    expect((await listAccessibleMailboxes(ann)).map((m) => m.address)).toContain("support@sh.test");
    const actx = await requireMailbox(ann, sharedId, "read");
    expect((await listMessages(actx.mailboxId, allMail)).items.length).toBeGreaterThan(0);
    const logged = await getDb().select({ action: schema.auditLogs.action }).from(schema.auditLogs).where(eq(schema.auditLogs.targetId, sharedId));
    expect(logged.map((l) => l.action)).toEqual(expect.arrayContaining(["admin.shared.create", "admin.shared.member_access", "admin.shared.member_remove", "admin.shared.disable", "admin.shared.enable"]));
  });
});
