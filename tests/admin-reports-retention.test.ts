import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { login, register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { orgReport } from "@/server/admin/reports";
import { createRule, deleteRule, placeHold, releaseHold, retentionOverview, updateRetentionSettings, updateRule } from "@/server/admin/retention";
import { addListEntry } from "@/server/admin/policies";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { ingestRaw } from "@/server/mail/ingest";
import { applyAction, emptyFolder, purgeOldTrash } from "@/server/mail/mailbox-service";
import { runRetention } from "@/server/mail/retention";
import { setTransport } from "@/server/mail/delivery";
import { getDb, getPool, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
type Person = { userId: string; mailboxId: string; ctx: MailboxContext };
let ctx: Awaited<ReturnType<typeof adminContext>>;
let ann: Person, ben: Person;

const compose = (c: MailboxContext, over: Partial<ComposeInput>): ComposeInput => ({
  from: c.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
const inbound = (from: string, to: string, subject: string, auth: Record<string, string> = {}) => ingestRaw(
  Buffer.from(`From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\nDate: ${new Date().toUTCString()}\r\n\r\nbody\r\n`),
  { mailFrom: from, rcptTo: [to] }, { authenticator: async () => auth });
const folder = async (mailboxId: string, kind: "inbox" | "trash" | "sent") =>
  (await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.kind, kind)) }))!;
const msgBySubject = async (mailboxId: string, subject: string) =>
  getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) });
const age = (id: string, days: number) => getPool().query(`update messages set received_at = now() - make_interval(days => $2) where id = $1`, [id, days]);
const toTrash = async (p: Person, id: string) => applyAction(p.mailboxId, [id], { op: "trash" } as never, { userId: p.userId });
const deleteForever = (p: Person, id: string) => applyAction(p.mailboxId, [id], { op: "delete_forever" } as never, { userId: p.userId });

async function person(userId: string): Promise<Person> {
  const mb = (await listAccessibleMailboxes(userId))[0]!;
  return { userId, mailboxId: mb.id, ctx: await requireMailbox(userId, mb.id, "send") };
}

beforeAll(async () => {
  await resetDb();
  setTransport({
    async send(_raw, env) {
      const bad = env.to.filter((t) => t.startsWith("nobody@"));
      return { accepted: env.to.filter((t) => !bad.includes(t)), rejected: bad.map((address) => ({ address, response: "550 5.1.1 No such user", permanent: true })) };
    },
  });
  const r = await register({ orgName: "Rep", domain: "rep.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ctx = await adminContext(r.user.id);
  ann = await person(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const inv = await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" });
  ben = await person((await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id);
});

describe("reports", () => {
  it("counts traffic, spam, rejections, sends and bounces, and keeps counts after deletion", async () => {
    await inbound("news@far.example", "ben@rep.test", "Newsletter 1");
    await inbound("news@far.example", "ben@rep.test", "Newsletter 2");
    await inbound("x@bad.example", "ben@rep.test", "Spammy", { spf: "fail", dmarc: "fail" });
    await addListEntry(ctx, { list: "block", value: "blocked.example" });
    await inbound("y@blocked.example", "ben@rep.test", "Blocked");
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "ben@rep.test, client@far.example, nobody@far.example", subject: "Hello all" }), { undoSeconds: 0 });
    await drainJobs();

    await login("ben@rep.test", PW, client);
    await login("ben@rep.test", "wrong-password", client).catch(() => undefined);
    const rep = await orgReport(ctx, 7);
    expect(rep.totals).toMatchObject({ received: 5, spam: 1, rejected: 1, sent: 1, external_recipients: 2, bounced: 1 }); // 4 to Ben + the bounce notice to Ann
    expect(rep.daily).toHaveLength(7);
    expect(rep.daily.at(-1)!.received).toBe(5);
    expect(rep.users.find((u) => u.mailboxId === ben.mailboxId)).toMatchObject({ received: 4, spam: 1 });
    expect(rep.users.find((u) => u.mailboxId === ann.mailboxId)).toMatchObject({ sent: 1, received: 1, bounced: 1 });
    expect(rep.topSenders[0]).toEqual({ address: "news@far.example", n: 2 });
    expect(rep.topRecipients.map((r) => r.address).sort()).toEqual(["client@far.example", "nobody@far.example"]);
    expect(rep.signIns).toEqual({ ok: 1, failed: 1, people: 1 });

    await getPool().query("delete from messages where mailbox_id = $1", [ben.mailboxId]);
    expect((await orgReport(ctx, 7)).totals.received).toBe(5);
  });

  it("is limited to the admin's organization", async () => {
    const other = await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: PW }, client);
    const rep = await orgReport(await adminContext(other.user.id), 30);
    expect(rep.totals.received).toBe(0);
    expect(rep.users.map((u) => u.address)).toEqual(["zed@other.test"]);
  });
});

describe("retention", () => {
  it("minimum retention stops early permanent deletion everywhere", async () => {
    await updateRetentionSettings(ctx, { minimumDays: 30 });
    await inbound("a@far.example", "ben@rep.test", "Keep me");
    const m = (await msgBySubject(ben.mailboxId, "Keep me"))!;
    await toTrash(ben, m.id);
    await expect(deleteForever(ben, m.id)).rejects.toThrow(/keeps mail for 30 days/);
    const trash = await folder(ben.mailboxId, "trash");
    await emptyFolder(ben.mailboxId, trash.id, { userId: ben.userId });
    expect(await msgBySubject(ben.mailboxId, "Keep me")).toBeTruthy();
    await getPool().query("update messages set trashed_at = now() - interval '60 days' where id = $1", [m.id]);
    await purgeOldTrash(30);
    expect(await msgBySubject(ben.mailboxId, "Keep me")).toBeTruthy(); // received today: still protected

    await age(m.id, 40);
    await deleteForever(ben, m.id);
    expect(await msgBySubject(ben.mailboxId, "Keep me")).toBeUndefined();
    await updateRetentionSettings(ctx, { minimumDays: null });
  });

  it("legal hold blocks all permanent deletion until released", async () => {
    await inbound("a@far.example", "ben@rep.test", "Evidence");
    const m = (await msgBySubject(ben.mailboxId, "Evidence"))!;
    await age(m.id, 400);
    await toTrash(ben, m.id);
    await placeHold(ctx, [ben.mailboxId], "Case 2026-14");
    expect((await retentionOverview(ctx)).holds).toMatchObject([{ address: "ben@rep.test", note: "Case 2026-14" }]);
    await expect(deleteForever(ben, m.id)).rejects.toThrow(/legal hold/);
    await expect(emptyFolder(ben.mailboxId, (await folder(ben.mailboxId, "trash")).id, { userId: ben.userId })).rejects.toThrow(/legal hold/);
    await getPool().query("update messages set trashed_at = now() - interval '60 days' where id = $1", [m.id]);
    await purgeOldTrash(30);
    const rule = await createRule(ctx, { name: "Trash after 30 days", folderKinds: ["trash"], days: 30 });
    await runRetention(ctx.orgId);
    expect(await msgBySubject(ben.mailboxId, "Evidence")).toBeTruthy();

    await releaseHold(ctx, ben.mailboxId);
    await runRetention(ctx.orgId);
    expect(await msgBySubject(ben.mailboxId, "Evidence")).toBeUndefined();
    await deleteRule(ctx, rule.id);
  });

  it("rules delete old mail only in chosen folders, for chosen people, and free storage", async () => {
    for (const s of ["Old inbox", "New inbox"]) await inbound("a@far.example", "ben@rep.test", s);
    await inbound("a@far.example", "ann@rep.test", "Ann old inbox");
    await age((await msgBySubject(ben.mailboxId, "Old inbox"))!.id, 100);
    await age((await msgBySubject(ann.mailboxId, "Ann old inbox"))!.id, 100);
    await age((await msgBySubject(ann.mailboxId, "Hello all"))!.id, 100); // Ann's Sent copy
    const before = (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, ben.mailboxId) }))!.usedBytes;

    const rule = await createRule(ctx, { name: "Ben inbox 90 days", folderKinds: ["inbox"], days: 90, appliesToAll: false, mailboxIds: [ben.mailboxId] });
    expect((await retentionOverview(ctx)).rules.find((r) => r.id === rule.id)!.matching).toBe(1);
    await runRetention(ctx.orgId);
    expect(await msgBySubject(ben.mailboxId, "Old inbox")).toBeUndefined();
    expect(await msgBySubject(ben.mailboxId, "New inbox")).toBeTruthy();
    expect(await msgBySubject(ann.mailboxId, "Ann old inbox")).toBeTruthy();
    expect((await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, ben.mailboxId) }))!.usedBytes).toBeLessThan(before);
    const overview = (await retentionOverview(ctx)).rules.find((r) => r.id === rule.id)!;
    expect(overview).toMatchObject({ lastDeleted: 1, matching: 0 });

    await updateRule(ctx, rule.id, { appliesToAll: true, folderKinds: ["inbox", "sent"] });
    await runRetention(ctx.orgId);
    expect(await msgBySubject(ann.mailboxId, "Ann old inbox")).toBeUndefined();
    expect(await msgBySubject(ann.mailboxId, "Hello all")).toBeUndefined();
    const logged = await getPool().query("select count(*)::int n from audit_logs where action = 'retention.purge' and org_id = $1", [ctx.orgId]);
    expect(logged.rows[0].n).toBeGreaterThanOrEqual(2);
  });

  it("keeps rules and the minimum retention consistent, per organization", async () => {
    await expect(createRule(ctx, { name: "Empty", folderKinds: [], days: 10 })).rejects.toThrow(/at least one folder/);
    await expect(createRule(ctx, { name: "Nobody", folderKinds: ["inbox"], days: 10, appliesToAll: false })).rejects.toThrow(/Choose the people/);
    const rule = await createRule(ctx, { name: "Short", folderKinds: ["spam"], days: 10 });
    await expect(updateRetentionSettings(ctx, { minimumDays: 30 })).rejects.toThrow(/"Short" deletes mail after 10 days/);
    await updateRule(ctx, rule.id, { enabled: false });
    await updateRetentionSettings(ctx, { minimumDays: 30 });
    await expect(updateRule(ctx, rule.id, { enabled: true })).rejects.toThrow(/minimum retention period of 30/);
    await expect(createRule(ctx, { name: "Too short", folderKinds: ["spam"], days: 7 })).rejects.toThrow(/minimum/);

    const other = await register({ orgName: "Third", domain: "third.test", localPart: "tia", displayName: "Tia", password: PW }, client);
    const otherCtx = await adminContext(other.user.id);
    await expect(deleteRule(otherCtx, rule.id)).rejects.toThrow(/not found/);
    await expect(placeHold(otherCtx, [ben.mailboxId], "")).rejects.toThrow(/this organization/);
    expect((await retentionOverview(otherCtx)).rules).toHaveLength(0);
    await updateRetentionSettings(ctx, { minimumDays: null });
  });
});
