import "./helpers";
import { utimes } from "node:fs/promises";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { cancelSend, sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { deliverRemote, isNullMx, relayRequiresTls, setTransport, type SmtpSendResult } from "@/server/mail/delivery";
import { claimJobs, runJob } from "@/server/platform/jobs";
import { handlers } from "@/server/jobs/handlers";
import { blobStore, LocalBlobStore, setBlobStore, storageDir, type BlobStore } from "@/server/platform/storage";
import { referencedAmong, releaseBlobs, sweepBlobs } from "@/server/platform/blob-gc";
import { getDb, getPool, schema } from "@/server/db";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };
type Person = { userId: string; ctx: MailboxContext };
let alice: Person, bob: Person;
const m = schema.messages;

type Mode = "ok" | "throw" | ((to: string[]) => SmtpSendResult);
let mode: Mode = "ok";
const calls: string[][] = [];
setTransport({
  async send(_raw, env) {
    calls.push(env.to);
    if (mode === "throw") throw new Error("SMTP_RELAY_HOST is not configured; outbound mail cannot be delivered");
    if (typeof mode === "function") return mode(env.to);
    return { accepted: env.to, rejected: [] };
  },
});

/** Blob store that can be told to fail reads or writes, to simulate a crash at a given step. */
class FlakyStore implements BlobStore {
  failGets = 0;
  failPuts = 0;
  constructor(private inner: LocalBlobStore) {}
  put(d: Buffer) { if (this.failPuts > 0) { this.failPuts--; return Promise.reject(new Error("disk unavailable")); } return this.inner.put(d); }
  get(k: string) { if (this.failGets > 0) { this.failGets--; return Promise.reject(new Error("disk unavailable")); } return this.inner.get(k); }
  stream(k: string) { return this.inner.stream(k); }
  exists(k: string) { return this.inner.exists(k); }
  delete(k: string) { return this.inner.delete(k); }
  modifiedAt(k: string) { return this.inner.modifiedAt(k); }
  list() { return this.inner.list(); }
}
const store = new FlakyStore(new LocalBlobStore(storageDir()));
setBlobStore(store);

const compose = (p: Person, over: Partial<ComposeInput>): ComposeInput => ({
  from: p.ctx.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
async function person(userId: string): Promise<Person> {
  const mb = (await listAccessibleMailboxes(userId))[0]!;
  return { userId, ctx: await requireMailbox(userId, mb.id, "send") };
}
/** Runs one queue's due jobs until each has succeeded or failed for good; returns the outcomes. */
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
const inboxSubjects = async (p: Person) => (await getDb().select({ subject: m.subject }).from(m).where(and(eq(m.mailboxId, p.ctx.mailboxId), eq(m.direction, "inbound")))).map((r) => r.subject);

beforeAll(async () => {
  await resetDb();
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: PW }, client);
  const adminCtx = await adminContext(a.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, a.org.id) }))!.id;
  await verifyDomains();
  alice = await person(a.user.id);
  bob = await person((await acceptInvitation((await createInvitation(adminCtx, { displayName: "bob", localPart: "bob", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id);
});
beforeEach(() => {
  mode = "ok";
  calls.length = 0;
  store.failGets = 0;
  store.failPuts = 0;
});

describe("remote delivery that never succeeds", () => {
  it("records the error on every attempt, then fails the recipients and bounces to the sender", async () => {
    mode = "throw";
    const { messageId } = await sendMessage(alice.ctx, compose(alice, { to: "far@remote.example", subject: "Nowhere to go" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    expect(await runQueue("mail.deliver", 1)).toEqual(["retry"]);
    let [d] = await deliveriesOf(messageId);
    expect(d).toMatchObject({ state: "deferred", lastError: expect.stringMatching(/SMTP_RELAY_HOST is not configured/) });

    const outcomes = await runQueue("mail.deliver");
    expect(outcomes.at(-1)).toBe("done"); // last attempt settles the deliveries instead of throwing
    expect(outcomes.length).toBe(11);
    [d] = await deliveriesOf(messageId);
    expect(d).toMatchObject({ state: "failed", lastError: expect.stringMatching(/SMTP_RELAY_HOST/) });
    await drainJobs(); // the bounce is its own (retried) job
    expect(await inboxSubjects(alice)).toContain("Undelivered Mail Returned to Sender: Nowhere to go");
  });

  it("requires TLS for a relay unless it is on this machine or explicitly opted out", () => {
    expect(relayRequiresTls({ SMTP_RELAY_HOST: "smtp.example.com", SMTP_RELAY_SECURE: false })).toBe(true);
    expect(relayRequiresTls({ SMTP_RELAY_HOST: "smtp.example.com", SMTP_RELAY_SECURE: true })).toBe(false);
    expect(relayRequiresTls({ SMTP_RELAY_HOST: "127.0.0.1", SMTP_RELAY_SECURE: false })).toBe(false);
    expect(relayRequiresTls({ SMTP_RELAY_HOST: "localhost", SMTP_RELAY_SECURE: false })).toBe(false);
  });

  it("treats a null MX as a domain that accepts no mail", () => {
    expect(isNullMx([{ exchange: "" }])).toBe(true);
    expect(isNullMx([{ exchange: "." }])).toBe(true);
    expect(isNullMx([{ exchange: "mx.example.com" }])).toBe(false);
    expect(isNullMx([])).toBe(false);
  });
});

describe("per-recipient outcomes", () => {
  it("retries only the recipients that were deferred", async () => {
    mode = (to) => ({ accepted: to.filter((t) => t.startsWith("yes@")), rejected: to.filter((t) => !t.startsWith("yes@")).map((address) => ({ address, response: "451 4.4.1 try later", permanent: false })) });
    const { messageId } = await sendMessage(alice.ctx, compose(alice, { to: "yes@one.example, later@two.example", subject: "Two domains" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    expect(await runQueue("mail.deliver", 1)).toEqual(["retry"]);
    const states = Object.fromEntries((await deliveriesOf(messageId)).map((d) => [d.recipient, d.state]));
    expect(states).toEqual({ "yes@one.example": "sent", "later@two.example": "deferred" });
    mode = "ok";
    calls.length = 0;
    await runQueue("mail.deliver");
    expect(calls).toEqual([["later@two.example"]]); // the accepted one isn't sent twice
    expect((await deliveriesOf(messageId)).every((d) => d.state === "sent")).toBe(true);
  });

  it("picks up recipients left 'sending' by a worker that died mid-send", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose(alice, { to: "crash@remote.example", subject: "Crashed" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    const [d] = await deliveriesOf(messageId);
    await getDb().update(schema.deliveries).set({ state: "sending" }).where(eq(schema.deliveries.id, d!.id));
    await deliverRemote({ messageId, deliveryIds: [d!.id] }, { attempt: 2 });
    expect((await deliveriesOf(messageId))[0]!.state).toBe("sent");
    expect(calls).toEqual([["crash@remote.example"]]);
  });
});

describe("local delivery", () => {
  it("is retried until done when it fails after the message moved to Sent", async () => {
    store.failGets = 1; // the immediate local delivery can't read the message
    const { messageId } = await sendMessage(alice.ctx, compose(alice, { to: "bob@acme.test", subject: "Local retry" }), { undoSeconds: 0 });
    await runQueue("mail.send");
    expect(await folderKindOf(messageId)).toBe("sent");
    expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "deferred", lastError: expect.stringMatching(/disk unavailable/) });
    expect(await inboxSubjects(bob)).not.toContain("Local retry");
    await drainJobs(); // the queued local delivery job
    expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "sent", lastError: null });
    expect((await inboxSubjects(bob)).filter((s) => s === "Local retry")).toHaveLength(1);
    await drainJobs();
    expect((await inboxSubjects(bob)).filter((s) => s === "Local retry")).toHaveLength(1); // never twice
  });

  it("bounces a full mailbox instead of reporting it sent", async () => {
    await getDb().update(schema.mailboxes).set({ quotaBytes: 1 }).where(eq(schema.mailboxes.id, bob.ctx.mailboxId));
    try {
      const { messageId } = await sendMessage(alice.ctx, compose(alice, { to: "bob@acme.test", subject: "Too full" }), { undoSeconds: 0 });
      await drainJobs();
      expect((await deliveriesOf(messageId))[0]).toMatchObject({ state: "bounced", remoteResponse: expect.stringMatching(/^552/) });
      expect((await inboxSubjects(alice)).filter((s) => s === "Undelivered Mail Returned to Sender: Too full")).toHaveLength(1);
    } finally {
      await getDb().update(schema.mailboxes).set({ quotaBytes: 10 * 1024 ** 3 }).where(eq(schema.mailboxes.id, bob.ctx.mailboxId));
    }
  });
});

describe("a send that fails for good", () => {
  it("goes back to Drafts and tells the sender", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose(alice, { to: "x@remote.example", subject: "Cannot build" }), { undoSeconds: 0 });
    store.failPuts = 100;
    const outcomes = await runQueue("mail.send");
    store.failPuts = 0;
    expect(outcomes.at(-1)).toBe("failed");
    expect(await folderKindOf(messageId)).toBe("drafts");
    const notes = await getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, alice.userId), eq(schema.notifications.kind, "mail.send_failed")));
    expect(notes.map((n) => n.title)).toContain('Couldn\'t send "Cannot build"');
  });

  it("can be cancelled when its send job has failed", async () => {
    const { messageId } = await sendMessage(alice.ctx, compose(alice, { to: "x@remote.example", subject: "Stuck" }), { undoSeconds: 60 });
    await getPool().query("update jobs set status = 'failed' where queue = 'mail.send' and dedupe_key = $1", [messageId]);
    await cancelSend(alice.ctx, messageId);
    expect(await folderKindOf(messageId)).toBe("drafts");
  });
});

describe("blob cleanup", () => {
  const age = async (key: string) => {
    const p = path.join(storageDir(), key.slice(0, 2), key.slice(2, 4), key);
    const old = new Date(Date.now() - 3 * 86400_000);
    await utimes(p, old, old);
  };

  it("deletes only blobs nothing references", async () => {
    const msg = await getDb().query.messages.findFirst({ where: and(eq(m.mailboxId, bob.ctx.mailboxId), eq(m.subject, "Local retry")) });
    const used = msg!.rawBlobKey!;
    const orphan = (await blobStore().put(Buffer.from(`orphan ${Date.now()}`))).key;
    await age(used);
    await age(orphan);
    expect([...(await referencedAmong([used, orphan]))]).toEqual([used]);
    expect(await releaseBlobs([used, orphan])).toBe(1);
    expect(await blobStore().exists(used)).toBe(true);
    expect(await blobStore().exists(orphan)).toBe(false);
  });

  it("the sweep keeps referenced and recent blobs, and removes the rest", async () => {
    const recent = (await blobStore().put(Buffer.from(`recent ${Date.now()}`))).key;
    const old = (await blobStore().put(Buffer.from(`old ${Date.now()}`))).key;
    await age(old);
    // Referenced only from JSON (organization branding) still counts.
    const logo = (await blobStore().put(Buffer.from(`logo ${Date.now()}`))).key;
    await age(logo);
    await getPool().query(`update organizations set branding = jsonb_build_object('logoKey', $1::text)`, [logo]);
    const sent = await getDb().query.messages.findFirst({ where: and(eq(m.mailboxId, alice.ctx.mailboxId), eq(m.subject, "Local retry")) });
    await age(sent!.rawBlobKey!);
    await sweepBlobs();
    expect(await blobStore().exists(recent)).toBe(true);
    expect(await blobStore().exists(old)).toBe(false);
    expect(await blobStore().exists(logo)).toBe(true);
    expect(await blobStore().exists(sent!.rawBlobKey!)).toBe(true);
  });
});
