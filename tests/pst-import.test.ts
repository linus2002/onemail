import "./helpers";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { PSTFile, type PSTMessage } from "pst-extractor";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { appendChunk, createPstImport, finishUpload, listImports, MAX_CHUNK_BYTES, planPstFolders, pstMessageToMime, setPstSliceMs, stopImport } from "@/server/mail/pst-import";
import { getDb, schema } from "@/server/db";

// enron.pst: a public sample from pst-extractor's own test data (71 emails in nested folders).
const FIXTURE = path.join(__dirname, "fixtures", "enron.pst");
let ctx: MailboxContext, uid: string;

async function upload(bytes: Buffer, fileName = "enron.pst", folderId: string | null = null) {
  const imp = await createPstImport(ctx, uid, { fileName, sizeBytes: bytes.length, folderId });
  for (let off = 0; off < bytes.length; off += MAX_CHUNK_BYTES) {
    const r = await appendChunk(ctx, imp.id, off, bytes.subarray(off, off + MAX_CHUNK_BYTES));
    expect(r.receivedBytes).toBe(Math.min(bytes.length, off + MAX_CHUNK_BYTES));
  }
  return imp.id;
}
const count = async (where = sql`true`) => (await getDb().select({ n: sql<number>`count(*)::int` }).from(schema.messages).where(and(eq(schema.messages.mailboxId, ctx.mailboxId), where)))[0]!.n;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Pst", domain: "pst.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  uid = r.user.id;
  ctx = await requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "write");
  await getDb().update(schema.mailboxes).set({ quotaBytes: 5 * 1024 ** 3 }).where(eq(schema.mailboxes.id, ctx.mailboxId));
});

describe("reading a PST", () => {
  it("plans mail folders only, without Outlook's top-level container or skipped folders", () => {
    const pst = new PSTFile(FIXTURE);
    const plan = planPstFolders(pst);
    expect(plan.map((p) => p.segments.join("/"))).toEqual([
      "lokay-m", "lokay-m/MLOKAY (Non-Privileged)", "lokay-m/MLOKAY (Non-Privileged)/TW-Commercial Group", "lokay-m/MLOKAY (Non-Privileged)/Systems",
      "lokay-m/MLOKAY (Non-Privileged)/Sent Items", "lokay-m/MLOKAY (Non-Privileged)/Personal",
    ]);
    expect(plan.filter((p) => p.sent).map((p) => p.segments.at(-1))).toEqual(["Sent Items"]);
    pst.close();
  });

  it("rebuilds a message as MIME with sender, date and body", async () => {
    const pst = new PSTFile(FIXTURE);
    const personal = planPstFolders(pst).find((p) => p.segments.at(-1) === "Personal")!.folder;
    const m = personal.getNextChild() as PSTMessage;
    const raw = (await pstMessageToMime(m)).toString("utf8");
    expect(raw).toMatch(/^From: .+@/m);
    expect(raw).toMatch(/^Date: /m);
    expect(raw).toContain(`Subject: ${m.subject.slice(0, 20)}`);
    expect(raw).toContain("X-Imported-From: Outlook PST");
    pst.close();
  });
});

describe("importing a PST", () => {
  it("uploads in chunks, resumes at the right offset, and refuses files that aren't PSTs", async () => {
    const bytes = readFileSync(FIXTURE);
    const imp = await createPstImport(ctx, uid, { fileName: "partial.pst", sizeBytes: bytes.length, folderId: null });
    await appendChunk(ctx, imp.id, 0, bytes.subarray(0, 1000));
    expect(await appendChunk(ctx, imp.id, 0, bytes.subarray(0, 1000))).toEqual({ receivedBytes: 1000 }); // repeated chunk: tells where to resume
    await expect(finishUpload(ctx, uid, imp.id)).rejects.toThrow(/isn't complete/);
    await stopImport(ctx, imp.id);

    const fake = Buffer.alloc(4096, 1);
    const id = await upload(fake, "fake.pst");
    await expect(finishUpload(ctx, uid, id)).rejects.toThrow(/isn't an Outlook data file/);
    await expect(createPstImport(ctx, uid, { fileName: "mail.zip", sizeBytes: 5000, folderId: null })).rejects.toThrow(/\.pst/);
  });

  it("imports every email into folders under a new folder named after the file, in time slices", async () => {
    setPstSliceMs(0); // every save point ends the slice, so the job resumes from its cursor several times
    const id = await upload(readFileSync(FIXTURE));
    expect((await finishUpload(ctx, uid, id)).status).toBe("queued");
    await drainJobs(50);
    const [done] = (await listImports(ctx)).filter((i) => i.id === id);
    expect(done).toMatchObject({ status: "done", error: null });
    expect(done!.progress.imported).toBe(71);
    expect(done!.progress.folders).toBe(6);
    const root = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, ctx.mailboxId), eq(schema.folders.name, "enron"), sql`${schema.folders.parentId} is null`) });
    expect(root).toBeTruthy();
    const sent = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, ctx.mailboxId), eq(schema.folders.name, "Sent Items")) });
    expect(await count(eq(schema.messages.folderId, sent!.id))).toBe(2);
    expect(await count(and(eq(schema.messages.folderId, sent!.id), eq(schema.messages.direction, "outbound")))).toBe(2);
    const note = await getDb().query.notifications.findFirst({ where: eq(schema.notifications.kind, "mail.import") });
    expect(note?.title).toMatch(/enron\.pst finished: 71 messages/);
  });

  it("importing the same file again adds nothing (duplicates are skipped)", async () => {
    setPstSliceMs(60_000);
    const before = await count();
    const root = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, ctx.mailboxId), eq(schema.folders.name, "enron")) });
    const id = await upload(readFileSync(FIXTURE), "enron.pst", root!.id);
    await finishUpload(ctx, uid, id);
    await drainJobs(20);
    const [again] = (await listImports(ctx)).filter((i) => i.id === id);
    expect(again).toMatchObject({ status: "done" });
    expect(again!.progress.imported).toBe(0);
    expect(again!.progress.duplicates).toBe(71);
    expect(await count()).toBe(before);
  });
});
