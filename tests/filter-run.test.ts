import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { runFilterOnExisting } from "@/server/mail/filter-run";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, getPool, schema } from "@/server/db";

let ctx: MailboxContext, other: MailboxContext;
const deliver = (from: string, subject: string) => ingestRaw(Buffer.from(`From: ${from}\r\nTo: ann@run.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nbody\r\n`),
  { mailFrom: from, rcptTo: ["ann@run.test"] }, { authenticator: async () => ({}) });
const state = async (subject: string) => (await getDb().select({ kind: schema.folders.kind, flag: schema.messages.flag, isRead: schema.messages.isRead })
  .from(schema.messages).innerJoin(schema.folders, eq(schema.folders.id, schema.messages.folderId))
  .where(and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, subject))))[0];
async function person(org: string, domain: string, local: string) {
  const r = await register({ orgName: org, domain, localPart: local, displayName: local, password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  return requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
}

beforeAll(async () => {
  await resetDb();
  ctx = await person("Run", "run.test", "ann");
  other = await person("Other", "other-run.test", "zed");
  // Mail that arrived before the filter existed.
  await deliver("billing@vendor.example", "Invoice March");
  await deliver("billing@vendor.example", "Invoice April");
  await deliver("friend@far.example", "Lunch?");
});

describe("running a filter on existing mail", () => {
  it("applies organizing actions to matching mail and skips actions that send mail", async () => {
    const [f] = await getDb().insert(schema.filters).values({
      mailboxId: ctx.mailboxId, name: "Bills", direction: "incoming", match: "all", position: 0, enabled: false, // works even while turned off
      conditions: [{ field: "from", op: "contains", value: "billing@" }],
      actions: [{ type: "flag", flag: "followup" }, { type: "mark_read" }, { type: "forward", to: "boss@far.example" }],
    }).returning();
    const r = await runFilterOnExisting(ctx, f!.id, {});
    expect(r).toMatchObject({ checked: 3, matched: 2, skippedActions: ["forward"], limited: false });
    expect(await state("Invoice March")).toMatchObject({ kind: "inbox", flag: "followup", isRead: true });
    expect(await state("Lunch?")).toMatchObject({ flag: "none", isRead: false });
    expect((await getDb().query.filters.findFirst({ where: eq(schema.filters.id, f!.id) }))?.matchCount).toBe(2);
    expect((await getPool().query(`select 1 from jobs where queue = 'mail.forward'`)).rows).toHaveLength(0);
  });

  it("can move mail to Spam, and refuses other mailboxes' filters and unsuitable folders", async () => {
    const [f] = await getDb().insert(schema.filters).values({
      mailboxId: ctx.mailboxId, name: "Junk", direction: "incoming", match: "all", position: 1,
      conditions: [{ field: "subject", op: "contains", value: "Lunch" }], actions: [{ type: "spam" }],
    }).returning();
    expect((await runFilterOnExisting(ctx, f!.id, {})).matched).toBe(1);
    expect((await state("Lunch?"))?.kind).toBe("spam");
    await expect(runFilterOnExisting(other, f!.id, {})).rejects.toThrow(/not found/i);
    const drafts = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, ctx.mailboxId), eq(schema.folders.kind, "drafts")) });
    await expect(runFilterOnExisting(ctx, f!.id, { folderId: drafts!.id })).rejects.toThrow(/can't be run/);
  });
});
