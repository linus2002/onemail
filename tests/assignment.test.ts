import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createShared } from "@/server/admin/shared";
import { assignMessage, mailboxMembers, setHandled } from "@/server/mail/assignment";
import { ingestRaw } from "@/server/mail/ingest";
import { listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ann: string, ben: string, cat: string, sharedId: string, annCtx: MailboxContext, benRead: MailboxContext, msgId: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Asg", domain: "asg.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const join = async (local: string) => (await acceptInvitation((await createInvitation(ctx, { displayName: local, localPart: local, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  ben = await join("ben");
  cat = await join("cat");
  sharedId = (await createShared(ctx, { displayName: "Support", localPart: "support", domainId, members: [{ userId: ann, access: "delegate" }, { userId: ben, access: "read" }] })).id;
  annCtx = await requireMailbox(ann, sharedId, "write");
  benRead = await requireMailbox(ben, sharedId, "read");
  await ingestRaw(Buffer.from("From: c@far.example\r\nTo: support@asg.test\r\nSubject: Broken login\r\nMessage-ID: <s1@far>\r\n\r\nhelp\r\n"), { mailFrom: "c@far.example", rcptTo: ["support@asg.test"] }, { authenticator: async () => ({}) });
  msgId = (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, sharedId), eq(schema.messages.subject, "Broken login")) }))!.id;
});

describe("shared mailbox assignment", () => {
  it("assigns to a member, notifies them, and lists by assignee", async () => {
    expect((await mailboxMembers(sharedId)).map((m) => m.userId).sort()).toEqual([ann, ben].sort());
    await assignMessage(annCtx, ann, msgId, ben);
    const note = await getDb().query.notifications.findFirst({ where: eq(schema.notifications.userId, ben) });
    expect(note?.title).toMatch(/Ann assigned you "Broken login" in Support/);
    const mine = await listMessages(sharedId, listQuerySchema.parse({ view: "all", assignee: "me" }), ben);
    expect(mine.items.map((i) => i.id)).toEqual([msgId]);
    expect((await listMessages(sharedId, listQuerySchema.parse({ view: "all", assignee: "none" }), ben)).items).toEqual([]);
  });

  it("refuses people without access, and read-only members can't assign", async () => {
    await expect(assignMessage(annCtx, ann, msgId, cat)).rejects.toThrow(/doesn't have access/);
    await expect(assignMessage(benRead, ben, msgId, null)).rejects.toThrow(/can't organize/);
  });

  it("records who handled it, and reassigning reopens it", async () => {
    await setHandled(annCtx, ann, msgId, true);
    const handled = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, msgId) });
    expect(handled).toMatchObject({ handledByUserId: ann });
    expect((await listMessages(sharedId, listQuerySchema.parse({ view: "all", open: "true" }), ann)).items).toEqual([]);
    await assignMessage(annCtx, ann, msgId, ann);
    expect((await getDb().query.messages.findFirst({ where: eq(schema.messages.id, msgId) }))?.handledAt).toBeNull();
  });
});
