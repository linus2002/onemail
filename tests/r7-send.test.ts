/**
 * Seventh audit, sending: stuck Outbox mail returns to Drafts when its send job fails for good on paths the handler
 * can't settle (stale worker, time limit), relay login / connection failures are temporary, a relay that isn't set up
 * pauses deliveries without using up their attempts, and the same draft can't be sent twice at once.
 */
import "./helpers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb, resetRelayBreaker, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { saveDraft, sendMessage, sendState, sendingStatus, type ComposeInput } from "@/server/mail/compose-service";
import { errInfo, OUTGOING_PAUSED, setTransport, type SmtpSendResult, type Transport } from "@/server/mail/delivery";
import { claimJobs, onFinalFailure, recoverStaleJobs, releaseJobs, runJob } from "@/server/platform/jobs";
import { handlers, returnStuckOutbox, SEND_STOPPED } from "@/server/jobs/handlers";
import { getDb, getPool, schema } from "@/server/db";
import { setLanguage } from "@/client/i18n";
import { translateServerMessage } from "@/client/apps/server-messages";

const PW = "a-very-strong-password";
const m = schema.messages;
let alice: { userId: string; ctx: MailboxContext };

const calls: string[][] = [];
let behaviour: (to: string[]) => SmtpSendResult = (to) => ({ accepted: to, rejected: [] });
let pausedBy: string | null = null;
const transport: Transport = {
  async send(_raw, env) { calls.push(env.to); return behaviour(env.to); },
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
const sendJobOf = async (messageId: string) => (await getPool().query("select * from jobs where queue = 'mail.send' and dedupe_key = $1 order by created_at desc limit 1", [messageId])).rows[0];
const failedNotes = () => getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, alice.userId), eq(schema.notifications.kind, "mail.send_failed")));

beforeAll(async () => {
  await resetDb();
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  await verifyDomains();
  const mb = (await listAccessibleMailboxes(a.user.id))[0]!;
  alice = { userId: a.user.id, ctx: await requireMailbox(a.user.id, mb.id, "send") };
});
beforeEach(async () => {
  calls.length = 0;
  behaviour = (to) => ({ accepted: to, rejected: [] });
  pausedBy = null;
  await drainJobs();
  await getDb().delete(schema.notifications);
});
afterEach(() => setLanguage("en"));

describe("a send job that fails for good outside its handler", () => {
  it("a worker that died during the last attempt: the message goes back to Drafts and the sender is told", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Crashed" }), { undoSeconds: 0 });
    const [job] = await claimJobs(["mail.send"], "dead-worker", 1);
    expect(job).toBeTruthy();
    await getPool().query("update jobs set attempts = max_attempts, locked_at = now() - interval '1 hour' where id = $1", [job!.id]);
    await recoverStaleJobs();
    expect((await sendJobOf(messageId)).status).toBe("failed");
    expect(await folderKindOf(messageId)).toBe("drafts");
    const [note] = await failedNotes();
    expect(note).toMatchObject({ title: "Couldn't send \"Crashed\"", body: `It is back in Drafts. ${SEND_STOPPED}` });
  });

  it("a run past its time limit on the last attempt calls the queue's final-failure hook", async () => {
    const seen: string[] = [];
    onFinalFailure("test.hang", async (p) => { seen.push(String(p.n)); });
    await getPool().query("insert into jobs (queue, payload, run_at, max_attempts) values ('test.hang', '{\"n\":7}', now(), 1)");
    const before = process.env.JOB_TIMEOUT_MINUTES;
    process.env.JOB_TIMEOUT_MINUTES = String(100 / 60_000); // 100 ms
    try {
      const [job] = await claimJobs(["test.hang"], "test", 1);
      expect(await runJob(job!, () => new Promise(() => undefined))).toBe("failed");
      await new Promise((r) => setTimeout(r, 600)); // the grace period, then the abandoned run is recorded
    } finally {
      if (before === undefined) delete process.env.JOB_TIMEOUT_MINUTES; else process.env.JOB_TIMEOUT_MINUTES = before;
    }
    expect(seen).toEqual(["7"]);
    expect((await getPool().query("select status from jobs where queue = 'test.hang'")).rows[0].status).toBe("failed");
  });

  it("maintenance returns Outbox mail with no send job left, well after its time, to Drafts", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Lost job" }), { undoSeconds: 0 });
    await getPool().query("update jobs set status = 'failed', finished_at = now() where queue = 'mail.send' and dedupe_key = $1", [messageId]);
    expect(await returnStuckOutbox()).toBe(0); // not late enough yet
    await getDb().update(m).set({ scheduledSendAt: new Date(Date.now() - 30 * 60_000) }).where(eq(m.id, messageId));
    expect(await returnStuckOutbox()).toBe(1);
    expect(await folderKindOf(messageId)).toBe("drafts");
    expect(await failedNotes()).toHaveLength(1);
  });

  it("a worker shutting down gives back the attempt its claim counted", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Shutdown" }), { undoSeconds: 0 });
    const [job] = await claimJobs(["mail.send"], "stopping", 1);
    expect(job!.attempts).toBe(1);
    await releaseJobs([job!.id], "stopping");
    expect(await sendJobOf(messageId)).toMatchObject({ status: "pending", attempts: 0 });
    await drainJobs();
    expect(await folderKindOf(messageId)).toBe("sent");
  });
});

describe("relay failures that aren't about the recipients", () => {
  it("only a 5xx answer to RCPT TO or DATA is permanent", () => {
    // Not bounced at once; given up after a few attempts instead (tests/r8-send.test.ts).
    expect(errInfo({ code: "EAUTH", responseCode: 535, response: "535 5.7.8 Authentication failed", command: "AUTH PLAIN" })).toMatchObject({ permanent: false, giveUpEarly: true });
    expect(errInfo({ code: "ECONNECTION", responseCode: 554, response: "554 No SMTP service here", command: "CONN" }).permanent).toBe(false);
    expect(errInfo({ code: "EPROTOCOL", responseCode: 530, response: "530 Must issue STARTTLS first", command: "MAIL FROM" }).permanent).toBe(false);
    expect(errInfo({ code: "EENVELOPE", responseCode: 553, response: "553 Sender not allowed", command: "MAIL FROM" }).permanent).toBe(false);
    expect(errInfo({ code: "ETIMEDOUT", message: "Timeout" }).permanent).toBe(false);
    expect(errInfo({ code: "EENVELOPE", responseCode: 550, response: "550 5.1.1 No such user", command: "RCPT TO" }).permanent).toBe(true);
    expect(errInfo({ code: "EMESSAGE", responseCode: 554, response: "554 5.7.1 Message rejected", command: "DATA" }).permanent).toBe(true);
    expect(errInfo({ code: "EENVELOPE", responseCode: 450, response: "450 Mailbox busy", command: "RCPT TO" }).permanent).toBe(false);
  });

  it("a relay refusing our login defers every recipient instead of bouncing them", async () => {
    behaviour = () => { throw Object.assign(new Error("Invalid login: 535 5.7.8 Authentication failed"), { code: "EAUTH", responseCode: 535, response: "535 5.7.8 Authentication failed", command: "AUTH PLAIN" }); };
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "a@remote.example, b@remote.example", subject: "Bad login" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    expect(await runQueue("mail.deliver", 1)).toEqual(["retry"]);
    expect((await deliveriesOf(messageId)).map((d) => d.state)).toEqual(["deferred", "deferred"]);
    behaviour = (to) => ({ accepted: to, rejected: [] });
    await resetRelayBreaker(); // tenth audit: the relay isn't tried again before its pause is over
    await runQueue("mail.deliver");
    expect((await deliveriesOf(messageId)).every((d) => d.state === "sent")).toBe(true);
  });
});

describe("a relay that isn't set up", () => {
  it("holds deliveries without using up attempts, shows senders a plain note, and sends once it is fixed", async () => {
    pausedBy = "Outbound mail is set to go through a relay (OUTBOUND_MODE=relay) but SMTP_RELAY_HOST is not configured";
    const { messageId } = await sendMessage(alice.ctx, compose({ to: "far@remote.example", subject: "Paused" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    // Far more rounds than its 12 attempts: never failed, never bounced.
    const outcomes = await runQueue("mail.deliver", 20);
    expect(outcomes).toHaveLength(20);
    expect(new Set(outcomes)).toEqual(new Set(["retry"]));
    const job = (await getPool().query("select status, attempts, last_error from jobs where queue = 'mail.deliver' order by created_at desc limit 1")).rows[0];
    expect(job).toMatchObject({ status: "pending", attempts: 0 });
    expect(job.last_error).toMatch(/SMTP_RELAY_HOST/); // the details stay with the job (and Admin console → Status)
    const [d] = await deliveriesOf(messageId);
    expect(d).toMatchObject({ state: "deferred", lastError: OUTGOING_PAUSED });
    expect(calls).toEqual([]);

    pausedBy = null;
    await runQueue("mail.deliver");
    expect((await deliveriesOf(messageId))[0]!.state).toBe("sent");
  });
});

describe("sending the same draft twice at once", () => {
  it("only one send goes through: one job, the signature added once", async () => {
    await getDb().update(schema.domains).set({ disclaimer: { text: "CONFIDENTIAL", externalOnly: false } }).where(eq(schema.domains.orgId, alice.ctx.orgId));
    const { id } = await saveDraft(alice.ctx, compose({ to: "x@remote.example", subject: "Twice" }));
    const input = compose({ to: "x@remote.example", subject: "Twice", draftId: id });
    const results = await Promise.allSettled([sendMessage(alice.ctx, input, { undoSeconds: 30 }), sendMessage(alice.ctx, input, { undoSeconds: 30 })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "conflict" });
    expect((await getPool().query("select count(*)::int as n from jobs where queue = 'mail.send' and dedupe_key = $1", [id])).rows[0].n).toBe(1);
    const msg = await getDb().query.messages.findFirst({ where: eq(m.id, id) });
    expect(msg!.htmlBody!.split("CONFIDENTIAL")).toHaveLength(2);
    // And once it is sent, sending it again is refused.
    await drainJobs();
    await expect(sendMessage(alice.ctx, input, { undoSeconds: 0 })).rejects.toMatchObject({ code: "conflict" });
    await getDb().update(schema.domains).set({ disclaimer: null }).where(eq(schema.domains.orgId, alice.ctx.orgId));
  });
});

describe("what the sender is shown", () => {
  it("the send answer counts the undo delay by the server's clock, and the state follows the message", async () => {
    const r = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Undo" }), { undoSeconds: 10 });
    expect(r.undoSeconds).toBeGreaterThanOrEqual(9);
    expect(r.undoSeconds).toBeLessThanOrEqual(10);
    expect(await sendState(alice.ctx, r.messageId)).toMatchObject({ state: "waiting", overdue: false });
    await getDb().update(m).set({ scheduledSendAt: new Date(Date.now() - 5 * 60_000) }).where(eq(m.id, r.messageId));
    expect(await sendState(alice.ctx, r.messageId)).toMatchObject({ state: "waiting", overdue: true });
    await drainJobs();
    expect(await sendState(alice.ctx, r.messageId)).toMatchObject({ state: "sent", overdue: false });
  });

  it("whether a worker is running comes from the service heartbeats", async () => {
    await getDb().delete(schema.serviceHeartbeats);
    expect(await sendingStatus()).toMatchObject({ workerRunning: false });
    await getDb().insert(schema.serviceHeartbeats).values({ instance: "worker:test:1", kind: "worker", host: "test", startedAt: new Date(), lastSeenAt: new Date() });
    expect(await sendingStatus()).toMatchObject({ workerRunning: true });
    await getDb().delete(schema.serviceHeartbeats);
  });

  it("the failed-send notification and the paused note are translated", () => {
    setLanguage("de");
    expect(translateServerMessage("Couldn't send \"Quarterly report\"")).toBe("„Quarterly report“ konnte nicht gesendet werden");
    expect(translateServerMessage(`It is back in Drafts. ${SEND_STOPPED}`)).toBe("Sie ist wieder in den Entwürfen. Der Versand wurde vor dem Abschluss angehalten. Versuchen Sie es erneut.");
    expect(translateServerMessage(OUTGOING_PAUSED)).toBe("Ausgehende E-Mails wurden vom Server angehalten; Ihr Administrator wurde benachrichtigt.");
  });
});
