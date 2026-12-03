import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { cancelSend, sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { nextOccurrence, repeatRule } from "@/server/mail/send-repeat";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

let ctx: MailboxContext;
const sent: string[] = [];
const compose = (over: Partial<ComposeInput>): ComposeInput => ({
  from: ctx.address, to: "team@far.example", cc: "", bcc: "", subject: "Weekly report", html: "<p>hi</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
const outbox = async () => {
  const f = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, ctx.mailboxId), eq(schema.folders.kind, "outbox")) });
  return getDb().select().from(schema.messages).where(eq(schema.messages.folderId, f!.id));
};

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { sent.push(...env.to); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Rep", domain: "rep.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
});

describe("next occurrence", () => {
  const tz = "America/New_York";
  it("keeps the wall-clock time across daylight saving and skips weekends", () => {
    const fri = new Date("2026-03-06T14:00:00Z"); // Friday 09:00 New York (EST)
    const daily = repeatRule({ freq: "daily" }, fri, tz);
    const weekly = nextOccurrence(fri, repeatRule({ freq: "weekly" }, fri, tz))!;
    expect(weekly.toISOString()).toBe("2026-03-13T13:00:00.000Z"); // DST began March 8: still 09:00 local
    expect(nextOccurrence(weekly, repeatRule({ freq: "weekly" }, fri, tz))!.toISOString()).toBe("2026-03-20T13:00:00.000Z");
    expect(nextOccurrence(fri, daily)!.toISOString()).toBe("2026-03-07T14:00:00.000Z");
    expect(nextOccurrence(fri, repeatRule({ freq: "weekdays" }, fri, tz))!.toISOString()).toBe("2026-03-09T13:00:00.000Z"); // Monday, after the change
  });

  it("uses the last day of short months and honours the end", () => {
    const jan31 = new Date("2026-01-31T14:00:00Z");
    const monthly = repeatRule({ freq: "monthly" }, jan31, tz);
    const feb = nextOccurrence(jan31, monthly)!;
    expect(feb.toISOString().slice(0, 10)).toBe("2026-02-28");
    expect(nextOccurrence(feb, monthly)!.toISOString().slice(0, 10)).toBe("2026-03-31");
    expect(nextOccurrence(jan31, repeatRule({ freq: "monthly", endsOn: "2026-02-15" }, jan31, tz))).toBeNull();
    expect(nextOccurrence(jan31, { ...repeatRule({ freq: "daily", count: 2 }, jan31, tz), remaining: 0 })).toBeNull();
  });
});

describe("recurring scheduled send", () => {
  it("queues the next copy each time one is sent, and stops after the count", async () => {
    const at = new Date(Math.ceil((Date.now() + 3600_000) / 60_000) * 60_000); // whole minutes, as the UI schedules
    const rule = repeatRule({ freq: "daily", count: 3 }, at, "UTC");
    await sendMessage(ctx, compose({}), { undoSeconds: 0, scheduledAt: at, repeat: rule });
    expect(await outbox()).toHaveLength(1);
    await drainJobs(1); // first send; the next copy is queued for tomorrow
    let waiting = await outbox();
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.scheduledSendAt!.getTime()).toBe(at.getTime() + 86400_000);
    expect(waiting[0]!.messageIdHeader).toBeNull();
    expect(waiting[0]!.sendRepeat?.remaining).toBe(1);
    await drainJobs(1); // second
    waiting = await outbox();
    expect(waiting[0]!.sendRepeat?.remaining).toBe(0);
    await drainJobs(); // third and last
    expect(await outbox()).toHaveLength(0);
    const sentCopies = await getDb().select({ h: schema.messages.messageIdHeader }).from(schema.messages)
      .where(and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, "Weekly report")));
    expect(sentCopies).toHaveLength(3);
    expect(new Set(sentCopies.map((c) => c.h)).size).toBe(3); // each send has its own Message-ID
  });

  it("cancelling the waiting copy stops the series", async () => {
    const at = new Date(Math.ceil((Date.now() + 3600_000) / 60_000) * 60_000);
    await sendMessage(ctx, compose({ subject: "Standup" }), { undoSeconds: 0, scheduledAt: at, repeat: repeatRule({ freq: "weekdays" }, at, "UTC") });
    await drainJobs(1);
    const [next] = await outbox();
    await cancelSend(ctx, next!.id);
    const draft = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, next!.id) });
    expect(draft?.sendRepeat).toBeNull();
    expect(await outbox()).toHaveLength(0);
  });
});
