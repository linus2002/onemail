import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { adminContext } from "@/server/admin/admin";
import { createShared, deleteShared, updateShared } from "@/server/admin/shared";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

let ctx: Awaited<ReturnType<typeof adminContext>>, domainId: string, orgId: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Del", domain: "del.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await adminContext(r.user.id);
  orgId = r.org.id;
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
});

describe("deleting a shared mailbox", () => {
  it("needs it turned off, the typed address, and no hold or minimum retention", async () => {
    const { id } = await createShared(ctx, { displayName: "Old desk", localPart: "olddesk", domainId });
    await ingestRaw(Buffer.from("From: x@far.example\r\nTo: olddesk@del.test\r\nSubject: Hi\r\nMessage-ID: <d1@far>\r\n\r\nhi\r\n"), { mailFrom: "x@far.example", rcptTo: ["olddesk@del.test"] }, { authenticator: async () => ({}) });
    await expect(deleteShared(ctx, id, { confirm: "olddesk@del.test" })).rejects.toThrow(/Turn the mailbox off/);
    await updateShared(ctx, id, { disabled: true });
    await expect(deleteShared(ctx, id, { confirm: "wrong@del.test" })).rejects.toThrow(/Type olddesk@del.test/);
    await getDb().update(schema.mailboxes).set({ legalHoldAt: new Date() }).where(eq(schema.mailboxes.id, id));
    await expect(deleteShared(ctx, id, { confirm: "olddesk@del.test" })).rejects.toThrow(/legal hold/);
    await getDb().update(schema.mailboxes).set({ legalHoldAt: null }).where(eq(schema.mailboxes.id, id));
    await getDb().update(schema.organizations).set({ policies: { retention: { minimumDays: 365 } } }).where(eq(schema.organizations.id, orgId));
    await expect(deleteShared(ctx, id, { confirm: "olddesk@del.test" })).rejects.toThrow(/at least 365 days/);
    await getDb().update(schema.organizations).set({ policies: {} }).where(eq(schema.organizations.id, orgId));
    await deleteShared(ctx, id, { confirm: "OLDDESK@del.test" });
    expect(await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, id) })).toBeUndefined();
    expect(await getDb().select().from(schema.messages).where(eq(schema.messages.mailboxId, id))).toEqual([]);
  });
});
