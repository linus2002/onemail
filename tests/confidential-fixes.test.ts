import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { BOUNCE_QUEUE, deliverAccountEmail, setTransport } from "@/server/mail/delivery";
import { NOTICE_ATTEMPTS, sendCode, verifyCode } from "@/server/mail/confidential";
import { PermanentJobError } from "@/server/platform/jobs";
import { getDb, schema } from "@/server/db";

let ctx: MailboxContext;
const outgoing: { raw: string; to: string[] }[] = [];
let failing = false;
const compose = (over: Partial<ComposeInput>): ComposeInput => ({ from: "ann@conf2.test", to: "bob@far.example", cc: "", bcc: "", subject: "Pay", html: "<p>Secret</p>",
  plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over } as ComposeInput);
const tokenIn = (raw: string) => /\/secure\/([A-Za-z0-9_-]{20,})/.exec(raw.replace(/=\r?\n/g, ""))?.[1] ?? "";

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Conf2", domain: "conf2.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
  setTransport({ async send(raw, env) {
    if (failing) throw Object.assign(new Error("421 down"), { responseCode: 421 });
    outgoing.push({ raw: raw.toString("latin1"), to: env.to }); return { accepted: env.to, rejected: [] };
  } });
});

describe("confidential mail fixes", () => {
  it("parallel wrong guesses can't get past the five-try limit", async () => {
    await sendMessage(ctx, compose({ subject: "Guarded", to: "carol@far.example", confidential: { expiresDays: 1, passcode: true } }), { undoSeconds: 0 });
    await drainJobs();
    const token = tokenIn(outgoing.find((o) => o.raw.includes("Confidential: Guarded"))!.raw);
    await sendCode(token);
    await drainJobs();
    const code = /Your code: (\d{6})/.exec(outgoing.at(-1)!.raw)?.[1]!;
    const wrong = code === "111111" ? "222222" : "111111";
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => verifyCode(token, wrong)));
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    const link = (await getDb().query.secureLinks.findFirst({ where: eq(schema.secureLinks.recipient, "carol@far.example") }))!;
    expect(link.codeTries).toBe(5);
    // The right code no longer helps: tries are used up.
    await expect(verifyCode(token, code)).rejects.toThrow(/Too many/);
  }, 180_000);

  it("retries a notice for many hours, then bounces to the sender", async () => {
    await sendMessage(ctx, compose({ subject: "Undeliverable", to: "zed@far.example", confidential: { expiresDays: 1, passcode: false } }), { undoSeconds: 0 });
    failing = true;
    try {
      await expect(drainJobs()).rejects.toThrow(/account\.email retry/);
      const job = (await getDb().select().from(schema.jobs).where(and(eq(schema.jobs.queue, "account.email"), eq(schema.jobs.status, "pending"))))[0]!;
      expect(job.maxAttempts).toBe(NOTICE_ATTEMPTS);
      const p = job.payload as { from: string; to: string; orgId: string; rawEnc: string; notice: { messageId: string } };
      // Not given up at attempt 6 any more.
      const mid = await deliverAccountEmail(p, 6, NOTICE_ATTEMPTS).then(() => null, (e: unknown) => e);
      expect(mid).not.toBeInstanceOf(PermanentJobError);
      const last = await deliverAccountEmail(p, NOTICE_ATTEMPTS, NOTICE_ATTEMPTS).then(() => null, (e: unknown) => e);
      expect(last).toBeInstanceOf(PermanentJobError);
      await getDb().update(schema.jobs).set({ status: "failed" }).where(eq(schema.jobs.id, job.id));
    } finally { failing = false; }
    const bounce = (await getDb().select().from(schema.jobs).where(eq(schema.jobs.queue, BOUNCE_QUEUE)))
      .find((j) => JSON.stringify(j.payload).includes("zed@far.example"));
    expect(bounce).toBeTruthy();
    expect(JSON.stringify(bounce!.payload)).toMatch(/notice \(with its link\) couldn't be delivered/);
  }, 180_000);
});
