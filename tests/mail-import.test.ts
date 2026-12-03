import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { importBatch, importMetaFor } from "@/server/mail/mail-import";
import { splitMbox } from "@/client/mail/mbox";
import { getDb, schema } from "@/server/db";

let ctx: MailboxContext, inboxId: string, sentId: string, trashId: string;
const msg = (id: string, subject: string, extra = "") =>
  `From: Old Friend <friend@far.example>\nTo: ann@imp.test\nSubject: ${subject}\nDate: Tue, 03 Mar 2020 10:00:00 +0000\nMessage-ID: <${id}@far>\n${extra}\nHello ${subject}\nFrom the start of a line, escaped\n`;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Imp", domain: "imp.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  const mbId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  ctx = await requireMailbox(r.user.id, mbId, "write");
  const folders = await getDb().select().from(schema.folders).where(eq(schema.folders.mailboxId, mbId));
  inboxId = folders.find((f) => f.kind === "inbox")!.id;
  sentId = folders.find((f) => f.kind === "sent")!.id;
  trashId = folders.find((f) => f.kind === "trash")!.id;
});

describe("mbox splitting (browser side)", () => {
  it("splits on From_ lines, unescapes >From, and keeps CRLF files intact", () => {
    const mbox = `From friend@far.example Tue Mar  3 10:00:00 2020\n${msg("a", "One").replace("From the start", ">From the start")}\nFrom MAILER-DAEMON Wed Mar  4 10:00:00 2020\n${msg("b", "Two")}`;
    const parts = splitMbox(mbox);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toContain("Subject: One");
    expect(parts[0]).toContain("\nFrom the start of a line"); // >From unescaped
    expect(parts[0]!.startsWith("From: Old Friend")).toBe(true); // the separator line is dropped
    expect(splitMbox(mbox.replace(/\n/g, "\r\n"))).toHaveLength(2);
    expect(splitMbox("")).toEqual([]);
  });
});

describe("import metadata", () => {
  it("reads read / flagged / answered state from common exports, defaulting to read", () => {
    const b = (h: string) => Buffer.from(`${h}\nSubject: x\n\nbody`);
    expect(importMetaFor(b("Status: O"), "inbox")).toMatchObject({ isRead: false, flagged: false });
    expect(importMetaFor(b("Status: RO\nX-Status: AF"), "inbox")).toMatchObject({ isRead: true, flagged: true, answered: true });
    expect(importMetaFor(b("X-Mozilla-Status: 0005"), "inbox")).toMatchObject({ isRead: true, flagged: true, answered: false });
    expect(importMetaFor(b("X-Gmail-Labels: Inbox,Unread,Starred"), "inbox")).toMatchObject({ isRead: false, flagged: true, direction: "inbound" });
    expect(importMetaFor(b("X-Gmail-Labels: Sent"), "custom")).toMatchObject({ direction: "outbound" });
    expect(importMetaFor(b("Date: Tue, 03 Mar 2020 10:00:00 +0000"), "sent")).toMatchObject({ isRead: true, direction: "outbound", receivedAt: new Date("2020-03-03T10:00:00Z") });
  });
});

describe("importing a batch", () => {
  it("imports into the chosen folder with the message's own date, and skips duplicates on a second run", async () => {
    const batch = [msg("m1", "First", "Status: RO"), msg("m2", "Second", "Status: O")].map((s) => Buffer.from(s));
    expect(await importBatch(ctx, "x", inboxId, batch)).toMatchObject({ imported: 2, duplicates: 0, skipped: 0 });
    const first = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, "First")) });
    expect(first).toMatchObject({ folderId: inboxId, isRead: true });
    expect(first!.receivedAt.toISOString()).toBe("2020-03-03T10:00:00.000Z");
    expect((await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Second") }))?.isRead).toBe(false);
    expect(await importBatch(ctx, "x", inboxId, batch)).toMatchObject({ imported: 0, duplicates: 2 });
  });

  it("marks mail imported into Sent as sent by you", async () => {
    await importBatch(ctx, "x", sentId, [Buffer.from(msg("s1", "My old sent mail"))]);
    expect((await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "My old sent mail") }))?.direction).toBe("outbound");
  });

  it("skips things that aren't messages, and refuses folders that can't take imports", async () => {
    expect(await importBatch(ctx, "x", inboxId, [Buffer.from("just some text\nwithout headers")])).toMatchObject({ imported: 0, skipped: 1 });
    await expect(importBatch(ctx, "x", trashId, [Buffer.from(msg("t1", "x"))])).rejects.toThrow(/can be imported into/);
    await expect(importBatch(ctx, "x", "00000000-0000-0000-0000-000000000000", [Buffer.from(msg("t2", "x"))])).rejects.toThrow(/not found/i);
  });

  it("stops at the mailbox quota and says so", async () => {
    await getDb().update(schema.mailboxes).set({ quotaBytes: 1 }).where(eq(schema.mailboxes.id, ctx.mailboxId));
    const r = await importBatch(ctx, "x", inboxId, [Buffer.from(msg("q1", "Too much")), Buffer.from(msg("q2", "Also too much"))]);
    expect(r).toMatchObject({ imported: 0, overQuota: true, skipped: 2 });
    expect(r.errors.join(" ")).toMatch(/mailbox is full/);
  });
});
