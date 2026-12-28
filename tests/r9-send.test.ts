/**
 * Ninth audit, sending: the server's relay refusing our login or sender holds mail and tells administrators (never
 * bounces it); give-up-early is for a person's own SMTP account and by time; a send key repeated gets the first
 * send's answer; local copies not marked yet don't hold a message; a dead worker's finished send job doesn't block
 * sending again; administrators' alerts commit with their daily claim.
 */
import "./helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { ALREADY_SENT, sendMessage, sendState, type ComposeInput } from "@/server/mail/compose-service";
import { GIVE_UP_EARLY_AFTER_MS, OUTGOING_PAUSED, setTransport, type SmtpSendResult, type Transport } from "@/server/mail/delivery";
import { setUserSmtp } from "@/server/mail/send-as";
import { claimJobs, runJob } from "@/server/platform/jobs";
import { handlers } from "@/server/jobs/handlers";
import { ADMIN_RELAY_HELD, ADMIN_RELAY_HELD_BODY, alertAdminsOnce } from "@/server/mail/sending-alerts";
import { encryptSecret } from "@/server/security/crypto";
import { getDb, getPool, schema } from "@/server/db";
import { setLanguage } from "@/client/i18n";
import { translateServerMessage } from "@/client/apps/server-messages";

const PW = "a-very-strong-password";
const m = schema.messages;
let alice: { userId: string; ctx: MailboxContext };

let behaviour: (to: string[]) => SmtpSendResult = (to) => ({ accepted: to, rejected: [] });
const transport: Transport = { async send(_raw, env) { return behaviour(env.to); }, paused: () => null };
setTransport(transport);
let ownSmtp: (to: string[]) => SmtpSendResult = (to) => ({ accepted: to, rejected: [] });

const compose = (over: Partial<ComposeInput>): ComposeInput => ({
  from: alice.ctx.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
async function runQueue(queue: string, rounds = 30) {
  const outcomes: string[] = [];
  for (let i = 0; i < rounds; i++) {
    await getPool().query("update jobs set run_at = now() where status = 'pending' and queue = $1", [queue]);
    const jobs = await claimJobs([queue], "test", 10);
    if (!jobs.length) break;
    for (const j of jobs) outcomes.push(await runJob(j, handlers[queue]!));
  }
  return outcomes;
}
const deliveriesOf = (messageId: string) => getDb().select().from(schema.deliveries).where(eq(schema.deliveries.messageId, messageId));
const bounces = async () => (await getPool().query("select count(*)::int as n from jobs where queue = 'mail.bounce'")).rows[0].n as number;
const relayRefusal = (response: string, command: string, code: string) => () => { throw Object.assign(new Error(response), { code, responseCode: Number(response.slice(0, 3)), response, command }); };

beforeAll(async () => {
  await resetDb();
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  await verifyDomains();
  const mb = (await listAccessibleMailboxes(a.user.id))[0]!;
  alice = { userId: a.user.id, ctx: await requireMailbox(a.user.id, mb.id, "send") };
  setUserSmtp({ async verify() { /* accepted */ }, async send(_cfg, _raw, env) { return ownSmtp(env.to); } });
});
afterAll(() => { setUserSmtp(null); setLanguage("en"); });
beforeEach(async () => {
  behaviour = (to) => ({ accepted: to, rejected: [] });
  ownSmtp = (to) => ({ accepted: to, rejected: [] });
  await drainJobs();
  await getPool().query("delete from jobs");
  await getPool().query("delete from mail_once");
  await getDb().delete(schema.notifications);
  await getPool().query("delete from relay_breaker");
});
afterAll(async () => { await getPool().query("delete from relay_breaker"); });

describe("the server's relay refusing us", () => {
  it("a refused login holds the mail (paused), tells the administrators once (a plain note), and sends once fixed", async () => {
    behaviour = relayRefusal("535 5.7.8 Authentication failed", "AUTH PLAIN", "EAUTH");
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "far@remote.example", subject: "Wrong relay password" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    expect(await runQueue("mail.deliver", 5)).toEqual(["retry", "retry", "retry", "retry", "retry"]);
    expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "deferred", lastError: OUTGOING_PAUSED });
    expect(await sendState(alice.ctx, messageId)).toMatchObject({ state: "held", paused: true });
    expect(await bounces()).toBe(0);
    const notes = await getDb().select().from(schema.notifications).where(eq(schema.notifications.kind, "admin.sending_stopped"));
    expect(notes).toHaveLength(1);
    // Tenth audit: organizations get a plain note, never the relay's answer (that is the operator's).
    expect(notes[0]).toMatchObject({ userId: alice.userId, title: ADMIN_RELAY_HELD, body: ADMIN_RELAY_HELD_BODY });
    setLanguage("de");
    expect(translateServerMessage(ADMIN_RELAY_HELD)).toMatch(/Serverbetreiber/);
    setLanguage("en");

    behaviour = (to) => ({ accepted: to, rejected: [] });
    // The relay isn't tried again before its pause is over (relay-breaker.ts): end it.
    await getPool().query("update relay_breaker set refused_until = now() - interval '1 second'");
    await runQueue("mail.deliver");
    expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "sent" });
    expect(await sendState(alice.ctx, messageId)).toMatchObject({ state: "sent" });
  });

  it("a sender refused at MAIL FROM by the relay is about that sender: retried, then failed an hour after sending (tenth audit)", async () => {
    behaviour = relayRefusal("550 5.7.1 Sender not permitted", "MAIL FROM", "EENVELOPE");
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "far@remote.example", subject: "Sender refused" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    await runQueue("mail.deliver", 2);
    expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "deferred", lastError: "550 5.7.1 Sender not permitted" });
    expect(await bounces()).toBe(0);
    await getDb().update(m).set({ sentAt: new Date(Date.now() - GIVE_UP_EARLY_AFTER_MS - 60_000) }).where(eq(m.id, messageId));
    await runQueue("mail.deliver", 2);
    expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "failed" });
    expect(await bounces()).toBe(1);
  });

  it("direct delivery: a receiving server refusing our sender is retried like any temporary refusal", async () => {
    behaviour = (to) => ({ accepted: [], rejected: to.map((address) => ({ address, response: "550 5.7.1 Sender not permitted", permanent: false, giveUpEarly: true })) });
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "far@remote.example", subject: "Direct refusal" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    await getDb().update(m).set({ sentAt: new Date(Date.now() - 2 * GIVE_UP_EARLY_AFTER_MS) }).where(eq(m.id, messageId));
    expect(await runQueue("mail.deliver", 3)).toEqual(["retry", "retry", "retry"]);
    expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "deferred", lastError: "550 5.7.1 Sender not permitted" });
    expect(await bounces()).toBe(0);
  });
});

describe("the sender's own SMTP account (Send mail as)", () => {
  it("a refused login is given up an hour after sending (not after a few attempts) and the sender gets a bounce", async () => {
    await getDb().insert(schema.sendAsAddresses).values({
      mailboxId: alice.ctx.mailboxId, address: alice.ctx.address, displayName: "Alice", verifiedAt: new Date(),
      smtpHost: "smtp.example", smtpPort: 587, smtpSecurity: "starttls", smtpUsername: "alice", smtpPasswordEnc: encryptSecret("x"),
    }).onConflictDoNothing();
    ownSmtp = () => { throw Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535, response: "535 5.7.8 Username and Password not accepted", command: "AUTH PLAIN" }); };
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "far@remote.example", subject: "Own SMTP" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    expect(await runQueue("mail.deliver", 4)).toEqual(["retry", "retry", "retry", "retry"]);
    expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "deferred" });
    await getDb().update(m).set({ sentAt: new Date(Date.now() - GIVE_UP_EARLY_AFTER_MS - 60_000) }).where(eq(m.id, messageId));
    expect(await runQueue("mail.deliver", 2)).toEqual(["done"]);
    expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "failed" });
    expect(await bounces()).toBe(1);
    await getDb().delete(schema.sendAsAddresses).where(eq(schema.sendAsAddresses.mailboxId, alice.ctx.mailboxId));
  });
});

describe("one press of Send, repeated", () => {
  it("the same key again is answered with the first send, after it was sent too; nothing new is drafted", async () => {
    const key = crypto.randomUUID();
    const first = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Lost answer" }), { undoSeconds: 0, sendKey: key });
    await runQueue("mail.send");
    const again = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Lost answer" }), { undoSeconds: 0, sendKey: key });
    expect(again).toMatchObject({ messageId: first.messageId, repeated: true, undoSeconds: 0 });
    expect((await getPool().query("select count(*)::int as n from messages where subject = 'Lost answer'")).rows[0].n).toBe(1);
  });

  it("two copies at once send one message, and both get its id", async () => {
    const key = crypto.randomUUID();
    const [a, b] = await Promise.all([
      sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Twice at once" }), { undoSeconds: 30, sendKey: key }),
      sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Twice at once" }), { undoSeconds: 30, sendKey: key }),
    ]);
    expect(a.messageId).toBe(b.messageId);
    expect((await getPool().query("select count(*)::int as n from messages where subject = 'Twice at once'")).rows[0].n).toBe(1);
  });

  it("a send refused inside its transaction leaves no claim behind (the key works again)", async () => {
    const key = crypto.randomUUID();
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Draft twice" }), { undoSeconds: 30 });
    // The same draft sent again with a new key while it is in the Outbox: refused, and that key isn't kept.
    await expect(sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Draft twice", draftId: messageId }), { undoSeconds: 0, sendKey: key }))
      .rejects.toMatchObject({ code: "conflict" });
    expect((await getPool().query("select count(*)::int as n from mail_once")).rows[0].n).toBe(0);
    expect(ALREADY_SENT).toMatch(/already being sent/);
  });
});

describe("what the sender is told", () => {
  it("a local recipient's copy not marked yet doesn't hold the message; a failed one does", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose({ to: alice.ctx.address, subject: "To myself" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    const [d] = await deliveriesOf(messageId);
    expect(d).toBeTruthy();
    // As if the immediate attempt hadn't happened: queued, with its safety-net job waiting.
    await getDb().update(schema.deliveries).set({ state: "queued" }).where(eq(schema.deliveries.id, d!.id));
    const job = (await getPool().query("select count(*)::int as n from jobs where queue = 'mail.deliver_local'")).rows[0].n as number;
    if (!job) await getPool().query("insert into jobs (queue, payload, run_at) values ('mail.deliver_local', $1, now() + interval '1 minute')", [JSON.stringify({ messageId, deliveryIds: [d!.id], mailFrom: alice.ctx.address })]);
    expect(await sendState(alice.ctx, messageId)).toMatchObject({ state: "sent" });
    await getDb().update(schema.deliveries).set({ state: "deferred", lastError: "451 4.3.0 Local delivery failed" }).where(eq(schema.deliveries.id, d!.id));
    expect(await sendState(alice.ctx, messageId)).toMatchObject({ state: "held", deferred: true });
  });
});

describe("sending again after a dead worker", () => {
  it("a last-attempt send job whose run put the message back in Drafts no longer blocks sending it again", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Crashed" }), { undoSeconds: 0 });
    const [job] = await claimJobs(["mail.send"], "dead", 1);
    await getPool().query("update jobs set attempts = max_attempts where id = $1", [job!.id]);
    // What returnToDrafts did before the worker died: back in Drafts, and the "Couldn't send" notification.
    const drafts = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, alice.ctx.mailboxId), eq(schema.folders.kind, "drafts")) });
    await getDb().update(m).set({ folderId: drafts!.id, scheduledSendAt: null }).where(eq(m.id, messageId));
    await getDb().insert(schema.notifications).values({ userId: alice.userId, kind: "mail.send_failed", title: "Couldn't send \"Crashed\"", body: "It is back in Drafts.", link: `message:${alice.ctx.mailboxId}:${messageId}` });
    const again = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Crashed", draftId: messageId }), { undoSeconds: 0 });
    expect(again.messageId).toBe(messageId);
    expect((await getPool().query("select status from jobs where id = $1", [job!.id])).rows[0].status).toBe("failed");
    expect((await getPool().query("select count(*)::int as n from jobs where queue = 'mail.send' and status = 'pending' and dedupe_key = $1", [messageId])).rows[0].n).toBe(1);
  });
});

describe("administrators' alerts", () => {
  it("relay problems go to the organization's super administrators; the daily claim commits with the notifications", async () => {
    expect(await alertAdminsOnce(alice.ctx.orgId, "relay_refused", new Date(), "535 nope")).toBe(true);
    expect(await alertAdminsOnce(alice.ctx.orgId, "relay_refused", new Date(), "535 nope")).toBe(false);
    const role = (await getPool().query("select role from org_members where user_id = $1", [alice.userId])).rows[0].role;
    expect(role).toBe("super_admin");
    // A failure while telling them leaves no claim behind: the next call tries again.
    await getPool().query("delete from mail_once");
    const bad = "00000000-0000-0000-0000-00000000000z"; // not a uuid: the query fails inside the transaction
    await expect(alertAdminsOnce(bad, "relay")).rejects.toThrow();
    expect((await getPool().query("select count(*)::int as n from mail_once")).rows[0].n).toBe(0);
  });
});
