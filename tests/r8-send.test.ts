/**
 * Eighth audit, sending: the sender isn't told "sent" while delivery is held, login / sender refusals are given up
 * after a few attempts, moving a message back to Drafts is locked and notifies once, a send can't strand a message in
 * the Outbox, shutdowns can't hand a job back forever, paused deliveries resume when the worker starts, the worker
 * reports the relay state, administrators are told, failure notifications translate, and a Send press is sent once.
 */
import "./helpers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { SendCryptoError, sendMessage, sendState, sendingStatus, SEND_STILL_SETTLING, type ComposeInput } from "@/server/mail/compose-service";
import { errInfo, OUTGOING_PAUSED, resumePausedDeliveries, setTransport, type SmtpSendResult, type Transport } from "@/server/mail/delivery";
import { claimJobs, enqueue, MAX_FREE_RELEASES, recoverStaleJobs, releaseJobs, RequeueJobError, runJob } from "@/server/platform/jobs";
import { handlers, returnStuckOutbox, SEND_CRYPTO_FAILED, SEND_FAILED, SEND_STOPPED, sendFailedTitle, sendFailureReason } from "@/server/jobs/handlers";
import { ADMIN_SEE_STATUS, ADMIN_WORKER_DOWN, alertAdminsOnce } from "@/server/mail/sending-alerts";
import { getDb, getPool, schema } from "@/server/db";
import { setLanguage } from "@/client/i18n";
import { translateServerMessage } from "@/client/apps/server-messages";

const PW = "a-very-strong-password";
const m = schema.messages;
let alice: { userId: string; ctx: MailboxContext };

let behaviour: (to: string[]) => SmtpSendResult = (to) => ({ accepted: to, rejected: [] });
let pausedBy: string | null = null;
const transport: Transport = {
  async send(_raw, env) { return behaviour(env.to); },
  paused: () => pausedBy,
};
setTransport(transport);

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
const folderKindOf = async (messageId: string) => {
  const msg = await getDb().query.messages.findFirst({ where: eq(m.id, messageId) });
  return (await getDb().query.folders.findFirst({ where: eq(schema.folders.id, msg!.folderId) }))!.kind;
};
const deliveriesOf = (messageId: string) => getDb().select().from(schema.deliveries).where(eq(schema.deliveries.messageId, messageId));
const failedNotes = () => getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, alice.userId), eq(schema.notifications.kind, "mail.send_failed")));

beforeAll(async () => {
  await resetDb();
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  await verifyDomains();
  const mb = (await listAccessibleMailboxes(a.user.id))[0]!;
  alice = { userId: a.user.id, ctx: await requireMailbox(a.user.id, mb.id, "send") };
});
beforeEach(async () => {
  behaviour = (to) => ({ accepted: to, rejected: [] });
  pausedBy = null;
  await drainJobs();
  await getPool().query("delete from jobs");
  await getDb().delete(schema.notifications);
});
afterEach(() => setLanguage("en"));

describe("what the sender is told after the message left the Outbox", () => {
  it("held while outgoing mail is paused, then sent once it goes", async () => {
    pausedBy = "Outbound mail is set to go through a relay (OUTBOUND_MODE=relay) but SMTP_RELAY_HOST is not configured";
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "far@remote.example", subject: "Held" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    await runQueue("mail.deliver", 1);
    expect(await folderKindOf(messageId)).toBe("sent");
    expect(await sendState(alice.ctx, messageId)).toMatchObject({ state: "held", paused: true });
    pausedBy = null;
    await runQueue("mail.deliver");
    const s = await sendState(alice.ctx, messageId);
    expect(s).toMatchObject({ state: "sent", overdue: false });
    expect(Math.abs(Date.parse(s.serverTime) - Date.now())).toBeLessThan(5000);
  });

  it("held (put off) while a receiving server defers it", async () => {
    behaviour = (to) => ({ accepted: [], rejected: to.map((address) => ({ address, response: "451 4.7.1 Try later", permanent: false })) });
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "far@remote.example", subject: "Deferred" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    await runQueue("mail.deliver", 1);
    expect(await sendState(alice.ctx, messageId)).toMatchObject({ state: "held", paused: false, deferred: true });
  });
});

describe("refusals that won't pass by themselves", () => {
  it("a login refused and a sender refused at MAIL FROM are given up early; connection problems are not", () => {
    expect(errInfo({ code: "EAUTH", responseCode: 535, response: "535 5.7.8 Authentication failed", command: "AUTH PLAIN" }).giveUpEarly).toBe(true);
    expect(errInfo({ code: "EENVELOPE", responseCode: 550, response: "550 5.7.1 Sender not permitted", command: "MAIL FROM" })).toMatchObject({ permanent: false, giveUpEarly: true });
    expect(errInfo({ code: "EENVELOPE", responseCode: 553, response: "553 5.1.8 Sender domain does not exist", command: "MAIL FROM" }).giveUpEarly).toBe(true);
    expect(errInfo({ code: "EENVELOPE", responseCode: 451, response: "451 4.7.1 Greylisted", command: "MAIL FROM" }).giveUpEarly).toBe(false);
    expect(errInfo({ code: "ECONNECTION", responseCode: 554, response: "554 No SMTP service here", command: "CONN" }).giveUpEarly).toBe(false);
    expect(errInfo({ code: "ETIMEDOUT", message: "Timeout" }).giveUpEarly).toBe(false);
    expect(errInfo({ code: "ETLS", message: "TLS failed" }).giveUpEarly).toBe(false);
  });

  // Ninth audit: the server's relay refusing our login is the server's setting: held (never bounced), see r9-send.test.ts.
  it("a relay refusing our login holds the delivery without using attempts, and nobody gets a bounce", async () => {
    behaviour = () => { throw Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535, response: "535 5.7.8 Authentication failed", command: "AUTH PLAIN" }); };
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "a@remote.example", subject: "Bad login" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    const outcomes = await runQueue("mail.deliver", 10);
    expect(outcomes.every((o) => o === "retry")).toBe(true);
    const [d] = await deliveriesOf(messageId);
    expect(d).toMatchObject({ state: "deferred", lastError: OUTGOING_PAUSED });
    expect((await getPool().query("select count(*)::int as n from jobs where queue = 'mail.bounce'")).rows[0].n).toBe(0);
    expect((await getPool().query("select attempts from jobs where queue = 'mail.deliver'")).rows[0].attempts).toBe(0);
  });
});

describe("moving a message back to Drafts", () => {
  it("the sweep and a second sweep notify once; a message with a send job again stays", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Stuck" }), { undoSeconds: 0 });
    await getPool().query("update jobs set status = 'failed', finished_at = now() where queue = 'mail.send' and dedupe_key = $1", [messageId]);
    await getDb().update(m).set({ scheduledSendAt: new Date(Date.now() - 30 * 60_000) }).where(eq(m.id, messageId));
    const [a, b] = await Promise.all([returnStuckOutbox(), returnStuckOutbox()]);
    expect(a + b).toBe(1);
    expect(await failedNotes()).toHaveLength(1);
    expect(await folderKindOf(messageId)).toBe("drafts");

    // In the Outbox again with a job waiting: the final-failure hook of an older job leaves it.
    const again = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Stuck", draftId: messageId }), { undoSeconds: 60 });
    // An older send job of it, left by a dead worker on its last attempt: recovering it runs the final-failure hook.
    await getPool().query(`insert into jobs (queue, payload, status, attempts, max_attempts, locked_at, locked_by) values ('mail.send', $1, 'running', 3, 3, now() - interval '1 hour', 'dead')`,
      [JSON.stringify({ mailboxId: alice.ctx.mailboxId, messageId: again.messageId })]);
    await recoverStaleJobs();
    expect(await folderKindOf(messageId)).toBe("outbox");
    expect(await failedNotes()).toHaveLength(1);
  });

  it("a send run finding the message no longer in the Outbox sends nothing", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Moved" }), { undoSeconds: 0 });
    const [job] = await claimJobs(["mail.send"], "test", 1);
    const drafts = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, alice.ctx.mailboxId), eq(schema.folders.kind, "drafts")) });
    await getDb().update(m).set({ folderId: drafts!.id }).where(eq(m.id, messageId));
    expect(await runJob(job!, handlers["mail.send"]!)).toBe("done");
    expect(await folderKindOf(messageId)).toBe("drafts");
    expect(await deliveriesOf(messageId)).toHaveLength(0);
  });

  it("the notification's texts translate, details and a missing subject included", () => {
    expect(sendFailedTitle("")).toBe("Couldn't send a message with no subject");
    expect(sendFailureReason(new Error(SEND_STOPPED))).toBe(SEND_STOPPED);
    expect(sendFailureReason(new SendCryptoError("no certificate"))).toBe(`${SEND_CRYPTO_FAILED} Details: no certificate`);
    expect(sendFailureReason(new Error("ECONNRESET"))).toBe(`${SEND_FAILED} Details: ECONNRESET`);
    setLanguage("de");
    expect(translateServerMessage(sendFailedTitle(""))).toBe("Eine Nachricht ohne Betreff konnte nicht gesendet werden");
    expect(translateServerMessage(`It is back in Drafts. ${SEND_FAILED} Details: ECONNRESET`))
      .toBe("Sie ist wieder in den Entwürfen. Beim Senden ist ein Fehler aufgetreten. Versuchen Sie es erneut. Details: ECONNRESET");
    expect(translateServerMessage(SEND_STILL_SETTLING)).toBe("Diese Nachricht wird noch verarbeitet. Versuchen Sie es gleich noch einmal.");
    expect(translateServerMessage(ADMIN_WORKER_DOWN)).toMatch(/Sendedienst/);
    expect(translateServerMessage(ADMIN_SEE_STATUS)).toMatch(/Verwaltungskonsole/);
  });
});

describe("a send that couldn't be queued", () => {
  it("enqueue says whether it queued; a re-send while the old job still runs is refused and stays in Drafts", async () => {
    expect(await enqueue("test.q", {}, { dedupeKey: "k1" })).toBe(true);
    expect(await enqueue("test.q", {}, { dedupeKey: "k1" })).toBe(false);
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Settling" }), { undoSeconds: 0 });
    await claimJobs(["mail.send"], "slow", 1); // still "running"
    const drafts = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, alice.ctx.mailboxId), eq(schema.folders.kind, "drafts")) });
    await getDb().update(m).set({ folderId: drafts!.id }).where(eq(m.id, messageId)); // its last attempt put it back
    await expect(sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Settling", draftId: messageId }), { undoSeconds: 0 }))
      .rejects.toMatchObject({ code: "conflict", message: SEND_STILL_SETTLING });
    expect(await folderKindOf(messageId)).toBe("drafts");
  });
});

describe("the job engine", () => {
  it(`a shutdown hands the attempt back only ${MAX_FREE_RELEASES} times`, async () => {
    await enqueue("test.long", {});
    for (let i = 0; i < MAX_FREE_RELEASES + 2; i++) {
      const [job] = await claimJobs(["test.long"], "w", 1);
      await releaseJobs([job!.id], "w");
    }
    const row = (await getPool().query("select attempts, releases from jobs where queue = 'test.long'")).rows[0];
    expect(row).toMatchObject({ attempts: 2, releases: MAX_FREE_RELEASES + 2 });
  });

  it("RequeueJobError puts the job back later without counting the attempt", async () => {
    await enqueue("test.requeue", {}, { maxAttempts: 2 });
    const [job] = await claimJobs(["test.requeue"], "w", 1);
    const before = Date.now();
    expect(await runJob(job!, async () => { throw new RequeueJobError("waiting for the admin", 60_000); })).toBe("retry");
    const row = (await getPool().query("select status, attempts, run_at, last_error from jobs where queue = 'test.requeue'")).rows[0];
    expect(row).toMatchObject({ status: "pending", attempts: 0, last_error: "waiting for the admin" });
    expect(new Date(row.run_at).getTime()).toBeGreaterThanOrEqual(before + 55_000);
  });
});

describe("relay settings and the worker", () => {
  it("deliveries held by the relay settings run at once when the fixed worker starts", async () => {
    pausedBy = "relay not configured";
    await sendMessage(alice.ctx, compose({ to: "far@remote.example", subject: "Resume" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    await runQueue("mail.deliver", 1);
    const later = () => getPool().query("select count(*)::int as n from jobs where queue = 'mail.deliver' and status = 'pending' and run_at > now()").then((r) => r.rows[0].n as number);
    expect(await later()).toBe(1);
    expect(await resumePausedDeliveries()).toBe(0); // still paused
    pausedBy = null;
    expect(await resumePausedDeliveries()).toBe(1);
    expect(await later()).toBe(0);
  });

  it("sending status follows what the running worker reports, and tells administrators once a day when none runs", async () => {
    await getDb().delete(schema.serviceHeartbeats);
    await getPool().query("delete from mail_once");
    expect(await sendingStatus(alice.ctx.orgId)).toMatchObject({ workerRunning: false });
    expect(await sendingStatus(alice.ctx.orgId)).toMatchObject({ workerRunning: false });
    const notes = await getDb().select().from(schema.notifications).where(eq(schema.notifications.kind, "admin.sending_stopped"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ userId: alice.userId, title: ADMIN_WORKER_DOWN, body: ADMIN_SEE_STATUS });
    expect(await alertAdminsOnce(alice.ctx.orgId, "relay")).toBe(true);
    expect(await alertAdminsOnce(alice.ctx.orgId, "relay")).toBe(false);

    await getDb().insert(schema.serviceHeartbeats).values({ instance: "worker:test:1", kind: "worker", host: "test", startedAt: new Date(), lastSeenAt: new Date(), outgoingPaused: true });
    expect(await sendingStatus()).toMatchObject({ workerRunning: true, outgoingPaused: true });
    await getDb().update(schema.serviceHeartbeats).set({ outgoingPaused: false });
    expect(await sendingStatus()).toMatchObject({ workerRunning: true, outgoingPaused: false });
    await getDb().delete(schema.serviceHeartbeats);
  });
});

describe("one press of Send", () => {
  it("the same send key twice sends once; a send that failed gives its key back", async () => {
    const key = crypto.randomUUID();
    const first = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Once" }), { undoSeconds: 30, sendKey: key });
    // Ninth audit: the repeat is answered with the first send (not refused).
    expect(await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Once" }), { undoSeconds: 30, sendKey: key })).toMatchObject({ messageId: first.messageId, repeated: true });
    expect((await getPool().query("select count(*)::int as n from messages where subject = 'Once'")).rows[0].n).toBe(1);
    expect(first.messageId).toBeTruthy();

    const other = crypto.randomUUID();
    await expect(sendMessage(alice.ctx, compose({ to: "", subject: "No one" }), { undoSeconds: 0, sendKey: other })).rejects.toMatchObject({ code: "invalid_input" });
    await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "No one" }), { undoSeconds: 30, sendKey: other });
  });
});
