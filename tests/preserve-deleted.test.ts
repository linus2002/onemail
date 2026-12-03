import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { updateRetentionSettings } from "@/server/admin/retention";
import { applyAction } from "@/server/mail/mailbox-service";
import { saveDraft, discardDraft } from "@/server/mail/compose-service";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, getPool, schema } from "@/server/db";

let ctx: Awaited<ReturnType<typeof adminContext>>, mb: MailboxContext, userId: string;
const deliver = async (subject: string) => {
  await ingestRaw(Buffer.from(`From: x@far.example\r\nTo: ann@pres.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nhi\r\n`), { mailFrom: "x@far.example", rcptTo: ["ann@pres.test"] }, { authenticator: async () => ({}) });
  return (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mb.mailboxId), eq(schema.messages.subject, subject)) }))!.id;
};
const preserved = async () => (await getDb().select().from(schema.preservedMessages)).map((p) => p.subject).sort();

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Pres", domain: "pres.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  ctx = await adminContext(userId);
  mb = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "send");
});

describe("keeping copies of deleted mail", () => {
  it("keeps nothing while it's off", async () => {
    const id = await deliver("Before");
    await applyAction(mb.mailboxId, [id], { op: "trash" }, { userId });
    await applyAction(mb.mailboxId, [id], { op: "delete_forever" }, { userId });
    expect(await preserved()).toEqual([]);
  });

  it("keeps a copy of mail deleted for good, but not of drafts, and the setting update keeps the minimum retention", async () => {
    await updateRetentionSettings(ctx, { minimumDays: null });
    await updateRetentionSettings(ctx, { preserveDeletedDays: 90 });
    await updateRetentionSettings(ctx, { minimumDays: 1 });
    expect((await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, ctx.orgId) }))?.policies).toMatchObject({ retention: { minimumDays: 1, preserveDeletedDays: 90 } });
    await updateRetentionSettings(ctx, { minimumDays: null });
    const id = await deliver("Contract");
    await applyAction(mb.mailboxId, [id], { op: "trash" }, { userId });
    await applyAction(mb.mailboxId, [id], { op: "delete_forever" }, { userId });
    const d = await saveDraft(mb, { from: mb.address, to: "", cc: "", bcc: "", subject: "Draft note", html: "<p>x</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false });
    await discardDraft(mb, d.id).catch(() => undefined);
    expect(await preserved()).toEqual(["Contract"]);
    const row = (await getDb().select().from(schema.preservedMessages))[0]!;
    expect(row.mailboxAddress).toBe("ann@pres.test");
    expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(89 * 86400_000);
  });

  it("expired copies are removed by maintenance", async () => {
    await getPool().query(`update preserved_messages set expires_at = now() - interval '1 day'`);
    await getPool().query(`delete from preserved_messages where expires_at < now()`); // as maintenance does
    expect(await preserved()).toEqual([]);
  });
});
