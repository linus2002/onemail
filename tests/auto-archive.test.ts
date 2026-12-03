import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { deleteAutoArchive, listAutoArchive, runAutoArchive, saveAutoArchive } from "@/server/mail/auto-archive";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

let ctx: MailboxContext, other: MailboxContext, inboxId: string;
const day = 86400_000;
async function deliver(subject: string, daysAgo: number, state: { isRead?: boolean; flag?: "none" | "followup" } = {}) {
  await ingestRaw(Buffer.from(`From: x@far.example\r\nTo: ann@arch.test\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nhi\r\n`),
    { mailFrom: "x@far.example", rcptTo: ["ann@arch.test"] }, { authenticator: async () => ({}) });
  await getDb().update(schema.messages).set({ receivedAt: new Date(Date.now() - daysAgo * day), isRead: state.isRead ?? true, flag: state.flag ?? "none" })
    .where(and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, subject)));
}
const archived = async (subject: string) => (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, subject)) }))?.isArchived;
async function person(org: string, domain: string, local: string) {
  const r = await register({ orgName: org, domain, localPart: local, displayName: local, password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  return requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
}

beforeAll(async () => {
  await resetDb();
  ctx = await person("Arch", "arch.test", "ann");
  other = await person("Other", "other-arch.test", "zed");
  inboxId = (await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, ctx.mailboxId), eq(schema.folders.kind, "inbox")) }))!.id;
  await deliver("Old read", 100);
  await deliver("Old unread", 100, { isRead: false });
  await deliver("Old flagged", 100, { flag: "followup" });
  await deliver("Recent", 5);
});

describe("auto-archive", () => {
  it("archives old mail when the rule is saved, keeping unread and flagged mail by default", async () => {
    const r = await saveAutoArchive(ctx, { folderId: inboxId, olderThanDays: 90 });
    expect(r.archived).toBe(1);
    expect(await archived("Old read")).toBe(true);
    expect(await archived("Old unread")).toBe(false);
    expect(await archived("Old flagged")).toBe(false);
    expect(await archived("Recent")).toBe(false);
  });

  it("updates the folder's rule in place, and the hourly run picks up mail as it ages", async () => {
    await saveAutoArchive(ctx, { folderId: inboxId, olderThanDays: 90, skipUnread: false, skipFlagged: false });
    expect(await listAutoArchive(ctx.mailboxId)).toHaveLength(1);
    expect(await archived("Old unread")).toBe(true);
    expect(await archived("Old flagged")).toBe(true);
    expect(await runAutoArchive(new Date(Date.now() + 86 * day))).toBe(1); // "Recent" is now 91 days old
    expect(await archived("Recent")).toBe(true);
  });

  it("refuses unsuitable folders and other mailboxes' rules", async () => {
    const trash = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, ctx.mailboxId), eq(schema.folders.kind, "trash")) });
    await expect(saveAutoArchive(ctx, { folderId: trash!.id, olderThanDays: 30 })).rejects.toThrow(/can't be auto-archived/);
    await expect(saveAutoArchive(other, { folderId: inboxId, olderThanDays: 30 })).rejects.toThrow(/not found/i);
    await expect(saveAutoArchive(ctx, { folderId: inboxId, olderThanDays: 0 })).rejects.toThrow();
    const [rule] = await listAutoArchive(ctx.mailboxId);
    await expect(deleteAutoArchive(other, rule!.id)).rejects.toThrow(/not found/i);
    await deleteAutoArchive(ctx, rule!.id);
    expect(await listAutoArchive(ctx.mailboxId)).toHaveLength(0);
  });
});
