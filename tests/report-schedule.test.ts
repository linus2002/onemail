import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation, type AdminCtx } from "@/server/admin/admin";
import { createGroup } from "@/server/admin/groups";
import { orgReport } from "@/server/admin/reports";
import { getReportSchedule, saveReportSchedule, sendReportNow, sendScheduledReports } from "@/server/admin/report-schedule";
import { recordStat } from "@/server/reports/stats";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ctx: AdminCtx, orgId: string, annMb: string, benMb: string;

const reportsIn = async (mailboxId: string) => getDb().select({ subject: schema.messages.subject, text: schema.messages.textBody }).from(schema.messages)
  .where(and(eq(schema.messages.mailboxId, mailboxId), like(schema.messages.subject, "%mail report%")));

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Rep", domain: "rep.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  orgId = r.org.id;
  ctx = await adminContext(r.user.id);
  annMb = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  const ben = (await acceptInvitation((await createInvitation(ctx, { displayName: "Ben", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  benMb = (await listAccessibleMailboxes(ben))[0]!.id;
  await createGroup(ctx, { name: "Sales", localPart: "sales", domainId }, [benMb]);
  await register({ orgName: "Other", domain: "other.test", localPart: "olga", displayName: "Olga", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  await recordStat(orgId, annMb, "received", 5);
  await recordStat(orgId, benMb, "received", 3);
  await recordStat(orgId, benMb, "sent", 2);
  await recordStat(orgId, benMb, "spam", 1);
  await recordStat(orgId, null, "rejected", 4); // refused at SMTP: no mailbox
});

describe("report breakdowns", () => {
  it("adds up mail per domain and per group", async () => {
    const r = await orgReport(ctx, 7);
    expect(r.totals).toMatchObject({ received: 8, sent: 2, spam: 1, rejected: 4 });
    expect(r.byDomain).toEqual([expect.objectContaining({ domain: "rep.test", received: 8, sent: 2, spam: 1, rejected: 0 })]);
    expect(r.byGroup).toEqual([expect.objectContaining({ name: "Sales", address: "sales@rep.test", members: 1, received: 3, sent: 2, spam: 1 })]);
  });
});

describe("scheduled email reports", () => {
  it("only sends to people in the organization, and needs someone to send to", async () => {
    await expect(saveReportSchedule(ctx, { frequency: "weekly", recipients: ["olga@other.test"] })).rejects.toThrow(/people in your organization: olga@other.test/);
    await expect(saveReportSchedule(ctx, { frequency: "weekly", recipients: [] })).rejects.toThrow(/at least one person/);
    expect((await getReportSchedule(ctx)).frequency).toBe("off");
    expect(await sendScheduledReports()).toBe(0);
  });

  it("sends a weekly report once per week, claimed so it never goes out twice", async () => {
    const s = await saveReportSchedule(ctx, { frequency: "weekly", recipients: ["ANN@rep.test", "ben@rep.test"] });
    expect(s).toMatchObject({ frequency: "weekly", recipients: ["ann@rep.test", "ben@rep.test"], lastSentAt: null });
    const now = new Date();
    const [a, b] = await Promise.all([sendScheduledReports(now), sendScheduledReports(now)]);
    expect(a + b).toBe(1);
    await drainJobs();
    const [mail] = await reportsIn(benMb);
    expect(mail?.subject).toBe("Rep: mail report, last 7 days");
    expect(mail?.text).toContain("Received                8");
    expect(mail?.text).toContain("Sales <sales@rep.test>: 3 received, 2 sent");
    expect(await reportsIn(annMb)).toHaveLength(1);

    expect(await sendScheduledReports(new Date(now.getTime() + 3 * 86400_000))).toBe(0);
    expect(await sendScheduledReports(new Date(now.getTime() + 7 * 86400_000 - 1800_000))).toBe(1); // within the hour of slack
    expect((await getReportSchedule(ctx)).nextAt).toBe(new Date(now.getTime() + 14 * 86400_000 - 1800_000).toISOString());
  });

  it("keeps the schedule when saved unchanged, restarts it when the frequency changes, and stops when off", async () => {
    const before = (await getReportSchedule(ctx)).lastSentAt;
    expect((await saveReportSchedule(ctx, { frequency: "weekly", recipients: ["ann@rep.test"] })).lastSentAt).toBe(before);
    expect((await saveReportSchedule(ctx, { frequency: "monthly", recipients: ["ann@rep.test"] })).lastSentAt).toBeNull();
    await saveReportSchedule(ctx, { frequency: "off", recipients: ["ann@rep.test"] });
    expect(await sendScheduledReports(new Date(Date.now() + 60 * 86400_000))).toBe(0);
  });

  it("'send now' goes to the saved people without moving the schedule", async () => {
    await saveReportSchedule(ctx, { frequency: "off", recipients: ["ben@rep.test"] });
    expect(await sendReportNow(ctx, 30)).toEqual({ sent: 1 });
    await drainJobs();
    expect((await reportsIn(benMb)).map((m) => m.subject)).toContain("Rep: mail report, last 30 days");
    expect((await getReportSchedule(ctx)).lastSentAt).toBeNull();
  });
});
