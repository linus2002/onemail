import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { scheduleTaskReminder } from "@/server/apps/task-service";

let userId: string;
let mailboxId: string;
const soon = () => new Date(Date.now() + 60_000);

async function addTask(over: Partial<typeof schema.tasks.$inferInsert>) {
  const [t] = await getDb().insert(schema.tasks).values({ userId, title: "Pay invoice", reminderAt: soon(), ...over }).returning();
  await scheduleTaskReminder(t!);
  return t!;
}
const notes = (title: string) => getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, userId), eq(schema.notifications.title, `Task reminder: ${title}`)));
const mails = (title: string) => getDb().select().from(schema.messages).where(and(eq(schema.messages.mailboxId, mailboxId), like(schema.messages.subject, `Task reminder: ${title}%`)));

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Todo Org", domain: "todo.test", localPart: "tina", displayName: "Tina", password: "a-very-strong-password" }, { ip: null, userAgent: null });
  userId = r.user.id;
  mailboxId = r.mailbox.id;
});

describe("task reminders", () => {
  it("delivers a notification and an email by default", async () => {
    await addTask({ title: "Both" });
    await drainJobs();
    expect(await notes("Both")).toHaveLength(1);
    expect(await mails("Both")).toHaveLength(1);
  });

  it("respects notification-only and email-only", async () => {
    await addTask({ title: "NotifOnly", reminderVia: "notification" });
    await addTask({ title: "MailOnly", reminderVia: "email" });
    await drainJobs();
    expect([(await notes("NotifOnly")).length, (await mails("NotifOnly")).length]).toEqual([1, 0]);
    expect([(await notes("MailOnly")).length, (await mails("MailOnly")).length]).toEqual([0, 1]);
  });

  it("does not remind for completed tasks, and a changed reminder replaces the old one", async () => {
    const done = await addTask({ title: "Done" });
    await getDb().update(schema.tasks).set({ status: "completed" }).where(eq(schema.tasks.id, done.id));
    const moved = await addTask({ title: "Moved" });
    const [updated] = await getDb().update(schema.tasks).set({ reminderAt: new Date(Date.now() + 120_000) }).where(eq(schema.tasks.id, moved.id)).returning();
    await scheduleTaskReminder(updated!);
    await drainJobs();
    expect(await notes("Done")).toHaveLength(0);
    expect(await notes("Moved")).toHaveLength(1); // old job was a no-op, new one fired once
  });

  it("ignores reminders in the past", async () => {
    await addTask({ title: "Past", reminderAt: new Date(Date.now() - 3600_000) });
    await drainJobs();
    expect(await notes("Past")).toHaveLength(0);
  });
});
