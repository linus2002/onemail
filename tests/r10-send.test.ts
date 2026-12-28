/**
 * Tenth audit, sending and smart views: the relay refusing our login pauses everyone's attempts (one probe at a time,
 * a growing pause) and mail held too long fails with a bounce; organizations get a plain note, the operator the
 * details; local deliveries are marked on their row; a send key whose send was undone doesn't answer for it again;
 * Feedback-ID words match whole parts only; cut stored headers don't count as "no one-click unsubscribe".
 */
import "./helpers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drainJobs, resetDb, resetRelayBreaker, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { cancelSend, sendMessage, sendState, type ComposeInput } from "@/server/mail/compose-service";
import { heldTooLong, OUTGOING_PAUSED, refusalKind, setTransport, type SmtpSendResult, type Transport } from "@/server/mail/delivery";
import { relayBackoffMs, relayRefusing } from "@/server/mail/relay-breaker";
import { ADMIN_RELAY_HELD, alertOperatorOnce } from "@/server/mail/sending-alerts";
import { classifyMessage, storedHeadersComplete } from "@/server/mail/smart-views";
import { systemStatus } from "@/server/admin/status";
import type { AdminCtx } from "@/server/admin/admin";
import { claimJobs, runJob } from "@/server/platform/jobs";
import { handlers } from "@/server/jobs/handlers";
import { getDb, getPool, schema } from "@/server/db";
import { inboundTlsMissing } from "@/server/platform/heartbeat";

const PW = "a-very-strong-password";
const m = schema.messages;
let alice: { userId: string; ctx: MailboxContext };

let calls = 0;
let behaviour: (to: string[]) => SmtpSendResult = (to) => ({ accepted: to, rejected: [] });
const transport: Transport = { async send(_raw, env) { calls++; return behaviour(env.to); }, paused: () => null };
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
const deliveriesOf = (messageId: string) => getDb().select().from(schema.deliveries).where(eq(schema.deliveries.messageId, messageId));
const bounces = async () => (await getPool().query("select count(*)::int as n from jobs where queue = 'mail.bounce'")).rows[0].n as number;
const loginRefused = () => { throw Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535, response: "535 5.7.8 Authentication failed", command: "AUTH PLAIN" }); };
const breaker = async () => (await getPool().query("select failures, refused_until, probe_at from relay_breaker where id = 1")).rows[0] as { failures: number; refused_until: Date; probe_at: Date | null } | undefined;
/** Sends one message to a remote address and runs its send job: a mail.deliver job is waiting. */
async function sendRemote(subject: string) {
  const { messageId } = await sendMessage(alice.ctx, compose({ to: "far@remote.example", subject }), { undoSeconds: 0 });
  await runQueue("mail.send");
  return messageId;
}

beforeAll(async () => {
  await resetDb();
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  await verifyDomains();
  const mb = (await listAccessibleMailboxes(a.user.id))[0]!;
  alice = { userId: a.user.id, ctx: await requireMailbox(a.user.id, mb.id, "send") };
});
afterAll(async () => { await resetRelayBreaker(); delete process.env.OPERATOR_EMAIL; delete process.env.RELAY_HOLD_MAX_HOURS; });
beforeEach(async () => {
  behaviour = (to) => ({ accepted: to, rejected: [] });
  calls = 0;
  await drainJobs();
  await getPool().query("delete from jobs");
  await getPool().query("delete from mail_once");
  await getDb().delete(schema.notifications);
  await resetRelayBreaker();
});

describe("the relay refusing our login", () => {
  it("the pause grows 5, 10, 20, 40 minutes, then an hour", () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => relayBackoffMs(n) / 60_000)).toEqual([5, 10, 20, 40, 60, 60]);
    expect(refusalKind({ code: "EAUTH", responseCode: 535, response: "535 5.7.8 Authentication failed", command: "AUTH PLAIN" })).toBe("auth");
    expect(refusalKind({ code: "EENVELOPE", responseCode: 550, response: "550 5.7.1 Sender not permitted", command: "MAIL FROM" })).toBe("sender");
    expect(refusalKind({ code: "ECONNECTION", message: "refused" })).toBeNull();
  });

  it("held deliveries don't connect during the pause; one probe tries after it, and its success sends the rest", async () => {
    behaviour = loginRefused;
    const first = await sendRemote("First");
    expect(await runQueue("mail.deliver", 1)).toEqual(["retry"]);
    expect(calls).toBe(1);
    expect(await breaker()).toMatchObject({ failures: 1 });
    expect(await relayRefusing()).toBe(true);

    // Another message during the pause: held at once, without trying the relay.
    const second = await sendRemote("Second");
    expect(await runQueue("mail.deliver", 3)).toEqual(["retry", "retry", "retry", "retry", "retry", "retry"]);
    expect(calls).toBe(1);
    for (const id of [first, second]) expect((await deliveriesOf(id))[0]).toMatchObject({ state: "deferred", lastError: OUTGOING_PAUSED });
    expect(await sendState(alice.ctx, second)).toMatchObject({ state: "held", paused: true });

    // The pause is over and the relay still refuses: one probe, and a longer pause (10 minutes).
    await getPool().query("update relay_breaker set refused_until = now() - interval '1 second'");
    await runQueue("mail.deliver", 1);
    expect(calls).toBe(2);
    const b = (await breaker())!;
    expect(b.failures).toBe(2);
    expect(b.probe_at).toBeNull();
    expect(new Date(b.refused_until).getTime() - Date.now()).toBeGreaterThan(9 * 60_000);

    // Fixed: the next probe gets through, the pause ends and every held message goes.
    behaviour = (to) => ({ accepted: to, rejected: [] });
    await getPool().query("update relay_breaker set refused_until = now() - interval '1 second'");
    await runQueue("mail.deliver");
    expect(await breaker()).toMatchObject({ failures: 0 });
    expect(await relayRefusing()).toBe(false);
    for (const id of [first, second]) expect((await deliveriesOf(id))[0]).toMatchObject({ state: "sent" });
    expect(calls).toBe(4);
    expect(await bounces()).toBe(0);
  });

  it("mail held longer than RELAY_HOLD_MAX_HOURS after sending fails, and the sender gets a bounce", async () => {
    process.env.RELAY_HOLD_MAX_HOURS = "72";
    behaviour = loginRefused;
    const id = await sendRemote("Held too long");
    expect(await runQueue("mail.deliver", 1)).toEqual(["retry"]);
    await getDb().update(m).set({ sentAt: new Date(Date.now() - 73 * 3600_000) }).where(eq(m.id, id));
    expect(await runQueue("mail.deliver", 1)).toEqual(["done"]);
    expect((await deliveriesOf(id))[0]).toMatchObject({ state: "failed", lastError: heldTooLong(72) });
    expect(await bounces()).toBe(1);
    expect(await sendState(alice.ctx, id)).toMatchObject({ state: "sent" });
  });

  it("Admin console → Status shows the plain held note, not the relay's answer", async () => {
    behaviour = loginRefused;
    await sendRemote("Status");
    await runQueue("mail.deliver", 1);
    const status = await systemStatus({ orgId: alice.ctx.orgId } as AdminCtx);
    expect(status.problems.map((p) => p.text)).toContain(ADMIN_RELAY_HELD);
    expect(JSON.stringify(status.problems)).not.toMatch(/535|SMTP_RELAY/);
  });

  it("the operator gets the relay's answer by email (OPERATOR_EMAIL) once a day", async () => {
    process.env.OPERATOR_EMAIL = "alice@acme.test";
    expect(await alertOperatorOnce("relay_refused", "535 5.7.8 Authentication failed")).toBe(true);
    expect(await alertOperatorOnce("relay_refused", "535 5.7.8 Authentication failed")).toBe(false);
    expect((await getPool().query("select count(*)::int as n from jobs where queue = 'account.email'")).rows[0].n).toBe(1);
    delete process.env.OPERATOR_EMAIL;
  });
});

describe("the sender's sending status", () => {
  it("local deliveries are marked on their row; one not delivered yet doesn't hold the message", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose({ to: `${alice.ctx.address}, far@remote.example`, subject: "Mixed" }), { undoSeconds: 0 });
    const [job] = await claimJobs(["mail.send"], "test", 1);
    await runJob(job!, handlers["mail.send"]!);
    const rows = await deliveriesOf(messageId);
    expect(rows.map((d) => [d.recipient.toLowerCase(), d.local]).sort()).toEqual([[alice.ctx.address.toLowerCase(), true], ["far@remote.example", false]].sort());
    await runQueue("mail.deliver");
    // Put the local copy back to "queued" (as right after sending): still "sent".
    await getDb().update(schema.deliveries).set({ state: "queued" }).where(eq(schema.deliveries.local, true));
    expect(await sendState(alice.ctx, messageId)).toMatchObject({ state: "sent" });
  });

  it("a send key whose send was undone (back in Drafts) doesn't answer for it: the request goes ahead", async () => {
    const key = crypto.randomUUID();
    const first = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Undone" }), { undoSeconds: 30, sendKey: key });
    await cancelSend(alice.ctx, first.messageId);
    const again = await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Undone", draftId: first.messageId }), { undoSeconds: 30, sendKey: key });
    expect(again.repeated).toBeUndefined();
    expect(await sendState(alice.ctx, again.messageId)).toMatchObject({ state: "waiting" });
    // Repeated now: answered with this send.
    expect(await sendMessage(alice.ctx, compose({ to: "x@remote.example", subject: "Undone" }), { undoSeconds: 30, sendKey: key })).toMatchObject({ messageId: again.messageId, repeated: true });
  });
});

describe("smart views", () => {
  const h = (pairs: [string, string][]) => pairs.map(([k, v]) => [k, `${k}: ${v}`] as const);
  it("Feedback-ID words count as whole parts only", () => {
    const base: [string, string][] = [["List-Unsubscribe", "<https://x.example/u>"], ["List-Unsubscribe-Post", "List-Unsubscribe=One-Click"]];
    const subject = "Reset your password";
    expect(classifyMessage(h([...base, ["Feedback-ID", "campaign:accountmarketing:esp"]]), "news@shop.example", { subject })).toBe("newsletter");
    expect(classifyMessage(h([...base, ["Feedback-ID", "reorder-promo:shop"]]), "news@shop.example", { subject })).toBe("newsletter");
    expect(classifyMessage(h([...base, ["Feedback-ID", "password-reset:shop:esp"]]), "news@shop.example", { subject })).toBe("notification");
    expect(classifyMessage(h([...base, ["Feedback-ID", "1:account:shop"]]), "news@shop.example", { subject })).toBe("notification");
  });

  it("headers cut when stored don't count as 'no one-click unsubscribe'", () => {
    const received = Array.from({ length: 200 }, (_, i): [string, string] => ["Received", `from hop${i}`]);
    const headers = h([["Return-Path", "<b@shop.example>"], ...received, ["List-Unsubscribe", "<https://x.example/u>"]]);
    expect(storedHeadersComplete(headers)).toBe(false);
    expect(classifyMessage(headers, "news@shop.example", { subject: "Reset your password" })).toBe("notification");
    expect(classifyMessage(headers, "news@shop.example", { subject: "Reset your password", headersComplete: false })).toBe("newsletter");
    expect(storedHeadersComplete(h([["List-Unsubscribe", "<https://x.example/u>"]]))).toBe(true);
  });
});

describe("MTA-STS downgrade", () => {
  it("only when every running inbound SMTP instance has no TLS", async () => {
    await getPool().query("delete from service_heartbeats where instance like 'r10-%'");
    const beat = (instance: string, problem: string | null) => getPool().query(
      "insert into service_heartbeats (instance, kind, host, started_at, last_seen_at, tls_problem) values ($1, 'smtp', 'h', now(), now(), $2)", [instance, problem]);
    try {
      await getPool().query("delete from service_heartbeats where kind = 'smtp'");
      await beat("r10-a", "unreadable");
      await beat("r10-b", null);
      expect(await inboundTlsMissing()).toBe(false);
      await getPool().query("update service_heartbeats set tls_problem = 'unreadable' where instance = 'r10-b'");
      expect(await inboundTlsMissing()).toBe(true);
    } finally {
      await getPool().query("delete from service_heartbeats where instance like 'r10-%'");
    }
    expect(await inboundTlsMissing()).toBe(false);
  });
});
