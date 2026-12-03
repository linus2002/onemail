import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { adminContext, type AdminCtx } from "@/server/admin/admin";
import { createRule, retentionOverview, updateRule } from "@/server/admin/retention";
import { ingestRaw } from "@/server/mail/ingest";
import { applyAction, createTag } from "@/server/mail/mailbox-service";
import { runRetention } from "@/server/mail/retention";
import { getDb, schema } from "@/server/db";

let ctx: AdminCtx, mailboxId: string, uid: string;
const OLD = new Date(Date.now() - 400 * 86400_000);

async function deliver(from: string, subject: string) {
  await ingestRaw(Buffer.from(`From: ${from}\r\nTo: ann@rf.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@x>\r\n\r\nbody\r\n`), { mailFrom: from, rcptTo: ["ann@rf.test"] }, { authenticator: async () => ({}) });
  const m = (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) }))!;
  await getDb().update(schema.messages).set({ receivedAt: OLD }).where(eq(schema.messages.id, m.id));
  return m.id;
}
const remaining = async (ids: string[]) => (await getDb().select({ id: schema.messages.id }).from(schema.messages).where(inArray(schema.messages.id, ids))).map((r) => r.id).sort();

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Rf", domain: "rf.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  uid = r.user.id;
  ctx = await adminContext(uid);
  mailboxId = (await listAccessibleMailboxes(uid))[0]!.id;
});

describe("retention rules by tag and sender", () => {
  it("deletes only old mail with the tag, matched by name and case", async () => {
    const tag = await createTag(mailboxId, { name: "Newsletters", color: "#2563eb" });
    const tagged = await deliver("news@shop.example", "Weekly deals");
    const plain = await deliver("friend@far.example", "Hello");
    await applyAction(mailboxId, [tagged], { op: "tag_add", tagId: tag.id }, { userId: uid });
    await createRule(ctx, { name: "Old newsletters", folderKinds: ["inbox"], days: 90, tagNames: ["newsLETTERS"] });
    const ov = await retentionOverview(ctx);
    expect(ov.rules[0]).toMatchObject({ tagNames: ["newsletters"], matching: 1 });
    await runRetention(ctx.orgId);
    expect(await remaining([tagged, plain])).toEqual([plain]);
  });

  it("matches senders by exact address, or by domain including subdomains (not look-alike domains)", async () => {
    const exact = await deliver("alerts@monitor.example", "Alert 1");
    const otherAtSame = await deliver("people@monitor.example", "Hi from monitor");
    const sub = await deliver("noreply@mail.vendor.example", "Invoice");
    const root = await deliver("billing@vendor.example", "Receipt");
    const lookalike = await deliver("x@evilvendor.example", "Phish");
    await createRule(ctx, { name: "Noise", folderKinds: ["inbox"], days: 30, senders: ["ALERTS@monitor.example", "@vendor.example"] });
    await runRetention(ctx.orgId);
    expect(await remaining([exact, otherAtSame, sub, root, lookalike])).toEqual([otherAtSame, lookalike].sort());
  });

  it("with both filters, mail must match both; bad senders are refused; clearing filters widens the rule", async () => {
    const tag = await createTag(mailboxId, { name: "Receipts", color: "#16a34a" });
    const both = await deliver("shop@store.example", "Order 1");
    const tagOnly = await deliver("bank@bank.example", "Statement");
    const senderOnly = await deliver("shop@store.example", "Order 2");
    await applyAction(mailboxId, [both, tagOnly], { op: "tag_add", tagId: tag.id }, { userId: uid });
    await expect(createRule(ctx, { name: "Bad", folderKinds: ["inbox"], days: 30, senders: ["not a sender"] })).rejects.toThrow(/email address or a domain/);
    const rule = await createRule(ctx, { name: "Store receipts", folderKinds: ["inbox"], days: 30, tagNames: ["Receipts"], senders: ["store.example"], enabled: false });
    expect((await retentionOverview(ctx)).rules.find((r) => r.id === rule.id)?.matching).toBe(1);
    await updateRule(ctx, rule.id, { senders: [] });
    expect((await retentionOverview(ctx)).rules.find((r) => r.id === rule.id)?.matching).toBe(2); // now: tagged, from anyone
    expect(await remaining([both, tagOnly, senderOnly])).toHaveLength(3); // disabled: nothing deleted yet
  });
});
