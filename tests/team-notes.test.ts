import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createShared } from "@/server/admin/shared";
import { addNote, assignMessage, deleteNote, listNotes, setHandled, teamStats } from "@/server/mail/assignment";
import { ingestRaw } from "@/server/mail/ingest";
import { prepareReply, sendMessage } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ann: string, ben: string, cat: string, sharedId: string, annCtx: MailboxContext, benCtx: MailboxContext, msgId: string;

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Team", domain: "team.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const join = async (local: string) => (await acceptInvitation((await createInvitation(ctx, { displayName: local === "ben" ? "Ben" : "Cat", localPart: local, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  ben = await join("ben"); cat = await join("cat");
  sharedId = (await createShared(ctx, { displayName: "Support", localPart: "support", domainId, members: [{ userId: ann, access: "delegate" }, { userId: ben, access: "delegate" }] })).id;
  annCtx = await requireMailbox(ann, sharedId, "send");
  benCtx = await requireMailbox(ben, sharedId, "send");
  await ingestRaw(Buffer.from("From: c@far.example\r\nTo: support@team.test\r\nSubject: Broken login\r\nMessage-ID: <t1@far>\r\n\r\nhelp\r\n"), { mailFrom: "c@far.example", rcptTo: ["support@team.test"] }, { authenticator: async () => ({}) });
  await ingestRaw(Buffer.from("From: d@far.example\r\nTo: support@team.test\r\nSubject: Invoice question\r\nMessage-ID: <t2@far>\r\n\r\nq\r\n"), { mailFrom: "d@far.example", rcptTo: ["support@team.test"] }, { authenticator: async () => ({}) });
  msgId = (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, sharedId), eq(schema.messages.subject, "Broken login")) }))!.id;
});

describe("team notes", () => {
  it("are shared with the team, notify mentions and the assignee, and only the author deletes them", async () => {
    await assignMessage(annCtx, ann, msgId, ben);
    const note = await addNote(annCtx, ann, msgId, "@ben checked the logs, it's the SSO cert. @cat FYI");
    const notes = await listNotes(benCtx, msgId);
    expect(notes).toEqual([expect.objectContaining({ body: "@ben checked the logs, it's the SSO cert. @cat FYI", author: "Ann" })]);
    const benNotes = await getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, ben), eq(schema.notifications.kind, "mail.note")));
    expect(benNotes).toHaveLength(1);
    // Cat isn't a member of the mailbox: mentioning her does nothing.
    expect(await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, cat))).toHaveLength(0);
    // Cat can't read the mailbox, so she can't see the notes either.
    await expect(requireMailbox(cat, sharedId, "read")).rejects.toThrow();
    await expect(deleteNote(benCtx, ben, note.id)).rejects.toThrow(/only delete your own/);
    await deleteNote(annCtx, ann, note.id);
    expect(await listNotes(annCtx, msgId)).toEqual([]);
  });
});

describe("team figures", () => {
  it("counts open and unassigned mail, first-reply time, and who replied and handled", async () => {
    const reply = await prepareReply(benCtx, msgId, "reply", ben);
    await sendMessage(benCtx, { from: "support@team.test", to: reply.to, cc: "", bcc: "", subject: reply.subject, html: "<p>Fixed</p>", plainText: false, priority: "normal",
      requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, inReplyToMessageId: msgId, replyMode: "reply" }, { undoSeconds: 0, actorUserId: ben });
    await drainJobs();
    await setHandled(benCtx, ben, msgId, true);
    const s = await teamStats(sharedId, 30);
    expect(s).toMatchObject({ open: 1, unassigned: 1, received: 2, answered: 1 });
    expect(s.firstReplySeconds.median).toBeGreaterThanOrEqual(0);
    expect(s.people.find((p) => p.userId === ben)).toMatchObject({ replies: 1, handled: 1, assignedOpen: 0 });
    expect(s.people.find((p) => p.userId === ann)).toMatchObject({ replies: 0, handled: 0 });
  });
});
