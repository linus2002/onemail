import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { adminContext } from "@/server/admin/admin";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { systemStatus } from "@/server/admin/status";
import { getDb, getPool, schema } from "@/server/db";

let ctx: Awaited<ReturnType<typeof adminContext>>;
let mailboxId: string;

beforeAll(async () => {
  await resetDb();
  await getPool().query("truncate service_heartbeats");
  const r = await register({ orgName: "St", domain: "st.test", localPart: "sam", displayName: "Sam", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await adminContext(r.user.id);
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
});

describe("status page", () => {
  it("says when no worker runs, and which domains need setting up", async () => {
    const s = await systemStatus(ctx);
    expect(s.overall).toBe("critical");
    expect(s.problems[0]).toMatchObject({ level: "critical", text: expect.stringContaining("No worker is running") });
    expect(s.services.find((x) => x.kind === "worker")).toMatchObject({ running: 0, lastSeenAt: null });
    expect(s.domains).toEqual([{ name: "st.test", issue: "not verified" }]);
  });

  it("sees running services, a queue falling behind and mail stuck in delivery", async () => {
    const now = new Date();
    await getDb().insert(schema.serviceHeartbeats).values([
      { instance: "worker:a:1", kind: "worker", host: "a", startedAt: now, lastSeenAt: now },
      { instance: "smtp:a:2", kind: "smtp", host: "a", startedAt: now, lastSeenAt: new Date(now.getTime() - 10 * 60_000) },
    ]);
    await getDb().insert(schema.jobs).values({ queue: "mail.deliver", payload: {}, runAt: new Date(now.getTime() - 30 * 60_000) });
    const [msg] = await getDb().insert(schema.messages).values({ mailboxId, folderId: (await getDb().query.folders.findFirst())!.id, subject: "Stuck", direction: "outbound", receivedAt: now, sentAt: new Date(now.getTime() - 7 * 3600_000) }).returning();
    await getDb().insert(schema.deliveries).values({ messageId: msg!.id, recipient: "x@far.example", state: "deferred", lastError: "451 4.7.1 Greylisted" });
    const s = await systemStatus(ctx);
    expect(s.services.find((x) => x.kind === "worker")!.running).toBe(1);
    expect(s.services.find((x) => x.kind === "smtp")).toMatchObject({ running: 0, lastSeenAt: expect.any(Date) });
    const texts = s.problems.map((p) => p.text).join("\n");
    expect(texts).toContain("The incoming mail service stopped");
    expect(texts).toMatch(/job queue is 30 minutes behind/);
    expect(texts).toMatch(/1 outgoing message is waiting to be delivered, for 7 hours \(451 4\.7\.1 Greylisted\)/);
    // The admin console translates the template and fills in the values.
    expect(s.problems.find((p) => p.key?.startsWith("1 outgoing message"))).toMatchObject({ key: "1 outgoing message is waiting to be delivered, for {hours} hours ({reason}).", vars: { hours: 7, reason: "451 4.7.1 Greylisted" } });
    expect(texts).not.toContain("No worker is running");
    expect(s.deliveries).toMatchObject({ waiting: 1, waitingReasons: [{ reason: "451 4.7.1 Greylisted", n: 1 }] });
  });

  it("says when incoming mail runs without TLS (its heartbeat reports it)", async () => {
    const now = new Date();
    await getDb().insert(schema.serviceHeartbeats).values({ instance: "smtp:b:3", kind: "smtp", host: "b", startedAt: now, lastSeenAt: now, tlsProblem: "unreadable" });
    try {
      const s = await systemStatus(ctx);
      expect(s.services.find((x) => x.kind === "smtp")).toMatchObject({ running: 1, tlsProblem: "unreadable" });
      expect(s.problems).toContainEqual(expect.objectContaining({ level: "critical", text: expect.stringContaining("Incoming mail (SMTP) is running without TLS: its certificate") }));
    } finally {
      await getPool().query("delete from service_heartbeats where instance = 'smtp:b:3'");
    }
  });
});
