import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register, login, completeMfa, resolveSession, beginTotpSetup, confirmTotpSetup } from "@/server/auth/service";
import { requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { sendMessage, cancelSend, prepareReply, saveDraft, type ComposeInput } from "@/server/mail/compose-service";
import { applyAction, createFolder, createTag, getMessage, listFolders, listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport, type Transport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";
import { totp } from "@/server/security/crypto";
import { eq } from "drizzle-orm";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let alice: { userId: string; ctx: MailboxContext };
let bob: { userId: string; ctx: MailboxContext };

const sent: { to: string[]; raw: Buffer }[] = [];
let rejectNext: string | null = null;
const fakeTransport: Transport = {
  async send(raw, envelope) {
    sent.push({ to: envelope.to, raw });
    if (rejectNext) {
      const r = rejectNext;
      rejectNext = null;
      return { accepted: [], rejected: envelope.to.map((address) => ({ address, response: r, permanent: true })) };
    }
    return { accepted: envelope.to, rejected: [] };
  },
};

const compose = (ctx: MailboxContext, over: Partial<ComposeInput>): ComposeInput => ({
  from: ctx.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});

async function folderId(ctx: MailboxContext, kind: string) {
  return (await listFolders(ctx.mailboxId)).find((f) => f.kind === kind)!.id;
}
async function list(ctx: MailboxContext, kind: string, extra: Record<string, unknown> = {}) {
  return (await listMessages(ctx.mailboxId, listQuerySchema.parse({ folderId: await folderId(ctx, kind), conversation: false, ...extra }))).items;
}

beforeAll(async () => {
  await resetDb();
  setTransport(fakeTransport);
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice A", password: PW }, client);
  const b = await register({ orgName: "Globex", domain: "globex.test", localPart: "bob", displayName: "Bob B", password: PW }, client);
  await verifyDomains(); // the organizations mail each other
  alice = { userId: a.user.id, ctx: await requireMailbox(a.user.id, a.mailbox.id, "send") };
  bob = { userId: b.user.id, ctx: await requireMailbox(b.user.id, b.mailbox.id, "send") };
});

describe("authentication", () => {
  it("logs in, rejects bad passwords and throttles brute force", async () => {
    const ok = await login("ALICE@acme.test", PW, client);
    expect(ok.status).toBe("ok");
    expect((await resolveSession(ok.token))?.email).toBe("alice@acme.test");
    await expect(login("alice@acme.test", "nope-nope-nope", client)).rejects.toThrow(/Incorrect/);
    for (let i = 0; i < 8; i++) await login("ghost@acme.test", "x", client).catch(() => undefined);
    await expect(login("ghost@acme.test", "x", client)).rejects.toThrow(/Too many/);
  });
  it("requires TOTP once enabled; pending sessions are not valid", async () => {
    const { secret } = await beginTotpSetup(bob.userId);
    await confirmTotpSetup(bob.userId, totp(secret));
    const r = await login("bob@globex.test", PW, client);
    expect(r.status).toBe("mfa_required");
    expect(await resolveSession(r.token)).toBeNull();
    await expect(completeMfa(r.token, "000000")).rejects.toThrow();
    const signedIn = await completeMfa(r.token, totp(secret));
    expect((await resolveSession(signedIn))?.userId).toBe(bob.userId);
    expect(await resolveSession(r.token)).toBeNull(); // the token that waited for two-factor was replaced
  });
  it("isolates tenants: a user cannot open another org's mailbox", async () => {
    await expect(requireMailbox(bob.userId, alice.ctx.mailboxId, "read")).rejects.toThrow(/not found/);
  });
});

describe("send, receive, reply threading", () => {
  it("delivers locally between hosted mailboxes and files a Sent copy", async () => {
    const r = await sendMessage(alice.ctx, compose(alice.ctx, { to: "Bob <bob@globex.test>", subject: "Project kickoff", html: "<p>Agenda attached</p>" }), { undoSeconds: 0 });
    await drainJobs();
    const inbox = await list(bob.ctx, "inbox");
    expect(inbox.map((m) => m.subject)).toContain("Project kickoff");
    const sentItems = await list(alice.ctx, "sent");
    expect(sentItems[0]?.id).toBe(r.messageId);
    const detail = await getMessage(alice.ctx.mailboxId, r.messageId);
    expect(detail.deliveries).toEqual([{ recipient: "bob@globex.test", state: "sent", lastError: null }]);
  });

  it("threads replies into the original conversation on both sides", async () => {
    const original = (await list(bob.ctx, "inbox")).find((m) => m.subject === "Project kickoff")!;
    const pre = await prepareReply(bob.ctx, original.id, "reply");
    expect(pre.to).toContain("alice@acme.test");
    expect(pre.subject).toBe("Re: Project kickoff");
    await sendMessage(bob.ctx, compose(bob.ctx, { to: pre.to, subject: pre.subject, html: `<p>Sounds good</p>${pre.html}`, inReplyToMessageId: pre.inReplyToMessageId, replyMode: "reply" }), { undoSeconds: 0 });
    await drainJobs();
    const aliceSent = (await list(alice.ctx, "sent")).find((m) => m.subject === "Project kickoff")!;
    const aliceInbox = (await list(alice.ctx, "inbox")).find((m) => m.subject === "Re: Project kickoff")!;
    expect(aliceInbox.conversationId).toBe(aliceSent.conversationId);
    expect((await getMessage(bob.ctx.mailboxId, original.id)).isAnswered).toBe(true);
    const grouped = await listMessages(alice.ctx.mailboxId, listQuerySchema.parse({ view: "all", conversation: true }));
    expect(grouped.items.find((i) => i.conversationId === aliceSent.conversationId)?.threadCount).toBe(2);
  });

  it("undo send returns the message to Drafts without delivering", async () => {
    const before = (await list(bob.ctx, "inbox")).length;
    const r = await sendMessage(alice.ctx, compose(alice.ctx, { to: "bob@globex.test", subject: "Oops" }), { undoSeconds: 10 });
    expect((await list(alice.ctx, "outbox")).map((m) => m.id)).toContain(r.messageId);
    await cancelSend(alice.ctx, r.messageId);
    await drainJobs();
    expect((await list(alice.ctx, "drafts")).map((m) => m.id)).toContain(r.messageId);
    expect((await list(bob.ctx, "inbox")).length).toBe(before);
  });

  it("rejects sending as an address the user does not own and header injection", async () => {
    await expect(sendMessage(alice.ctx, compose(alice.ctx, { from: "ceo@globex.test", to: "bob@globex.test" }), { undoSeconds: 0 })).rejects.toThrow(/not allowed/);
    await expect(saveDraft(alice.ctx, compose(alice.ctx, { subject: "hi\r\nBcc: x@y.z" }))).rejects.toThrow(/Invalid characters/);
  });
});

describe("rules, tags, search, actions", () => {
  it("runs incoming filters: move to folder + tag, recording history", async () => {
    const folder = await createFolder(bob.ctx.mailboxId, "Invoices", null);
    const tag = await createTag(bob.ctx.mailboxId, { name: "Finance", color: "#188038" });
    const [f] = await getDb().insert(schema.filters).values({
      mailboxId: bob.ctx.mailboxId, direction: "incoming", name: "Invoices", match: "all",
      conditions: [{ field: "subject", op: "contains", value: "invoice" }],
      actions: [{ type: "move", folderId: folder.id }, { type: "tag", tagId: tag.id }],
    }).returning();
    await sendMessage(alice.ctx, compose(alice.ctx, { to: "bob@globex.test", subject: "Invoice 2026-11", html: "<p>Amount due: 400</p>" }), { undoSeconds: 0 });
    await drainJobs();
    const items = (await listMessages(bob.ctx.mailboxId, listQuerySchema.parse({ folderId: folder.id, conversation: false }))).items;
    expect(items[0]?.subject).toBe("Invoice 2026-11");
    expect(items[0]?.tagIds).toEqual([tag.id]);
    const runs = await getDb().select().from(schema.filterRuns).where(eq(schema.filterRuns.filterId, f!.id));
    expect(runs).toHaveLength(1);
  });

  it("searches persisted data with operators", async () => {
    const q = (s: string) => listMessages(bob.ctx.mailboxId, listQuerySchema.parse({ view: "all", q: s }));
    expect((await q("from:alice amount")).items.map((i) => i.subject)).toEqual(["Invoice 2026-11"]);
    expect((await q("tag:Finance")).items).toHaveLength(1);
    expect((await q("-tag:Finance from:alice")).items.map((i) => i.subject)).toContain("Project kickoff");
    expect((await q("in:invoices")).items).toHaveLength(1);
    expect((await q("subject:kickoff is:unread")).items).toHaveLength(1);
    expect((await q("nonexistentword")).items).toHaveLength(0);
  });

  it("trash + undo restores folders; spam blocklists the sender until not-spam", async () => {
    const msg = (await list(bob.ctx, "inbox")).find((m) => m.subject === "Project kickoff")!;
    const res = await applyAction(bob.ctx.mailboxId, [msg.id], { op: "trash" }, bob);
    expect((await list(bob.ctx, "trash")).map((m) => m.id)).toContain(msg.id);
    await applyAction(bob.ctx.mailboxId, res.undo!.ids, res.undo!, bob);
    expect((await list(bob.ctx, "inbox")).map((m) => m.id)).toContain(msg.id);

    await applyAction(bob.ctx.mailboxId, [msg.id], { op: "spam" }, bob);
    await sendMessage(alice.ctx, compose(alice.ctx, { to: "bob@globex.test", subject: "Follow-up" }), { undoSeconds: 0 });
    await drainJobs();
    expect((await list(bob.ctx, "spam")).map((m) => m.subject)).toContain("Follow-up");
    const followUp = (await list(bob.ctx, "spam")).find((m) => m.subject === "Follow-up")!;
    await applyAction(bob.ctx.mailboxId, [followUp.id], { op: "not_spam" }, bob);
    expect((await list(bob.ctx, "inbox")).map((m) => m.id)).toContain(followUp.id);
    await expect(applyAction(bob.ctx.mailboxId, [followUp.id], { op: "delete_forever" }, bob)).rejects.toThrow(/Trash or Spam/);
  });

  it("archives (hidden from folder, visible in Archived view) and snoozes", async () => {
    const msg = (await list(bob.ctx, "inbox"))[0]!;
    await applyAction(bob.ctx.mailboxId, [msg.id], { op: "archive" }, bob);
    expect((await list(bob.ctx, "inbox")).map((m) => m.id)).not.toContain(msg.id);
    expect((await listMessages(bob.ctx.mailboxId, listQuerySchema.parse({ view: "archived" }))).items.map((i) => i.id)).toContain(msg.id);
    await applyAction(bob.ctx.mailboxId, [msg.id], { op: "unarchive" }, bob);

    await applyAction(bob.ctx.mailboxId, [msg.id], { op: "snooze", until: new Date(Date.now() + 2000) }, bob);
    expect((await list(bob.ctx, "snoozed")).map((m) => m.id)).toContain(msg.id);
    await new Promise((r) => setTimeout(r, 2100));
    await drainJobs();
    expect((await list(bob.ctx, "inbox")).map((m) => m.id)).toContain(msg.id);
  });
});

describe("inbound processing", () => {
  const rawMail = (id: string) => Buffer.from([
    "From: Carol <carol@external.example>", "To: bob@globex.test", "Subject: Report with chart", `Message-ID: <${id}@external.example>`,
    "Date: Wed, 25 Nov 2026 10:00:00 +0000", "X-Priority: 1", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b1"', "",
    "--b1", "Content-Type: text/html; charset=utf-8", "",
    '<p onmouseover="steal()">See <b>chart</b><script>alert(1)</script><img src="https://tracker.example/px.gif"></p>',
    "--b1", 'Content-Type: application/pdf; name="report.pdf"', 'Content-Disposition: attachment; filename="report.pdf"', "Content-Transfer-Encoding: base64", "",
    Buffer.from("%PDF-1.4 fake").toString("base64"), "--b1--", "",
  ].join("\r\n"));

  it("parses MIME, sanitizes HTML, stores attachments and dedupes by Message-ID", async () => {
    const noAuth = async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" });
    const r1 = await ingestRaw(rawMail("abc"), { mailFrom: "carol@external.example", rcptTo: ["bob@globex.test", "nobody@globex.test"] }, { authenticator: noAuth });
    expect(r1.map((r) => r.status)).toEqual(["delivered", "unknown"]);
    const m = await getMessage(bob.ctx.mailboxId, r1[0]!.messageId!);
    expect(m.priority).toBe("high");
    expect(m.htmlBody).not.toMatch(/script|onmouseover/);
    expect(m.attachments.map((a) => a.filename)).toEqual(["report.pdf"]);
    expect(m.authResults).toEqual({ spf: "pass", dkim: "pass", dmarc: "pass" });
    const r2 = await ingestRaw(rawMail("abc"), { mailFrom: "carol@external.example", rcptTo: ["bob@globex.test"] }, { authenticator: noAuth });
    expect(r2[0]?.status).toBe("duplicate");
  });

  it("routes DMARC/SPF failures to Spam", async () => {
    const r = await ingestRaw(rawMail("spoof"), { mailFrom: "carol@external.example", rcptTo: ["bob@globex.test"] }, { authenticator: async () => ({ spf: "fail", dmarc: "fail" }) });
    expect(r[0]?.status).toBe("spam");
  });
});

describe("remote delivery", () => {
  it("delivers to external recipients via the transport", async () => {
    sent.length = 0;
    await sendMessage(alice.ctx, compose(alice.ctx, { to: "partner@remote.example", bcc: "audit@remote.example", subject: "External" }), { undoSeconds: 0 });
    await drainJobs();
    expect(sent[0]?.to.sort()).toEqual(["audit@remote.example", "partner@remote.example"]);
    expect(sent[0]?.raw.toString()).not.toMatch(/^Bcc:/im); // Bcc only in envelope
    expect(sent[0]?.raw.toString()).toMatch(/^DKIM-Signature:|^Message-ID:/im);
  });

  it("permanent rejection marks the delivery bounced and returns a DSN to the sender", async () => {
    rejectNext = "550 5.1.1 User unknown";
    const r = await sendMessage(alice.ctx, compose(alice.ctx, { to: "ghost@remote.example", subject: "Will bounce" }), { undoSeconds: 0 });
    await drainJobs();
    const d = await getMessage(alice.ctx.mailboxId, r.messageId);
    expect(d.deliveries[0]?.state).toBe("bounced");
    const inbox = await list(alice.ctx, "inbox");
    expect(inbox.some((m) => m.subject.startsWith("Undelivered Mail Returned to Sender: Will bounce"))).toBe(true);
  });
});

describe("vacation responder", () => {
  it("replies once per sender per period and never to automated mail", async () => {
    await getDb().insert(schema.vacationResponders).values({ mailboxId: bob.ctx.mailboxId, enabled: true, subject: "Away", body: "<p>Back Monday</p>" });
    for (let i = 0; i < 2; i++) {
      await sendMessage(alice.ctx, compose(alice.ctx, { to: "bob@globex.test", subject: `Ping ${i}` }), { undoSeconds: 0 });
      await drainJobs();
    }
    const replies = (await list(alice.ctx, "inbox")).filter((m) => m.subject === "Away");
    expect(replies).toHaveLength(1);
  });
});
