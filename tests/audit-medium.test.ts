/** Regression tests for the audit's medium and low findings that don't need outside servers. */
import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { applyAction } from "@/server/mail/mailbox-service";
import { parseMergeCsv } from "@/server/mail/mail-merge";
import { listMatch } from "@/server/access/imap";
import { isInternalAddress } from "@/server/migration/source";
import { claimJobs, enqueue, recoverStaleJobs, runJob } from "@/server/platform/jobs";
import { tokenAllowedRoute } from "@/server/api/tokens";
import { getDb, schema } from "@/server/db";

let userId: string, mailboxId: string;
beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Med", domain: "med.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
});

describe("IMAP LIST wildcards", () => {
  it("match like the RFC says, in bounded time for hostile patterns", () => {
    expect(listMatch("*", "Work/Reports")).toBe(true);
    expect(listMatch("%", "Work/Reports")).toBe(false);
    expect(listMatch("Work/%", "Work/Reports")).toBe(true);
    expect(listMatch("W*s", "Work/Reports")).toBe(true);
    expect(listMatch("inbox", "inbox")).toBe(true);
    const started = Date.now();
    expect(listMatch(`${"*".repeat(30)}x`, "a".repeat(200))).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("internal addresses", () => {
  it("sees IPv4 inside IPv6 (mapped, compatible, NAT64)", () => {
    for (const a of ["::ffff:10.0.0.1", "64:ff9b::10.0.0.1", "64:ff9b::a00:1", "::10.0.0.1", "::1", "fd00::1", "169.254.169.254"]) expect(isInternalAddress(a), a).toBe(true);
    for (const a of ["::ffff:8.8.8.8", "64:ff9b::808:808", "2001:4860::8888", "8.8.8.8"]) expect(isInternalAddress(a), a).toBe(false);
  });
});

describe("mail merge files", () => {
  it("refuse too many columns, and stop at the recipient limit", () => {
    const wide = `Email,${Array.from({ length: 300 }, (_, i) => `c${i}`).join(",")}\na@x.test${",".repeat(300)}\n`;
    expect(() => parseMergeCsv(wide)).toThrow(/at most 200 columns/);
    const many = `Email\n${Array.from({ length: 2500 }, (_, i) => `p${i}@x.test`).join("\n")}\n`;
    expect(() => parseMergeCsv(many)).toThrow(/at most 2000 recipients/);
  });
});

describe("API tokens", () => {
  it("can't change filters (they can forward mail)", () => {
    expect(tokenAllowedRoute("mailboxes/:mb/filters")).toBe(false);
    expect(tokenAllowedRoute("mailboxes/:mb/filters/:id")).toBe(false);
    expect(tokenAllowedRoute("mailboxes/:mb/messages")).toBe(true);
  });
  it("can't make large-file download links (they outlive the token), but can list and remove them", () => {
    expect(tokenAllowedRoute("mailboxes/:mb/large-files", "POST")).toBe(false);
    expect(tokenAllowedRoute("mailboxes/:mb/large-files/:id/chunk", "PUT")).toBe(false);
    expect(tokenAllowedRoute("mailboxes/:mb/large-files/:id/finish", "POST")).toBe(false);
    expect(tokenAllowedRoute("mailboxes/:mb/large-files", "GET")).toBe(true);
    expect(tokenAllowedRoute("mailboxes/:mb/large-files/:id", "DELETE")).toBe(true);
  });
});

describe("copying messages", () => {
  it("is refused when the copies wouldn't fit", async () => {
    const folder = (await getDb().query.folders.findFirst({ where: eq(schema.folders.mailboxId, mailboxId) }))!;
    const [msg] = await getDb().insert(schema.messages).values({ mailboxId, folderId: folder.id, subject: "Big", sizeBytes: 900, direction: "inbound" }).returning();
    await getDb().update(schema.mailboxes).set({ quotaBytes: 1000, usedBytes: 900 }).where(eq(schema.mailboxes.id, mailboxId));
    await expect(applyAction(mailboxId, [msg!.id], { op: "copy", folderId: folder.id }, { userId })).rejects.toThrow(/isn't enough space/);
  });
});

describe("jobs", () => {
  it("a job that keeps killing its worker fails for good once its attempts are used", async () => {
    await enqueue("audit.crash", { n: 1 }, { maxAttempts: 2 });
    for (let i = 0; i < 2; i++) {
      const [job] = await claimJobs(["audit.crash"], "w1", 1);
      expect(job).toBeTruthy();
      // The worker "dies": the job stays running until it is taken as stale.
      await getDb().update(schema.jobs).set({ lockedAt: new Date(Date.now() - 3600_000) }).where(eq(schema.jobs.id, job!.id));
      await recoverStaleJobs();
    }
    const row = (await getDb().query.jobs.findFirst({ where: eq(schema.jobs.queue, "audit.crash") }))!;
    expect(row.status).toBe("failed");
  });

  it("a job that never finishes gives its slot back and is retried", async () => {
    process.env.JOB_TIMEOUT_MINUTES = "0.002"; // about 120 ms
    try {
      await enqueue("audit.hang", { n: 1 });
      const [job] = await claimJobs(["audit.hang"], "w1", 1);
      let aborted = false;
      const outcome = await runJob(job!, (_p, ctx) => new Promise(() => { ctx.signal?.addEventListener("abort", () => { aborted = true; }); }));
      expect(outcome).toBe("retry");
      expect(aborted).toBe(true);
      const row = async () => (await getDb().query.jobs.findFirst({ where: eq(schema.jobs.id, job!.id) }))!;
      // Held while the abandoned run might still be working (so its retry can't run alongside it)…
      expect((await row()).status).toBe("running");
      // …and back in the queue once another time limit has passed without it settling.
      await new Promise((r) => setTimeout(r, 400));
      expect(await row()).toMatchObject({ status: "pending", lastError: expect.stringMatching(/Ran longer than/) });
    } finally { delete process.env.JOB_TIMEOUT_MINUTES; }
  });

  it("a timed-out run that finishes later counts as done, not run again", async () => {
    process.env.JOB_TIMEOUT_MINUTES = "0.002"; // about 120 ms
    try {
      await enqueue("audit.late", { n: 1 });
      const [job] = await claimJobs(["audit.late"], "w1", 1);
      const outcome = await runJob(job!, () => new Promise((r) => setTimeout(() => r(undefined), 200)));
      expect(outcome).toBe("retry");
      await new Promise((r) => setTimeout(r, 300));
      expect((await getDb().query.jobs.findFirst({ where: eq(schema.jobs.id, job!.id) }))!.status).toBe("done");
    } finally { delete process.env.JOB_TIMEOUT_MINUTES; }
  });

  it("a run that lost its claim doesn't overwrite the outcome", async () => {
    await enqueue("audit.slow", { n: 1 });
    const [job] = await claimJobs(["audit.slow"], "w1", 1);
    // Taken as stale and claimed by another worker while the first is still running.
    await getDb().update(schema.jobs).set({ status: "running", lockedBy: "w2" }).where(eq(schema.jobs.id, job!.id));
    await runJob(job!, async () => undefined);
    expect((await getDb().query.jobs.findFirst({ where: eq(schema.jobs.id, job!.id) }))!.status).toBe("running");
  });
});
