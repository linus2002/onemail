import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { fillTemplate, mergeJob, mergeReport, parseMergeCsv, previewMerge, startMerge } from "@/server/mail/mail-merge";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ann: string, ben: string, cat: string, annMb: MailboxContext, orgId: string;

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: [], rejected: env.to.map((address) => ({ address, response: "550 5.1.1 No such user", permanent: true })) }; } });
  const r = await register({ orgName: "Mm", domain: "mm.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id; orgId = r.org.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  const join = async (l: string) => (await acceptInvitation((await createInvitation(ctx, { displayName: l, localPart: l, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  ben = await join("ben"); cat = await join("cat");
  annMb = await requireMailbox(ann, (await listAccessibleMailboxes(ann))[0]!.id, "send");
});

const CSV = "﻿First Name,Company,E-mail Address\r\nBen,\"Ben & Co, Ltd\",ben@mm.test\r\nCat,<b>Cats</b>,cat@mm.test\r\nNo address,X,not-an-email\r\nBen again,Y,BEN@mm.test\r\nZed,Far,zed@far.example\r\n";

describe("mail merge", () => {
  it("reads the spreadsheet: email column, quoted commas, skips bad and repeated addresses", () => {
    const p = parseMergeCsv(CSV);
    expect(p.emailColumn).toBe("E-mail Address");
    expect(p.rows.map((r) => r.email)).toEqual(["ben@mm.test", "cat@mm.test", "zed@far.example"]);
    expect(p.rows[0]!.fields.Company).toBe("Ben & Co, Ltd");
    expect(p.skipped).toBe(2);
    expect(() => parseMergeCsv("Name\r\nBen\r\n")).toThrow(/column named Email/);
  });

  it("fills placeholders, escaping values in HTML, and warns about unknown ones", () => {
    expect(fillTemplate("<p>Hi {{ first name }} of {{Company}} ({{email}})</p>", { "First Name": "Cat", Company: "<b>Cats</b>" }, "cat@mm.test", true))
      .toBe("<p>Hi Cat of &lt;b&gt;Cats&lt;/b&gt; (cat@mm.test)</p>");
    expect(fillTemplate("Offer for {{Company}}", { Company: "A\r\nB" }, "x@y.z", false)).toBe("Offer for A B");
    const p = previewMerge({ from: "ann@mm.test", subject: "Hello {{First Name}}", html: "<p>{{Discount}}</p>", csv: CSV });
    expect(p).toMatchObject({ recipients: 3, unknown: ["Discount"], sample: { to: "ben@mm.test", subject: "Hello Ben" } });
  });

  it("sends each person their own message, and reports delivered and bounced", async () => {
    const started = await startMerge(annMb, ann, { from: "ann@mm.test", subject: "Offer for {{Company}}", html: "<p>Dear {{First Name}},</p>", csv: CSV });
    expect(started).toMatchObject({ recipients: 3, skipped: 2 });
    await drainJobs();
    const benMb = (await listAccessibleMailboxes(ben))[0]!.id;
    const got = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, benMb), eq(schema.messages.subject, "Offer for Ben & Co, Ltd")) });
    expect(got?.textBody).toContain("Dear Ben,");
    expect(got?.toList).toEqual([{ address: "ben@mm.test" }]); // nobody sees the other recipients
    const report = await mergeReport(annMb, started.id);
    expect(report.status).toBe("done");
    expect(report.totals).toMatchObject({ total: 3, delivered: 2, bounced: 1 });
    expect(report.recipients.find((r) => r.email === "zed@far.example")).toMatchObject({ status: "bounced", detail: "550 5.1.1 No such user" });
  });

  it("pauses at the mailbox's sending limit and carries on later", async () => {
    await getDb().insert(schema.mailPolicies).values({ orgId, name: "Limited", isDefault: true, rules: { hourlyLimit: 4 } as never });
    const started = await startMerge(annMb, ann, { from: "ann@mm.test", subject: "Second", html: "<p>{{First Name}}</p>", csv: CSV });
    const out = await mergeJob({ mergeId: started.id });
    expect(out).toMatchObject({ requeueAt: expect.any(Date) });
    const report = await mergeReport(annMb, started.id);
    expect(report.status).toBe("paused");
    expect(report.note).toMatch(/sending limit of 4 messages per hour/);
    expect(report.totals.waiting).toBeGreaterThan(0);
  });
});
