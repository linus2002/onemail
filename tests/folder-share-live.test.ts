import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { ingestRaw } from "@/server/mail/ingest";
import { applyAction, createFolder } from "@/server/mail/mailbox-service";
import * as fs from "@/server/mail/folder-shares";
import { watchFolderShares } from "@/server/mail/folder-share-live";
import { getDb, schema } from "@/server/db";
import type { StampedEvent } from "@/server/platform/realtime";

const PW = "a-very-strong-password";
let ann = "", ben = "", annMb = "", projectId = "", shareId = "";
let annCtx: MailboxContext;
const deliver = (subject: string, body = "hello") => ingestRaw(Buffer.from(`From: x@far.example\r\nTo: ann@fl.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@far>\r\n\r\n${body}\r\n`), { mailFrom: "x@far.example", rcptTo: ["ann@fl.test"] }, { authenticator: async () => ({}) });
const msg = async (subject: string) => (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, annMb), eq(schema.messages.subject, subject)) }))!;
const ev = (mailboxId = annMb): StampedEvent => ({ type: "mail.changed", mailboxId, eventId: crypto.randomUUID(), at: Date.now() });
const tick = () => new Promise((r) => setTimeout(r, 300));
/** Wait until the watcher has reported `n` changes (its check runs in the background). */
const until = async (seen: string[], n: number) => { const t0 = Date.now(); while (seen.length < n && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 20)); };

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Fl", domain: "fl.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  ben = (await acceptInvitation((await createInvitation(await adminContext(ann), { displayName: "Ben", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  annMb = (await getDb().query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.userId, ann), eq(schema.mailboxAccess.permission, "owner")) }))!.mailboxId;
  annCtx = await requireMailbox(ann, annMb, "admin");
  projectId = (await createFolder(annMb, "Project", null)).id;
  await deliver("Budget review", "quarterly budget numbers");
  await deliver("Private note", "budget for my holiday");
  await getDb().update(schema.messages).set({ folderId: projectId }).where(eq(schema.messages.id, (await msg("Budget review")).id));
  shareId = (await fs.shareFolder(annCtx, ann, projectId, { email: "ben@fl.test", permission: "read" })).id;
});

describe("live updates for shared folders", () => {
  it("reports a change only when something in the shared folder changed", async () => {
    const seen: string[] = [];
    const w = watchFolderShares(ben, (id) => seen.push(id), 10);
    await w.ready;
    try {
      // Activity elsewhere in the owner's mailbox says nothing.
      await applyAction(annMb, [(await msg("Private note")).id], { op: "flag", flag: "important" }, { userId: ann });
      w.onEvent(ev()); await tick();
      expect(seen).toEqual([]);
      // Reading a message in the shared folder does.
      await applyAction(annMb, [(await msg("Budget review")).id], { op: "mark_read" }, { userId: ann });
      w.onEvent(ev()); await until(seen, 1);
      expect(seen).toEqual([shareId]);
      // New mail filed into it, and mail leaving it, too.
      await deliver("Budget v2");
      await getDb().update(schema.messages).set({ folderId: projectId }).where(eq(schema.messages.id, (await msg("Budget v2")).id));
      w.onEvent(ev()); await until(seen, 2);
      await applyAction(annMb, [(await msg("Budget v2")).id], { op: "trash" }, { userId: ann });
      w.onEvent(ev()); await until(seen, 3);
      expect(seen).toEqual([shareId, shareId, shareId]);
      // Events from mailboxes with no share are ignored without a query.
      w.onEvent(ev(crypto.randomUUID())); await tick();
      expect(seen).toHaveLength(3);
    } finally { w.close(); }
  });

  it("stops reporting once the share is removed", async () => {
    const seen: string[] = [];
    const w = watchFolderShares(ben, (id) => seen.push(id), 10);
    await w.ready;
    try {
      await fs.leaveFolderShare(ben, shareId);
      await w.refresh();
      await applyAction(annMb, [(await msg("Budget review")).id], { op: "mark_unread" }, { userId: ann });
      w.onEvent(ev()); await tick();
      expect(seen).toEqual([]);
    } finally { w.close(); }
    shareId = (await fs.shareFolder(annCtx, ann, projectId, { email: "ben@fl.test", permission: "read" })).id;
  });
});

describe("searching folders shared with me", () => {
  it("finds matches only inside the shared folder", async () => {
    const hits = await fs.searchSharedFolders(ben, "budget");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ shareId, folderName: "Project", ownerName: "Ann", more: false });
    expect(hits[0]!.items.map((i) => i.subject)).toEqual(["Budget review"]); // "Private note" (Inbox) also says budget
    expect(hits[0]!.items[0]!.tagIds).toEqual([]);
    expect(await fs.searchSharedFolders(ben, "holiday")).toEqual([]);
    expect(await fs.searchSharedFolders(ben, "   ")).toEqual([]);
    expect(await fs.searchSharedFolders(ann, "budget")).toEqual([]); // nothing is shared with the owner
  });
});
