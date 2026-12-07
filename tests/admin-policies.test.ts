import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import {
  addListEntry, assignPolicy, createPolicy, deletePolicy, deleteQuarantined, listPolicies, listQuarantine, makeDefaultPolicy,
  policyDetail, releaseQuarantined, removeListEntry, spamOverview, updatePolicy, updateSpamSettings,
} from "@/server/admin/policies";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { handlers } from "@/server/jobs/handlers";
import { getDb, getPool, schema } from "@/server/db";
import { blobStore } from "@/server/platform/storage";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
type Person = { userId: string; mailboxId: string; ctx: MailboxContext };
let ctx: Awaited<ReturnType<typeof adminContext>>;
let domainId: string;
let ann: Person, ben: Person;
let defaultPolicyId: string;

const compose = (c: MailboxContext, over: Partial<ComposeInput>): ComposeInput => ({
  from: c.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
const folderSubjects = async (mailboxId: string, kind: "inbox" | "spam" = "inbox") => {
  const f = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.kind, kind)) });
  return (await getDb().select({ s: schema.messages.subject }).from(schema.messages).where(eq(schema.messages.folderId, f!.id))).map((r) => r.s);
};
const raw = (from: string, to: string, subject: string, attachment?: string) => Buffer.from(attachment
  ? `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\nDate: ${new Date().toUTCString()}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b1"\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\nsee attached\r\n--b1\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="${attachment}"\r\nContent-Transfer-Encoding: base64\r\n\r\nTVo=\r\n--b1--\r\n`
  : `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\nDate: ${new Date().toUTCString()}\r\n\r\nbody\r\n`);
const inbound = (from: string, to: string, subject: string, o: { auth?: Record<string, string>; ip?: string; attachment?: string } = {}) =>
  ingestRaw(raw(from, to, subject, o.attachment), { mailFrom: from, rcptTo: [to], remoteIp: o.ip ?? "203.0.113.9" }, { authenticator: async () => o.auth ?? {} });

async function person(userId: string): Promise<Person> {
  const mb = (await listAccessibleMailboxes(userId))[0]!;
  return { userId, mailboxId: mb.id, ctx: await requireMailbox(userId, mb.id, "send") };
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Acme", domain: "acme.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ctx = await adminContext(r.user.id);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  ann = await person(r.user.id);
  const inv = await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" });
  ben = await person((await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id);
  defaultPolicyId = (await listPolicies(ctx)).find((p) => p.isDefault)!.id;
});

describe("spam control", () => {
  it("blocks senders by domain (and subdomains) and by IP address", async () => {
    const entry = await addListEntry(ctx, { list: "block", value: "@spammy.example" });
    expect(entry.kind).toBe("domain");
    expect((await inbound("a@spammy.example", "ann@acme.test", "Blocked 1"))[0]!.status).toBe("rejected");
    expect((await inbound("a@mail.spammy.example", "ann@acme.test", "Blocked 2"))[0]!.status).toBe("rejected");
    await addListEntry(ctx, { list: "block", value: "198.51.100.7" });
    expect((await inbound("ok@fine.example", "ann@acme.test", "Bad IP", { ip: "::ffff:198.51.100.7" }))[0]!.status).toBe("rejected");
    await expect(addListEntry(ctx, { list: "allow", value: "spammy.example" })).rejects.toThrow(/already on the blocked list/);
    await expect(addListEntry(ctx, { list: "allow", value: "not a domain" })).rejects.toThrow(/email address, a domain/);
    await removeListEntry(ctx, entry.id);
    expect((await inbound("a@spammy.example", "ann@acme.test", "Unblocked"))[0]!.status).toBe("delivered");
  });

  it("allowed senders skip spam filtering", async () => {
    const spammy = { auth: { spf: "fail", dmarc: "fail" } };
    expect((await inbound("news@partner.example", "ann@acme.test", "Partner news", spammy))[0]!.status).toBe("spam");
    await addListEntry(ctx, { list: "allow", value: "partner.example" });
    expect((await inbound("news@partner.example", "ann@acme.test", "Partner news 2", spammy))[0]!.status).toBe("delivered");
  });

  it("applies authentication-failure actions and quarantines for admin review", async () => {
    await updateSpamSettings(ctx, { dmarcFail: "quarantine" });
    const r = await inbound("ceo@forged.example", "ben@acme.test", "Urgent wire", { auth: { dmarc: "fail" } });
    expect(r[0]!.status).toBe("quarantined");
    expect(await folderSubjects(ben.mailboxId)).not.toContain("Urgent wire");
    expect((await spamOverview(ctx)).quarantined).toBe(1);
    const [q] = await listQuarantine(ctx);
    expect(q).toMatchObject({ fromAddress: "ceo@forged.example", recipient: "ben@acme.test", subject: "Urgent wire" });
    expect(q!.reason).toMatch(/DMARC/);

    expect((await releaseQuarantined(ctx, q!.id, { allowSender: true })).status).toBe("delivered");
    expect(await folderSubjects(ben.mailboxId)).toContain("Urgent wire");
    await expect(releaseQuarantined(ctx, q!.id)).rejects.toThrow(/not found/);
    expect((await spamOverview(ctx)).lists.some((l) => l.list === "allow" && l.value === "ceo@forged.example")).toBe(true);

    await inbound("x@other-forged.example", "ben@acme.test", "Second", { auth: { dmarc: "fail" } });
    const [q2] = await listQuarantine(ctx);
    await deleteQuarantined(ctx, q2!.id);
    expect(await listQuarantine(ctx)).toHaveLength(0);

    await updateSpamSettings(ctx, { spfFail: "reject" });
    expect((await inbound("x@spf.example", "ben@acme.test", "SPF", { auth: { spf: "fail" } }))[0]!.status).toBe("rejected");
  });

  it("follows the sender domain's DMARC policy by default", async () => {
    const other = await register({ orgName: "Dmarc Co", domain: "dmarc.test", localPart: "dee", displayName: "Dee", password: PW }, client);
    const send = (subject: string, dmarcPolicy: string) => ingestRaw(raw("ceo@bank.example", "dee@dmarc.test", subject), { mailFrom: "ceo@bank.example", rcptTo: ["dee@dmarc.test"] },
      { authenticator: async () => ({ dmarc: "fail", dmarcPolicy, dmarcDomain: "bank.example" }) });
    const dee = (await listAccessibleMailboxes(other.user.id))[0]!.id;

    const [rejected] = await send("Forged reject", "reject");
    expect(rejected).toMatchObject({ status: "rejected", reason: "550 5.7.1 Unauthenticated email from bank.example is not accepted due to the domain's DMARC policy" });
    expect((await send("Forged quarantine", "quarantine"))[0]!.status).toBe("spam");
    expect(await folderSubjects(dee, "spam")).toContain("Forged quarantine");
    expect((await send("Monitoring only", "none"))[0]!.status).toBe("delivered");
    expect(await folderSubjects(dee)).toContain("Monitoring only");
    const stored = await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Monitoring only") });
    expect(stored!.authResults).toMatchObject({ dmarc: "fail", dmarcPolicy: "none" });

    // An explicitly saved organization choice wins over the sender's policy.
    await updateSpamSettings(await adminContext(other.user.id), { dmarcFail: "score" });
    expect((await send("Scored only", "reject"))[0]!.status).toBe("delivered");
  });

  it("uses the organization's sensitivity and high-score action", async () => {
    await updateSpamSettings(ctx, { spfFail: "score", dmarcFail: "score", threshold: 2, highScore: 6, highScoreAction: "reject" });
    expect((await inbound("a@soft.example", "ann@acme.test", "Soft", { auth: { spf: "fail" } }))[0]!.status).toBe("spam"); // 3 ≥ 2
    expect((await inbound("a@hard.example", "ann@acme.test", "Hard", { auth: { spf: "fail", dmarc: "fail" } }))[0]!.status).toBe("rejected"); // 7 ≥ 6
    await expect(updateSpamSettings(ctx, { threshold: 8, highScore: 6 })).rejects.toThrow(/above the spam level/);
    await updateSpamSettings(ctx, { threshold: 5, highScore: 15, highScoreAction: "spam" });
  });

  it("keeps spam control separate per organization", async () => {
    const other = await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: PW }, client);
    const r = await ingestRaw(raw("a@spf.example", "zed@other.test", "Elsewhere"), { mailFrom: "a@spf.example", rcptTo: ["zed@other.test"] }, { authenticator: async () => ({}) });
    expect(r[0]!.status).toBe("delivered");
    expect((await spamOverview(await adminContext(other.user.id))).lists).toHaveLength(0);
  });
});

describe("mail policies", () => {
  beforeEach(async () => {
    await getPool().query("update mailboxes set policy_id = null");
    await getPool().query("delete from mail_policies where not is_default");
    await updatePolicy(ctx, defaultPolicyId, { rules: {} });
  });

  it("restricts who users can send to", async () => {
    await updatePolicy(ctx, defaultPolicyId, { rules: { sending: { scope: "org" } } });
    await expect(sendMessage(ann.ctx, compose(ann.ctx, { to: "someone@far.example", subject: "Out" }), { undoSeconds: 0 })).rejects.toThrow(/does not allow sending to someone@far.example/);
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "ben@acme.test", subject: "Inside" }), { undoSeconds: 0 });
    await drainJobs();
    expect(await folderSubjects(ben.mailboxId)).toContain("Inside");
    await updatePolicy(ctx, defaultPolicyId, { rules: { sending: { scope: "domains", domains: ["partner.example"] } } });
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "x@eu.partner.example", subject: "Partner" }), { undoSeconds: 0 });
    await expect(sendMessage(ann.ctx, compose(ann.ctx, { to: "x@far.example" }), { undoSeconds: 0 })).rejects.toThrow(/does not allow/);
  });

  it("limits recipients per message and messages per hour", async () => {
    await updatePolicy(ctx, defaultPolicyId, { rules: { maxRecipients: 2, hourlyLimit: 2 } });
    await expect(sendMessage(ann.ctx, compose(ann.ctx, { to: "a@x.example, b@x.example, c@x.example" }), { undoSeconds: 0 })).rejects.toThrow(/at most 2 recipients/);
    await getPool().query("update messages set sent_at = now() - interval '2 hours', received_at = now() - interval '2 hours' where direction = 'outbound'");
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "ben@acme.test", subject: "1" }), { undoSeconds: 0 });
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "ben@acme.test", subject: "2" }), { undoSeconds: 0 });
    await expect(sendMessage(ann.ctx, compose(ann.ctx, { to: "ben@acme.test", subject: "3" }), { undoSeconds: 0 })).rejects.toThrow(/2 messages per hour/);
  });

  it("blocks file types and large attachments in both directions", async () => {
    await updatePolicy(ctx, defaultPolicyId, { rules: { blockedExtensions: [".EXE", "js"], maxAttachmentMb: 1 } });
    const r = await inbound("vendor@far.example", "ann@acme.test", "Invoice", { attachment: "invoice.pdf.exe" });
    expect(r[0]).toMatchObject({ status: "rejected", reason: expect.stringMatching(/invoice\.pdf\.exe/) });
    expect((await inbound("vendor@far.example", "ann@acme.test", "Real invoice", { attachment: "invoice.pdf" }))[0]!.status).toBe("delivered");

    const [exe, big] = await getDb().insert(schema.attachments).values([
      { mailboxId: ann.mailboxId, filename: "setup.exe", contentType: "application/octet-stream", sizeBytes: 10, blobKey: "k1" },
      { mailboxId: ann.mailboxId, filename: "video.mp4", contentType: "video/mp4", sizeBytes: 2 * 1024 * 1024, blobKey: "k2" },
    ]).returning();
    await expect(sendMessage(ann.ctx, compose(ann.ctx, { to: "ben@acme.test", attachmentIds: [exe!.id] }), { undoSeconds: 0 })).rejects.toThrow(/setup\.exe/);
    await expect(sendMessage(ann.ctx, compose(ann.ctx, { to: "ben@acme.test", attachmentIds: [big!.id] }), { undoSeconds: 0 })).rejects.toThrow(/at most 1 MB/);
  });

  it("restricts who users can receive from, without trusting forged internal senders", async () => {
    await updatePolicy(ctx, defaultPolicyId, { rules: { receiving: { scope: "org" } } });
    expect((await inbound("stranger@far.example", "ann@acme.test", "Hello"))[0]).toMatchObject({ status: "rejected" });
    expect((await inbound("ben@acme.test", "ann@acme.test", "Forged"))[0]!.status).toBe("rejected");
    await sendMessage(ben.ctx, compose(ben.ctx, { to: "ann@acme.test", subject: "From Ben" }), { undoSeconds: 0 });
    await drainJobs();
    expect(await folderSubjects(ann.mailboxId)).toContain("From Ben");
  });

  it("bounces local mail the recipient's policy refuses", async () => {
    const strict = await createPolicy(ctx, { name: "Interns", rules: { blockedExtensions: ["zip"] } });
    await assignPolicy(ctx, strict.id, [ben.mailboxId]);
    const { key } = await blobStore().put(Buffer.from("PK zip bytes"));
    const [zip] = await getDb().insert(schema.attachments).values([{ mailboxId: ann.mailboxId, filename: "files.zip", contentType: "application/zip", sizeBytes: 12, blobKey: key }]).returning();
    // Ann's own (default) policy allows zip, but Ben's policy refuses it on arrival.
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "ben@acme.test", subject: "Zip for Ben", attachmentIds: [zip!.id] }), { undoSeconds: 0 });
    await drainJobs();
    expect(await folderSubjects(ben.mailboxId)).not.toContain("Zip for Ben");
    const bounced = await getPool().query("select remote_response from deliveries where recipient = 'ben@acme.test' and state = 'bounced'");
    expect(bounced.rows[0]?.remote_response).toMatch(/files.zip/);
    expect((await folderSubjects(ann.mailboxId)).some((s) => /undeliver|failure|returned/i.test(s))).toBe(true);
  });

  it("assigns policies to chosen users, switches the default and falls back on delete", async () => {
    const strict = await createPolicy(ctx, { name: "Contractors", description: "Internal mail only" });
    await expect(createPolicy(ctx, { name: "contractors" })).rejects.toThrow(/already exists/);
    await updatePolicy(ctx, strict.id, { rules: { sending: { scope: "org" } } });
    await assignPolicy(ctx, strict.id, [ben.mailboxId]);
    expect((await policyDetail(ctx, strict.id)).users.map((u) => u.address)).toEqual(["ben@acme.test"]);
    expect((await policyDetail(ctx, defaultPolicyId)).users.map((u) => u.address)).toEqual(["ann@acme.test"]);
    await expect(sendMessage(ben.ctx, compose(ben.ctx, { to: "x@far.example" }), { undoSeconds: 0 })).rejects.toThrow(/does not allow/);
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "x@far.example", subject: "Allowed for Ann" }), { undoSeconds: 0 });

    await expect(deletePolicy(ctx, defaultPolicyId)).rejects.toThrow(/cannot be deleted/);
    await makeDefaultPolicy(ctx, strict.id);
    await expect(sendMessage(ann.ctx, compose(ann.ctx, { to: "x@far.example" }), { undoSeconds: 0 })).rejects.toThrow(/does not allow/);
    await makeDefaultPolicy(ctx, defaultPolicyId);
    await assignPolicy(ctx, strict.id, [ben.mailboxId]);
    await deletePolicy(ctx, strict.id);
    await sendMessage(ben.ctx, compose(ben.ctx, { to: "x@far.example", subject: "Back to default" }), { undoSeconds: 0 });

    const other = await register({ orgName: "Third", domain: "third.test", localPart: "tia", displayName: "Tia", password: PW }, client);
    await expect(assignPolicy(ctx, defaultPolicyId, [other.mailbox.id])).rejects.toThrow(/this organization/);
    await expect(policyDetail(await adminContext(other.user.id), defaultPolicyId)).rejects.toThrow(/not found/);
  });

  it("can stop automatic forwarding to external addresses", async () => {
    await inbound("client@far.example", "ann@acme.test", "Forward me");
    const msg = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ann.mailboxId), eq(schema.messages.subject, "Forward me")) });
    const forwarded = async () => (await getPool().query("select count(*)::int n from deliveries d join messages m on m.id = d.message_id where m.mailbox_id = $1 and d.recipient = 'me@home.example'", [ann.mailboxId])).rows[0].n;
    await updatePolicy(ctx, defaultPolicyId, { rules: { externalForwarding: false } });
    await handlers["mail.forward"]!({ mailboxId: ann.mailboxId, messageId: msg!.id, to: "me@home.example" }, { attempt: 1 } as never);
    expect(await forwarded()).toBe(0);
    await updatePolicy(ctx, defaultPolicyId, { rules: { externalForwarding: true } });
    // Allowed by policy, but filters forward outside the organization only to addresses the owner confirmed.
    await handlers["mail.forward"]!({ mailboxId: ann.mailboxId, messageId: msg!.id, to: "me@home.example" }, { attempt: 1 } as never);
    expect(await forwarded()).toBe(0);
    await getDb().insert(schema.forwardingAddresses).values({ mailboxId: ann.mailboxId, address: "me@home.example", verifiedAt: new Date() });
    await handlers["mail.forward"]!({ mailboxId: ann.mailboxId, messageId: msg!.id, to: "me@home.example" }, { attempt: 1 } as never);
    expect(await forwarded()).toBe(1);
  });
});
