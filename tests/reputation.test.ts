import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { register } from "@/server/auth/service";
import { adminContext } from "@/server/admin/admin";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { blocklists, checkListing, runReputationChecks, setWarmup, warmupCap, type Lookup } from "@/server/mail/reputation";
import { systemStatus } from "@/server/admin/status";
import { getDb, schema } from "@/server/db";

let ctx: Awaited<ReturnType<typeof adminContext>>, mb: MailboxContext, domainId: string, userId: string;

beforeAll(async () => {
  await resetDb();
  await getDb().delete(schema.reputationChecks);
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Rep", domain: "rep.test", localPart: "ray", displayName: "Ray", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  ctx = await adminContext(userId);
  mb = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "send");
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  await verifyDomains();
});

const msg = (to: string, subject: string): ComposeInput => ({ from: "ray@rep.test", to, cc: "", bcc: "", subject, html: "<p>x</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false });

describe("warm-up", () => {
  it("starts low and doubles daily until it ends by itself", () => {
    const start = new Date("2027-01-01T00:00:00Z");
    const w = { startedAt: start.toISOString(), startPerDay: 50 };
    expect(warmupCap(w, start)).toBe(50);
    expect(warmupCap(w, new Date("2027-01-02T01:00:00Z"))).toBe(100);
    expect(warmupCap(w, new Date("2027-01-08T00:00:00Z"))).toBe(6400);
    expect(warmupCap(w, new Date("2027-01-09T00:00:00Z"))).toBeNull(); // 12,800: done
    expect(warmupCap(null)).toBeNull();
  });

  it("caps outside recipients per day; colleagues don't count", async () => {
    await setWarmup(ctx, domainId, true, 10);
    await sendMessage(mb, msg(["a", "b", "c", "d", "e", "f"].map((x) => `${x}@far.example`).join(", "), "First"), { undoSeconds: 0 });
    await drainJobs();
    await sendMessage(mb, msg("ray@rep.test", "To myself"), { undoSeconds: 0 }); // internal: not counted, not refused
    await drainJobs();
    await sendMessage(mb, msg("g@far.example, h@far.example, i@far.example, j@far.example", "Second"), { undoSeconds: 0 });
    await drainJobs();
    await expect(sendMessage(mb, msg("k@far.example", "Third"), { undoSeconds: 0 })).rejects.toThrow(/warming up.*10 outside recipients today and has used 10/);
    await setWarmup(ctx, domainId, false);
    await expect(sendMessage(mb, msg("k@far.example", "Third"), { undoSeconds: 0 })).resolves.toBeTruthy();
  });
});

describe("blocklists", () => {
  const spamhaus = blocklists().find((l) => l.name === "Spamhaus ZEN")!;
  it("reads listed, refused and clean answers", async () => {
    const answer = (a: string[] | Error): Lookup => async () => { if (a instanceof Error) throw a; return a; };
    expect(await checkListing("192.0.2.1", spamhaus, answer(["127.0.0.2"]))).toEqual({ listed: true, detail: "127.0.0.2", checked: true });
    expect(await checkListing("192.0.2.1", spamhaus, answer(["127.255.255.254"]))).toMatchObject({ listed: false, checked: false });
    expect(await checkListing("192.0.2.1", spamhaus, answer(Object.assign(new Error("x"), { code: "ENOTFOUND" })))).toEqual({ listed: false, detail: null, checked: true });
  });

  it("tells admins once when a domain is listed, and the status page shows it", async () => {
    const queries: string[] = [];
    const lookup: Lookup = async (name) => { queries.push(name); if (name === "rep.test.dbl.spamhaus.org") return ["127.0.1.2"]; throw Object.assign(new Error("nx"), { code: "ENOTFOUND" }); };
    expect(await runReputationChecks(lookup)).toMatchObject({ newlyListed: 1 });
    expect(queries).toContain("rep.test.multi.surbl.org");
    await runReputationChecks(lookup); // still listed: no second alert
    const alerts = await getDb().select().from(schema.notifications).where(eq(schema.notifications.kind, "admin.blocklisted"));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.title).toMatch(/rep\.test was added to the Spamhaus DBL blocklist/);
    const s = await systemStatus(ctx);
    expect(s.blocklists).toEqual([expect.objectContaining({ target: "rep.test", list: "Spamhaus DBL" })]);
    expect(s.problems.some((p) => p.level === "critical" && /rep\.test is on the Spamhaus DBL blocklist/.test(p.text))).toBe(true);
  });
});
