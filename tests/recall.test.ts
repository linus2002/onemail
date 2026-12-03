import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { placeHold } from "@/server/admin/retention";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { applyAction, getMessage } from "@/server/mail/mailbox-service";
import { setTransport } from "@/server/mail/delivery";
import { recallMessage, RECALL_WINDOW_MS } from "@/server/mail/recall";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };
type Person = { userId: string; ctx: MailboxContext };
let alice: Person, bob: Person, carol: Person, erin: Person, dave: Person;
let adminCtx: Awaited<ReturnType<typeof adminContext>>;
const external: string[] = [];

const compose = (over: Partial<ComposeInput>): ComposeInput => ({
  from: alice.ctx.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
async function send(over: Partial<ComposeInput>) {
  const r = await sendMessage(alice.ctx, compose(over), { undoSeconds: 0 });
  await drainJobs();
  return r.messageId;
}
const copyOf = (p: Person, subject: string) => getDb().query.messages.findFirst({
  where: and(eq(schema.messages.mailboxId, p.ctx.mailboxId), eq(schema.messages.subject, subject), eq(schema.messages.direction, "inbound")),
});
async function person(userId: string): Promise<Person> {
  const mb = (await listAccessibleMailboxes(userId))[0]!;
  return { userId, ctx: await requireMailbox(userId, mb.id, "send") };
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { external.push(...env.to); return { accepted: env.to, rejected: [] }; } });
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: PW }, client);
  adminCtx = await adminContext(a.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, a.org.id) }))!.id;
  alice = await person(a.user.id);
  const invite = async (localPart: string) => person((await acceptInvitation((await createInvitation(adminCtx, { displayName: localPart, localPart, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id);
  bob = await invite("bob");
  carol = await invite("carol");
  erin = await invite("erin");
  const d = await register({ orgName: "Globex", domain: "globex.test", localPart: "dave", displayName: "Dave", password: PW }, client);
  await verifyDomains(); // the organizations mail each other
  dave = await person(d.user.id);
});

describe("recalling a sent message", () => {
  it("removes unread copies in the organization and reports everyone else", async () => {
    const id = await send({ to: "bob@acme.test, carol@acme.test", cc: "dave@globex.test, someone@far.example", bcc: "erin@acme.test", subject: "Wrong numbers" });
    expect(await copyOf(bob, "Wrong numbers")).toBeDefined();
    const carolCopy = (await copyOf(carol, "Wrong numbers"))!;
    await applyAction(carol.ctx.mailboxId, [carolCopy.id], { op: "mark_read" }, { userId: carol.userId });
    const bobUsedBefore = (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, bob.ctx.mailboxId) }))!.usedBytes;

    const r = await recallMessage(alice.ctx, id, alice.userId);
    expect(r).toEqual({
      recalled: ["bob@acme.test", "erin@acme.test"],
      alreadyRead: ["carol@acme.test"],
      kept: [],
      outside: ["dave@globex.test", "someone@far.example"],
    });
    expect(await copyOf(bob, "Wrong numbers")).toBeUndefined();
    expect(await copyOf(erin, "Wrong numbers")).toBeUndefined();
    expect(await copyOf(carol, "Wrong numbers")).toBeDefined();
    expect(await copyOf(dave, "Wrong numbers")).toBeDefined(); // another organization on the same server
    expect((await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, bob.ctx.mailboxId) }))!.usedBytes).toBeLessThan(bobUsedBefore);

    // The sender's copy records the outcome; it can't be recalled twice; it's audit-logged.
    const sent = await getMessage(alice.ctx.mailboxId, id);
    expect(sent.recalledAt).toBeInstanceOf(Date);
    expect(sent.recallResult).toEqual(r);
    await expect(recallMessage(alice.ctx, id, alice.userId)).rejects.toThrow(/already been recalled/);
    const log = await getDb().query.auditLogs.findFirst({ where: and(eq(schema.auditLogs.action, "mail.recall"), eq(schema.auditLogs.targetId, id)) });
    expect(log).toBeDefined();
  });

  it("keeps copies protected by a legal hold", async () => {
    await placeHold(adminCtx, [carol.ctx.mailboxId], "investigation");
    const id = await send({ to: "carol@acme.test, bob@acme.test", subject: "Held" });
    const r = await recallMessage(alice.ctx, id, alice.userId);
    expect(r).toMatchObject({ recalled: ["bob@acme.test"], kept: ["carol@acme.test"] });
    expect(await copyOf(carol, "Held")).toBeDefined();
  });

  it("can tell the people inside the organization that it was recalled", async () => {
    const id = await send({ to: "bob@acme.test, carol@acme.test", cc: "someone@far.example", subject: "Oops" });
    const carolCopy = (await copyOf(carol, "Oops"))!;
    await applyAction(carol.ctx.mailboxId, [carolCopy.id], { op: "mark_read" }, { userId: carol.userId });
    external.length = 0;
    await recallMessage(alice.ctx, id, alice.userId, { notify: true });
    await drainJobs();
    const bobNotice = await copyOf(bob, "Recalled: Oops");
    expect(bobNotice?.textBody).toMatch(/Alice recalled the message "Oops"/);
    expect(bobNotice?.textBody).toMatch(/removed from your mailbox/);
    expect(await copyOf(carol, "Recalled: Oops")).toBeDefined(); // she had read it: still told
    expect(external).not.toContain("someone@far.example"); // nobody outside is told
  });

  it("leaves unrelated mail that reuses the Message-ID alone", async () => {
    const id = await send({ to: "bob@acme.test", subject: "Original" });
    const sent = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, id) });
    // Someone else's message in Bob's mailbox carrying the same Message-ID.
    const bobCopy = (await copyOf(bob, "Original"))!;
    await getDb().update(schema.messages).set({ fromAddress: "mallory@far.example", subject: "Not Alice's" }).where(eq(schema.messages.id, bobCopy.id));
    expect(sent!.messageIdHeader).toBe(bobCopy.messageIdHeader);
    const r = await recallMessage(alice.ctx, id, alice.userId);
    expect(r.recalled).toEqual([]);
    expect(await copyOf(bob, "Not Alice's")).toBeDefined();
  });

  it("refuses what can't be recalled", async () => {
    const received = (await copyOf(bob, "Not Alice's"))!;
    await expect(recallMessage(bob.ctx, received.id, bob.userId)).rejects.toThrow(/Only messages you sent/);
    await expect(recallMessage(bob.ctx, (await send({ to: "bob@acme.test", subject: "Not Bob's" })), bob.userId)).rejects.toThrow(/not found/);

    const old = await send({ to: "bob@acme.test", subject: "Old news" });
    await getDb().update(schema.messages).set({ sentAt: new Date(Date.now() - RECALL_WINDOW_MS - 60_000) }).where(eq(schema.messages.id, old));
    await expect(recallMessage(alice.ctx, old, alice.userId)).rejects.toThrow(/within 24 hours/);

    const later = await sendMessage(alice.ctx, compose({ to: "bob@acme.test", subject: "Later" }), { undoSeconds: 0, scheduledAt: new Date(Date.now() + 3600_000) });
    await expect(recallMessage(alice.ctx, later.messageId, alice.userId)).rejects.toThrow(/hasn't been sent yet/);

    const readOnly = { ...alice.ctx, permission: "read" as const };
    await expect(recallMessage(readOnly, old, alice.userId)).rejects.toThrow(/cannot recall/);
  });
});
