import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { prepareForwardAsAttachment, saveDraft, sendMessage, stripBccHeader, type ComposeInput } from "@/server/mail/compose-service";
import { getMessage, listFolders, listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { createSavedSearch, deleteSavedSearch, listSavedSearches, MAX_SAVED_SEARCHES, updateSavedSearch } from "@/server/mail/saved-searches";
import { getDb, schema } from "@/server/db";
import { blobStore } from "@/server/platform/storage";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let alice: MailboxContext;
let bob: MailboxContext;

const compose = (ctx: MailboxContext, over: Partial<ComposeInput>): ComposeInput => ({
  from: ctx.address, to: "", cc: "", bcc: "", subject: "", html: "<p>see attached</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});

/** An outside message with a Bcc header left in (as a submission client might store it) and a PDF attachment. */
const external = (subject: string) => Buffer.from([
  "From: Carol <carol@far.example>", "To: alice@acme.test", "Bcc: secret-one@far.example,", " secret-two@far.example",
  `Subject: ${subject}`, "Message-ID: <" + crypto.randomUUID() + "@far.example>", "Date: Thu, 26 Nov 2026 10:00:00 +0000",
  "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b1"', "",
  "--b1", "Content-Type: text/plain; charset=utf-8", "", "Figures attached.", "",
  "--b1", "Content-Type: application/pdf", 'Content-Disposition: attachment; filename="q3.pdf"', "Content-Transfer-Encoding: base64", "",
  Buffer.from("%PDF-1.4 fake").toString("base64"), "--b1--", "",
].join("\r\n"));

async function inboxItem(ctx: MailboxContext, subject: string) {
  const inbox = (await listFolders(ctx.mailboxId)).find((f) => f.kind === "inbox")!;
  return (await listMessages(ctx.mailboxId, listQuerySchema.parse({ folderId: inbox.id, conversation: false }))).items.find((m) => m.subject === subject)!;
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice A", password: PW }, client);
  const b = await register({ orgName: "Globex", domain: "globex.test", localPart: "bob", displayName: "Bob B", password: PW }, client);
  await verifyDomains(); // the organizations mail each other
  alice = await requireMailbox(a.user.id, a.mailbox.id, "send");
  bob = await requireMailbox(b.user.id, b.mailbox.id, "send");
  for (const s of ["Q3 figures: final/v2", "Second message"]) {
    await ingestRaw(external(s), { mailFrom: "carol@far.example", rcptTo: ["alice@acme.test"] }, { authenticator: async () => ({}) });
  }
});

describe("stripBccHeader", () => {
  it("removes Bcc lines and their folded continuations, and nothing else", () => {
    const raw = Buffer.from("From: a@b.c\r\nBCC: x@y.z,\r\n\tw@y.z\r\nSubject: Bcc: in subject\r\n\r\nBcc: in body\r\n");
    expect(stripBccHeader(raw).toString()).toBe("From: a@b.c\r\nSubject: Bcc: in subject\r\n\r\nBcc: in body\r\n");
  });
  it("handles a Bcc as the last header, bare LF line endings and 8-bit bytes", () => {
    const raw = Buffer.concat([Buffer.from("Subject: caf"), Buffer.from([0xc3, 0xa9]), Buffer.from("\nBcc: x@y.z\n\nbody\n")]);
    expect(stripBccHeader(raw)).toEqual(Buffer.concat([Buffer.from("Subject: caf"), Buffer.from([0xc3, 0xa9]), Buffer.from("\n\nbody\n")]));
  });
  it("returns the same buffer when there is no Bcc", () => {
    const raw = Buffer.from("From: a@b.c\r\n\r\nhi");
    expect(stripBccHeader(raw)).toBe(raw);
  });
});

describe("forward as attachment", () => {
  it("attaches the original source without Bcc, sends it, and marks the original forwarded", async () => {
    const original = await inboxItem(alice, "Q3 figures: final/v2");
    const pre = await prepareForwardAsAttachment(alice, [original.id]);
    expect(pre.subject).toBe("Fwd: Q3 figures: final/v2");
    expect(pre.forwardOfMessageId).toBe(original.id);
    expect(pre.forwardAttachments).toHaveLength(1);
    const att = pre.forwardAttachments[0]!;
    expect(att).toMatchObject({ filename: "Q3 figures- final-v2.eml", contentType: "message/rfc822" });

    const row = (await getDb().query.attachments.findFirst({ where: eq(schema.attachments.id, att.id) }))!;
    const stored = (await blobStore().get(row.blobKey)).toString();
    expect(stored).not.toMatch(/secret-(one|two)/);
    expect(stored).toContain("From: Carol <carol@far.example>");
    expect(stored).toContain("filename=\"q3.pdf\"");
    expect(row.sizeBytes).toBe(Buffer.byteLength(stored));

    const r = await sendMessage(alice, compose(alice, { to: "bob@globex.test", subject: pre.subject, attachmentIds: [att.id], forwardOfMessageId: pre.forwardOfMessageId, replyMode: "forward" }), { undoSeconds: 0 });
    await drainJobs();
    expect((await getMessage(alice.mailboxId, original.id)).isForwarded).toBe(true);

    // What went out carries the forwarded message as an attachment part, not inline.
    const out = (await getDb().query.messages.findFirst({ where: eq(schema.messages.id, r.messageId) }))!;
    const outRaw = (await blobStore().get(out.rawBlobKey!)).toString();
    expect(outRaw).toMatch(/Content-Type: message\/rfc822[^\r\n]*\r\n(?:[^\r\n]+\r\n)*Content-Disposition: attachment/);
    expect(outRaw).not.toMatch(/secret-(one|two)/);

    // Bob receives it with the original message intact inside.
    const received = await inboxItem(bob, "Fwd: Q3 figures: final/v2");
    const bobAtts = await getDb().select().from(schema.attachments).where(and(eq(schema.attachments.messageId, received.id), eq(schema.attachments.mailboxId, bob.mailboxId)));
    const eml = bobAtts.find((a) => a.contentType === "message/rfc822")!;
    const inner = await simpleParser(await blobStore().get(eml.blobKey));
    expect(inner.subject).toBe("Q3 figures: final/v2");
    expect(inner.attachments.map((a) => a.filename)).toEqual(["q3.pdf"]);
  });

  it("forwards several messages in the order chosen", async () => {
    const a = await inboxItem(alice, "Q3 figures: final/v2");
    const b = await inboxItem(alice, "Second message");
    const pre = await prepareForwardAsAttachment(alice, [b.id, a.id, b.id]);
    expect(pre.subject).toBe("Fwd: 2 messages");
    expect(pre.forwardOfMessageId).toBeUndefined();
    expect(pre.forwardAttachments.map((x) => x.filename)).toEqual(["Second message.eml", "Q3 figures- final-v2.eml"]);
  });

  it("builds the source for a draft written in the web app", async () => {
    const { id } = await saveDraft(alice, compose(alice, { to: "bob@globex.test", bcc: "hidden@globex.test", subject: "Draft plan", html: "<p>Plan B</p>" }));
    const pre = await prepareForwardAsAttachment(alice, [id]);
    const row = (await getDb().query.attachments.findFirst({ where: eq(schema.attachments.id, pre.forwardAttachments[0]!.id) }))!;
    const parsed = await simpleParser(await blobStore().get(row.blobKey));
    expect(parsed.subject).toBe("Draft plan");
    expect(parsed.text).toContain("Plan B");
    expect(parsed.bcc).toBeUndefined();
  });

  it("refuses messages from another mailbox, and too many at once", async () => {
    const mine = await inboxItem(alice, "Second message");
    await expect(prepareForwardAsAttachment(bob, [mine.id])).rejects.toThrow(/not found/);
    await expect(prepareForwardAsAttachment(alice, [])).rejects.toThrow(/at least one/);
    await expect(prepareForwardAsAttachment(alice, Array.from({ length: 21 }, () => crypto.randomUUID()))).rejects.toThrow(/up to 20/);
  });
});

describe("saved searches", () => {
  it("creates, lists by name, renames, edits and deletes", async () => {
    const s = await createSavedSearch(alice.mailboxId, { name: "  From Carol ", query: "from:carol has:attachment" });
    await createSavedSearch(alice.mailboxId, { name: "attachments", query: "has:attachment" });
    expect((await listSavedSearches(alice.mailboxId)).map((x) => x.name)).toEqual(["attachments", "From Carol"]);
    await updateSavedSearch(alice.mailboxId, s.id, { name: "Carol's files" });
    const edited = await updateSavedSearch(alice.mailboxId, s.id, { query: "from:carol is:unread" });
    expect(edited).toMatchObject({ name: "Carol's files", query: "from:carol is:unread" });
    await deleteSavedSearch(alice.mailboxId, s.id);
    expect((await listSavedSearches(alice.mailboxId)).map((x) => x.name)).toEqual(["attachments"]);
  });

  it("rejects duplicate names (ignoring case), bad queries and empty input", async () => {
    await expect(createSavedSearch(alice.mailboxId, { name: "ATTACHMENTS", query: "is:unread" })).rejects.toThrow(/already exists/);
    await expect(createSavedSearch(alice.mailboxId, { name: "Bad", query: "is:bogus" })).rejects.toThrow(/Unknown is: value/);
    await expect(createSavedSearch(alice.mailboxId, { name: " ", query: "is:unread" })).rejects.toThrow(/name/);
    await expect(createSavedSearch(alice.mailboxId, { name: "Empty", query: "   " })).rejects.toThrow(/no search/);
    const other = await createSavedSearch(alice.mailboxId, { name: "Other", query: "is:flagged" });
    await expect(updateSavedSearch(alice.mailboxId, other.id, { name: "attachments" })).rejects.toThrow(/already exists/);
    await expect(updateSavedSearch(alice.mailboxId, other.id, {})).rejects.toThrow(/Nothing to change/);
  });

  it("keeps each mailbox's searches to itself", async () => {
    const [mine] = await listSavedSearches(alice.mailboxId);
    expect(await listSavedSearches(bob.mailboxId)).toEqual([]);
    await expect(updateSavedSearch(bob.mailboxId, mine!.id, { name: "taken" })).rejects.toThrow(/not found/);
    await expect(deleteSavedSearch(bob.mailboxId, mine!.id)).rejects.toThrow(/not found/);
    // The same name is fine in another mailbox.
    await createSavedSearch(bob.mailboxId, { name: "attachments", query: "has:attachment" });
  });

  it("caps the number per mailbox, even under concurrent requests", async () => {
    const have = (await listSavedSearches(alice.mailboxId)).length;
    for (let i = have; i < MAX_SAVED_SEARCHES - 2; i++) await createSavedSearch(alice.mailboxId, { name: `s${i}`, query: `subject:s${i}` });
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => createSavedSearch(alice.mailboxId, { name: `race${i}`, query: "is:unread" })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(results.filter((r) => r.status === "rejected").every((r) => /up to 50/.test(String((r as PromiseRejectedResult).reason)))).toBe(true);
    expect(await listSavedSearches(alice.mailboxId)).toHaveLength(MAX_SAVED_SEARCHES);
  });
});
