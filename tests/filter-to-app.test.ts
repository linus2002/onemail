import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, getPool, schema } from "@/server/db";

let userId: string, mailboxId: string;
const deliver = (subject: string) => ingestRaw(Buffer.from(`From: billing@vendor.example\r\nTo: ann@app2.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nPay by Friday.\r\n`),
  { mailFrom: "billing@vendor.example", rcptTo: ["ann@app2.test"] }, { authenticator: async () => ({}) });

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "A2", domain: "app2.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  await getDb().insert(schema.filters).values({
    mailboxId, name: "Bills", direction: "incoming", match: "all", position: 0,
    conditions: [{ field: "subject", op: "contains", value: "Invoice" }],
    actions: [{ type: "add_task", dueInDays: 3, remindInHours: 24 }, { type: "add_note" }],
  });
});

describe("filter actions: task and note", () => {
  it("creates a task with a due date and a scheduled reminder, and a note, for the mailbox owner", async () => {
    const before = Date.now();
    await deliver("Invoice 77");
    await deliver("Lunch");
    await drainJobs();
    const tasks = await getDb().select().from(schema.tasks).where(eq(schema.tasks.userId, userId));
    expect(tasks.map((t) => t.title)).toEqual(["Invoice 77"]);
    expect(tasks[0]!.notes).toContain("Pay by Friday.");
    expect(tasks[0]!.dueAt!.getTime() - before).toBeGreaterThan(2.9 * 86400_000);
    expect(tasks[0]!.reminderAt!.getTime() - before).toBeGreaterThan(23.9 * 3600_000);
    // drainJobs runs the reminder right away: its email ("Task reminder: Invoice 77") matches the filter too,
    // but automatic mail never makes tasks, so there is still exactly one task (no reminder loop).
    const reminders = await getPool().query(`select 1 from jobs where queue = 'task.reminder' and status = 'done'`);
    expect(reminders.rows).toHaveLength(1);
    const reminderMail = await getPool().query(`select 1 from messages where mailbox_id = $1 and subject like 'Task reminder:%'`, [mailboxId]);
    expect(reminderMail.rows.length).toBeGreaterThan(0);
    const notes = await getDb().select().from(schema.notes).where(eq(schema.notes.userId, userId));
    expect(notes.map((n) => n.title)).toEqual(["Invoice 77"]);
  });
});
