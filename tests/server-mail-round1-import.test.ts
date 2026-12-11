import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { addAccounts, createMigration, startAccounts } from "@/server/admin/migration";
import { addAccount, setSyncBudgetMs } from "@/server/mail/external-sync";
import { ingestRaw, isTransientIngestError } from "@/server/mail/ingest";
import { applyAction, createFolder } from "@/server/mail/mailbox-service";
import { migrationJob } from "@/server/migration/engine";
import { setSourceFactory, SourceAuthError, type MailSource, type SourceFolder } from "@/server/migration/source";
import { claimJobs, runJob } from "@/server/platform/jobs";
import { handlers } from "@/server/jobs/handlers";
import { ScannerUnavailableError, setVirusScanner } from "@/server/security/virus-scan";
import { getDb, getPool, schema } from "@/server/db";
import { folderByKind } from "@/server/org/provisioning";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ctx: MailboxContext, userId: string;

// ---------------------------------------------------------------- fake IMAP server
type FakeMsg = { uid: number; raw: string; date: Date };
const server: { folders: (SourceFolder & { uidValidity: string; msgs: FakeMsg[] })[]; password: string } = { folders: [], password: "app-pass" };
let n = 0;
/** A message; `poison` adds an attachment the fake scanner can't check while `scannerDown` is set. */
const msg = (subject: string, o: { poison?: boolean; noId?: boolean } = {}): FakeMsg => {
  const uid = ++n;
  const head = `From: x@far.example\r\nTo: me@gmail.com\r\nSubject: ${subject}\r\n${o.noId ? "" : `Message-ID: <r1-${uid}@far>\r\n`}`;
  const raw = o.poison
    ? `${head}MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="p.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from("POISON").toString("base64")}\r\n--b--\r\n`
    : `${head}\r\nhi\r\n`;
  return { uid, raw, date: new Date() };
};
const folder = (path: string, msgs: FakeMsg[]) => ({ path, name: path, delimiter: "/", selectable: true, uidValidity: "1", msgs });
function fakeSource(): MailSource {
  let open: (typeof server.folders)[number] | undefined;
  return {
    async listFolders() { return server.folders.map(({ uidValidity: _u, msgs: _m, ...f }) => f); },
    async openFolder(path, after, since) {
      open = server.folders.find((f) => f.path === path)!;
      return { uidValidity: open.uidValidity, uids: open.msgs.filter((m) => m.uid > after && (!since || m.date >= since)).map((m) => m.uid) };
    },
    async sizes(uids) { return new Map(uids.map((u) => [u, 100])); },
    async *fetch(uids) { for (const m of open!.msgs.filter((x) => uids.includes(x.uid))) yield { uid: m.uid, source: Buffer.from(m.raw), flags: new Set<string>(), internalDate: m.date }; },
    async close() {},
  };
}

let scannerDown = false;
async function runSync() {
  await getPool().query(`update jobs set run_at = now() where status = 'pending' and queue = 'external.sync'`);
  for (const j of await claimJobs(["external.sync"], "test", 20)) expect(await runJob(j, handlers[j.queue]!)).toBe("done");
}
const subjectsIn = async (mailboxId: string) =>
  (await getDb().select({ s: schema.messages.subject }).from(schema.messages).where(eq(schema.messages.mailboxId, mailboxId))).map((r) => r.s);
const accountState = async (id: string) => (await getDb().query.externalAccounts.findFirst({ where: eq(schema.externalAccounts.id, id) }))!.syncState as Record<string, Record<string, unknown>>;
const input = (over: Record<string, unknown> = {}) => ({ host: "203.0.113.5", password: server.password, initialSync: "all", ...over });

beforeAll(async () => {
  await resetDb();
  process.env.MIGRATION_ALLOW_PRIVATE_HOSTS = "true";
  setSourceFactory(async (cfg) => { if (cfg.password !== server.password) throw new SourceAuthError("rejected"); return fakeSource(); });
  // Scanner: unreachable (connection refused) for the poison attachment while scannerDown; clean otherwise.
  setVirusScanner({ async scan(data) {
    if (scannerDown && data.toString().includes("POISON")) throw new ScannerUnavailableError("Virus scanner: connect ECONNREFUSED 127.0.0.1:3310");
    return { status: "clean" };
  } });
  const r = await register({ orgName: "Round1", domain: "r1.test", localPart: "me", displayName: "Me", password: PW }, client);
  userId = r.user.id;
  ctx = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "admin");
});
afterAll(() => { setSourceFactory(null); setVirusScanner(undefined); setSyncBudgetMs(2 * 60_000); delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS; });

describe("transient ingest failures", () => {
  it("counts only connection-level failures as transient", () => {
    expect(isTransientIngestError(new ScannerUnavailableError("Virus scanner: connect ECONNREFUSED 127.0.0.1:3310"))).toBe(true);
    expect(isTransientIngestError(new ScannerUnavailableError("Virus scanner: connection closed without a reply"))).toBe(true);
    // About one file: clamd's error reply.
    expect(isTransientIngestError(new ScannerUnavailableError(`Virus scanner: unexpected reply "stream: INSTREAM size limit ERROR"`))).toBe(false);
    // A timeout may be an unreachable or stalled clamd (round 2): transient, capped per message by the importers.
    expect(isTransientIngestError(new ScannerUnavailableError("Virus scanner: no reply within 30000 ms"))).toBe(true);
    expect(isTransientIngestError(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }))).toBe(false);
    expect(isTransientIngestError(new Error("Query read timeout"))).toBe(false);
    expect(isTransientIngestError(Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }))).toBe(true);
    expect(isTransientIngestError(Object.assign(new Error("connection failure"), { code: "08006" }))).toBe(true);
    expect(isTransientIngestError(Object.assign(new Error("too many connections"), { code: "53300" }))).toBe(true);
    expect(isTransientIngestError(new Error("timeout exceeded when trying to connect"))).toBe(true);
  });
});

describe("external IMAP sync", () => {
  it("resumes after the last message copied, and gives up on a message that keeps failing", async () => {
    const before = [msg("No id", { noId: true }), msg("First")];
    const poison = msg("Poison", { poison: true });
    const after = msg("After");
    server.folders = [folder("INBOX", [...before, poison, after])];
    const a = await addAccount(ctx, userId, input({ email: "imap@gmail.com", username: "imap@gmail.com", deliverTo: "inbox" }));
    scannerDown = true;
    for (let run = 1; run <= 3; run++) {
      await runSync();
      const s = (await accountState(a.id)).INBOX!;
      expect(s.lastUid).toBe(before[1]!.uid); // saved after the last good message, not the chunk's start
      expect(s).toMatchObject({ failUid: poison.uid, failCount: run });
    }
    // The message without a Message-ID was fetched once, not once per retry.
    expect((await subjectsIn(ctx.mailboxId)).filter((s) => s === "No id")).toHaveLength(1);
    expect(await subjectsIn(ctx.mailboxId)).not.toContain("After");
    await runSync(); // fourth run: the poison message is given up on
    const s = (await accountState(a.id)).INBOX!;
    expect(s.lastUid).toBe(after.uid);
    expect(s.failUid).toBeUndefined();
    const got = await subjectsIn(ctx.mailboxId);
    expect(got).toContain("After");
    expect(got).not.toContain("Poison");
    expect(got.filter((x) => x === "No id")).toHaveLength(1);
    scannerDown = false;
  });

  it("keeps the first pass silent across runs cut short by the time budget", async () => {
    server.folders = [folder("INBOX", Array.from({ length: 30 }, (_, i) => msg(`Backlog ${i}`)))];
    const a = await addAccount(ctx, userId, input({ email: "slow@gmail.com", username: "slow@gmail.com" }));
    setSyncBudgetMs(0); // one chunk of 25 per run
    try {
      await runSync();
      expect((await accountState(a.id)).INBOX).toMatchObject({ initial: true, lastUid: server.folders[0]!.msgs[24]!.uid });
      await runSync();
      const s = (await accountState(a.id)).INBOX!;
      expect(s.initial).toBeUndefined();
      expect(s.lastUid).toBe(server.folders[0]!.msgs[29]!.uid);
    } finally { setSyncBudgetMs(2 * 60_000); }
  });
});

describe("migration", () => {
  it("saves progress per message and skips a message that keeps failing on our side", async () => {
    const admin = await adminContext(userId);
    const ok1 = msg("Mig no id", { noId: true });
    const poison = msg("Mig poison", { poison: true });
    const ok2 = msg("Mig after");
    server.folders = [folder("INBOX", [ok1, poison, ok2])];
    const { id } = await createMigration(admin, { name: "R1", host: "203.0.113.10" });
    await addAccounts(admin, id, [{ username: "src", password: server.password, mailboxId: ctx.mailboxId }]);
    await startAccounts(admin, id);
    const acct = (await getDb().query.migrationAccounts.findFirst({ where: eq(schema.migrationAccounts.migrationId, id) }))!;
    scannerDown = true;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect(migrationJob({ accountId: acct.id }, { attempt, jobId: "t" })).rejects.toBeInstanceOf(ScannerUnavailableError);
      const row = (await getDb().query.migrationAccounts.findFirst({ where: eq(schema.migrationAccounts.id, acct.id) }))!;
      expect(row.status).toBe("queued");
      expect(row.folderState.INBOX).toMatchObject({ lastUid: ok1.uid, imported: 1, failUid: poison.uid, failCount: attempt });
      expect(row.messagesImported).toBe(1);
    }
    await migrationJob({ accountId: acct.id }, { attempt: 4, jobId: "t" });
    const done = (await getDb().query.migrationAccounts.findFirst({ where: eq(schema.migrationAccounts.id, acct.id) }))!;
    expect(done).toMatchObject({ status: "done", messagesImported: 2, messagesSkipped: 1 });
    expect(done.folderState.INBOX).toMatchObject({ lastUid: ok2.uid, imported: 2, skipped: 1 });
    expect((await subjectsIn(ctx.mailboxId)).filter((s) => s === "Mig no id")).toHaveLength(1);
    scannerDown = false;
  });
});

describe("unsnooze", () => {
  it("moves only snoozed messages", async () => {
    const work = await createFolder(ctx.mailboxId, "Round1 work", null);
    const put = async (subject: string) => (await ingestRaw(Buffer.from(`From: a@far.example\r\nTo: me@r1.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@far>\r\n\r\nhi\r\n`),
      { mailFrom: "", rcptTo: [] }, { importToFolderId: work.id, importMailboxId: ctx.mailboxId, importMeta: { direction: "inbound", silent: true } }))[0]!.messageId!;
    const plain = await put("Never snoozed"), snoozedOne = await put("Snoozed one");
    await applyAction(ctx.mailboxId, [snoozedOne], { op: "snooze", until: new Date(Date.now() + 3600_000) }, { userId });
    const r = await applyAction(ctx.mailboxId, [plain, snoozedOne], { op: "unsnooze" }, { userId });
    expect(r.affected).toBe(1);
    const rows = await getDb().select({ id: schema.messages.id, folderId: schema.messages.folderId, until: schema.messages.snoozedUntil }).from(schema.messages)
      .where(and(eq(schema.messages.mailboxId, ctx.mailboxId)));
    const inbox = await folderByKind(getDb(), ctx.mailboxId, "inbox");
    expect(rows.find((x) => x.id === plain)!.folderId).toBe(work.id); // not moved to the Inbox
    expect(rows.find((x) => x.id === snoozedOne)).toMatchObject({ folderId: work.id, until: null }); // back where it was
    expect(inbox.id).not.toBe(work.id);
  });
});
