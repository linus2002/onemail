import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { cancelSend, sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { applyAction, getMessage } from "@/server/mail/mailbox-service";
import { setTransport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { setReplyReminder } from "@/server/mail/reply-reminders";
import { setMuted } from "@/server/mail/mute";
import { oneClickPost, parseListUnsubscribe, unsubscribe } from "@/server/mail/unsubscribe";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };
type Person = { userId: string; ctx: MailboxContext };
let alice: Person, bob: Person, carol: Person;
const external: { to: string[]; raw: string }[] = [];
const m = schema.messages;

const compose = (p: Person, over: Partial<ComposeInput>): ComposeInput => ({
  from: p.ctx.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
async function send(p: Person, over: Partial<ComposeInput>) {
  const r = await sendMessage(p.ctx, compose(p, over), { undoSeconds: 0 });
  await drainJobs();
  return r.messageId;
}
const copyOf = (p: Person, subject: string) => getDb().query.messages.findFirst({
  where: and(eq(m.mailboxId, p.ctx.mailboxId), eq(m.subject, subject), eq(m.direction, "inbound")),
});
const notesOf = (userId: string) => getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, userId), eq(schema.notifications.kind, "mail.reply_reminder")));
async function person(userId: string): Promise<Person> {
  const mb = (await listAccessibleMailboxes(userId))[0]!;
  return { userId, ctx: await requireMailbox(userId, mb.id, "send") };
}
const soon = () => new Date(Date.now() + 2 * 86400_000);

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(raw, env) { external.push({ to: env.to, raw: raw.toString() }); return { accepted: env.to, rejected: [] }; } });
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: PW }, client);
  const adminCtx = await adminContext(a.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, a.org.id) }))!.id;
  await verifyDomains();
  alice = await person(a.user.id);
  const invite = async (localPart: string) => person((await acceptInvitation((await createInvitation(adminCtx, { displayName: localPart, localPart, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id);
  bob = await invite("bob");
  carol = await invite("carol");
});

describe("remind me if no reply", () => {
  it("stays quiet when someone answers, and reminds when nobody does", async () => {
    const answered = await send(alice, { to: "bob@acme.test", subject: "Budget?" });
    // (drainJobs runs every job at once, so the reply is delivered before the reminder is set; it still counts,
    // because what matters is a reply arriving after the message was sent.)
    await send(bob, { to: "alice@acme.test", subject: "Re: Budget?", inReplyToMessageId: (await copyOf(bob, "Budget?"))!.id, replyMode: "reply" });
    await setReplyReminder(alice.ctx, alice.userId, answered, soon());
    await drainJobs();
    expect((await getMessage(alice.ctx.mailboxId, answered)).replyReminder).toMatchObject({ status: "replied" });

    const ignored = await send(alice, { to: "bob@acme.test", subject: "Lunch?" });
    await setReplyReminder(alice.ctx, alice.userId, ignored, soon());
    // An out-of-office answer isn't a reply.
    const sentId = (await getDb().query.messages.findFirst({ where: eq(m.id, ignored) }))!.messageIdHeader!;
    await ingestRaw(Buffer.from(`From: bob@acme.test\r\nTo: alice@acme.test\r\nSubject: Out of office\r\nIn-Reply-To: ${sentId}\r\nAuto-Submitted: auto-replied\r\nMessage-ID: <ooo1@acme.test>\r\n\r\nAway\r\n`),
      { mailFrom: "bob@acme.test", rcptTo: ["alice@acme.test"] }, { trustedLocal: true });
    await drainJobs();
    const after = await getMessage(alice.ctx.mailboxId, ignored);
    expect(after.replyReminder).toMatchObject({ status: "reminded" });
    expect(after.flag).toBe("followup");
    const notes = await notesOf(alice.userId);
    expect(notes).toHaveLength(1);
    expect(notes[0]!.title).toBe('No reply yet: "Lunch?"');
    expect(notes[0]!.link).toBe(`message:${alice.ctx.mailboxId}:${ignored}`);
  });

  it("only works on sent mail, in the future, and goes away when the send is undone", async () => {
    const inbound = (await copyOf(alice, "Re: Budget?"))!;
    await expect(setReplyReminder(alice.ctx, alice.userId, inbound.id, soon())).rejects.toThrow(/mail you send/);
    const r = await sendMessage(alice.ctx, compose(alice, { to: "bob@acme.test", subject: "Oops" }), { undoSeconds: 30 });
    await expect(setReplyReminder(alice.ctx, alice.userId, r.messageId, new Date(Date.now() - 1000))).rejects.toThrow(/future/);
    await setReplyReminder(alice.ctx, alice.userId, r.messageId, soon());
    await cancelSend(alice.ctx, r.messageId);
    expect(await getDb().query.replyReminders.findFirst({ where: eq(schema.replyReminders.messageId, r.messageId) })).toBeUndefined();
  });
});

describe("muting a conversation", () => {
  it("keeps new replies out of the Inbox unless they are to you alone", async () => {
    await send(alice, { to: "bob@acme.test, carol@acme.test", subject: "Party planning" });
    const first = (await copyOf(bob, "Party planning"))!;
    const r = await setMuted(bob.ctx, first.conversationId!, true);
    expect(r).toEqual({ muted: true, archived: 1 });
    expect((await getMessage(bob.ctx.mailboxId, first.id))).toMatchObject({ isArchived: true, isRead: true, muted: true });

    const carolCopy = (await copyOf(carol, "Party planning"))!;
    await send(carol, { to: "alice@acme.test, bob@acme.test", subject: "Re: Party planning", inReplyToMessageId: carolCopy.id, replyMode: "reply_all" });
    const muted = (await copyOf(bob, "Re: Party planning"))!;
    expect(muted).toMatchObject({ isArchived: true, isRead: true, conversationId: first.conversationId });

    await send(carol, { to: "bob@acme.test", subject: "Re: Party planning (just you)", inReplyToMessageId: carolCopy.id, replyMode: "reply" });
    expect((await copyOf(bob, "Re: Party planning (just you)"))!).toMatchObject({ isArchived: false, isRead: false });

    await setMuted(bob.ctx, first.conversationId!, false);
    await send(carol, { to: "alice@acme.test, bob@acme.test", subject: "Re: Party planning (again)", inReplyToMessageId: carolCopy.id, replyMode: "reply_all" });
    expect((await copyOf(bob, "Re: Party planning (again)"))!).toMatchObject({ isArchived: false, isRead: false });
  });
});

describe("unsubscribing from a mailing list", () => {
  const newsletter = async (subject: string, headers: string, dkim: "pass" | "fail") => {
    const raw = Buffer.from(`From: Shop News <news@shop.example>\r\nTo: alice@acme.test\r\nSubject: ${subject}\r\nMessage-ID: <${Math.random().toString(36).slice(2)}@shop.example>\r\n${headers}\r\nContent-Type: text/plain\r\n\r\nDeals!\r\n`);
    const [r] = await ingestRaw(raw, { mailFrom: "bounce@shop.example", rcptTo: ["alice@acme.test"] }, { authenticator: async () => ({ spf: "pass", dkim, dmarc: dkim === "pass" ? "pass" : "none" }) });
    return r!.messageId!;
  };

  it("reads List-Unsubscribe", () => {
    expect(parseListUnsubscribe("<mailto:leave@list.example?subject=remove%20me>, <https://list.example/u?id=1>")).toEqual({
      https: "https://list.example/u?id=1", mailto: { address: "leave@list.example", subject: "remove me", body: undefined },
    });
    expect(parseListUnsubscribe("<http://insecure.example/u>, <javascript:alert(1)>")).toEqual({});
  });

  it("uses one-click when signed, remembers the list, and can block the sender", async () => {
    const id = await newsletter("Weekly deals", "List-Id: Shop deals <deals.shop.example>\r\nList-Unsubscribe: <https://shop.example/u/abc>, <mailto:leave@shop.example>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click", "pass");
    const before = await getMessage(alice.ctx.mailboxId, id);
    expect(before.unsubscribe).toMatchObject({ method: "one_click", listKey: "deals.shop.example", doneAt: null });
    const posted: string[] = [];
    const r = await unsubscribe(alice.ctx, alice.userId, id, { block: true, post: async (url) => { posted.push(url); return 200; } });
    expect(r).toEqual({ method: "one_click", url: undefined, blocked: true });
    expect(posted).toEqual(["https://shop.example/u/abc"]);
    expect((await getMessage(alice.ctx.mailboxId, id)).unsubscribe?.doneAt).toBeTruthy();
    const block = await getDb().query.senderLists.findFirst({ where: and(eq(schema.senderLists.mailboxId, alice.ctx.mailboxId), eq(schema.senderLists.listType, "block")) });
    expect(block?.value).toBe("news@shop.example");
    await getDb().delete(schema.senderLists).where(eq(schema.senderLists.mailboxId, alice.ctx.mailboxId));
  });

  it("emails the list when one-click isn't proven, and opens the page as a last resort", async () => {
    const id = await newsletter("Unsigned deals", "List-Id: <other.shop.example>\r\nList-Unsubscribe: <https://shop.example/u/x>, <mailto:leave@shop.example?subject=unsubscribe%20me>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click", "fail");
    const r = await unsubscribe(alice.ctx, alice.userId, id, { post: async () => { throw new Error("must not POST"); } });
    expect(r.method).toBe("mailto");
    await drainJobs();
    expect(external.some((e) => e.to.includes("leave@shop.example") && e.raw.includes("Subject: unsubscribe me"))).toBe(true);

    const link = await newsletter("Link only", "List-Id: <third.shop.example>\r\nList-Unsubscribe: <https://shop.example/manage>", "pass");
    expect(await unsubscribe(alice.ctx, alice.userId, link)).toEqual({ method: "link", url: "https://shop.example/manage", blocked: false });
  });

  it("isn't offered for spam, and refuses private addresses", async () => {
    const id = await newsletter("Spammy deals", "List-Id: <spam.shop.example>\r\nList-Unsubscribe: <https://shop.example/u/s>", "pass");
    await applyAction(alice.ctx.mailboxId, [id], { op: "spam" }, { userId: alice.userId });
    await expect(unsubscribe(alice.ctx, alice.userId, id)).rejects.toThrow(/spam/i);
    await expect(oneClickPost("https://127.0.0.1/u")).rejects.toThrow(/private network/);
    await expect(oneClickPost("https://shop.example:8443/u")).rejects.toThrow(/standard https/);
  });
});
