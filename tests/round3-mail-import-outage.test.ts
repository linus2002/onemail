import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { addAccount, removeAccount } from "@/server/mail/external-sync";
import { importInfrastructureWorking, MAX_UNCOUNTED_ATTEMPTS } from "@/server/mail/ingest";
import { setSourceFactory, type MailSource, type SourceFolder } from "@/server/migration/source";
import { claimJobs, runJob } from "@/server/platform/jobs";
import { handlers } from "@/server/jobs/handlers";
import { ScannerUnavailableError, setVirusScanner } from "@/server/security/virus-scan";
import { blobStore, LocalBlobStore, setBlobStore, storageDir, type BlobStore } from "@/server/platform/storage";
import { getDb, getPool, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";

let ctx: MailboxContext, userId = "";
type FakeMsg = { uid: number; raw: string; date: Date };
const server: { folders: (SourceFolder & { uidValidity: string; msgs: FakeMsg[] })[] } = { folders: [] };
let n = 0;
const msg = (subject: string, file = "GOOD"): FakeMsg => {
  const uid = ++n;
  const raw = `From: x@far.example\r\nTo: me@gmail.com\r\nSubject: ${subject}\r\nMessage-ID: <r3-${uid}@far>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="f.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(file).toString("base64")}\r\n--b--\r\n`;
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

/** clamd "crashes" on the CRASH file: that scan loses its connection, and every scan after it is refused until the next run. */
let crashed = false;
async function runSync() {
  crashed = false; // clamd restarted between runs
  await getPool().query(`update jobs set run_at = now() where status = 'pending' and queue = 'external.sync'`);
  for (const j of await claimJobs(["external.sync"], "test", 20)) expect(await runJob(j, handlers[j.queue]!)).toBe("done");
}
const subjectsIn = async (mailboxId: string) =>
  (await getDb().select({ s: schema.messages.subject }).from(schema.messages).where(eq(schema.messages.mailboxId, mailboxId))).map((r) => r.s);
const accountState = async (id: string) => (await getDb().query.externalAccounts.findFirst({ where: eq(schema.externalAccounts.id, id) }))!.syncState as Record<string, Record<string, unknown>>;

beforeAll(async () => {
  await resetDb();
  process.env.MIGRATION_ALLOW_PRIVATE_HOSTS = "true";
  setSourceFactory(async () => fakeSource());
  setVirusScanner({ async scan(data) {
    if (crashed) throw new ScannerUnavailableError("Virus scanner: connect ECONNREFUSED 127.0.0.1:3310");
    if (data.toString().includes("CRASH")) { crashed = true; throw new ScannerUnavailableError("Virus scanner: connection closed without a reply"); }
    return { status: "clean" };
  } });
  const r = await register({ orgName: "Round3", domain: "r3.test", localPart: "me", displayName: "Me", password: PW }, client);
  userId = r.user.id;
  ctx = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "admin");
});
afterAll(() => { setSourceFactory(null); setVirusScanner(undefined); setBlobStore(new LocalBlobStore(storageDir())); delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS; });

describe("a full disk during an import", () => {
  it("fails the health probe and never counts against a good message", async () => {
    const real = blobStore();
    const full: BlobStore = { put: async () => { throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); }, delete: (k) => real.delete(k), get: (k) => real.get(k), stream: (k) => real.stream(k), exists: (k) => real.exists(k) };
    const good = msg("Good while the disk is full");
    server.folders = [folder("INBOX", [good])];
    const a = await addAccount(ctx, userId, { host: "203.0.113.7", password: "x", initialSync: "all", email: "disk@gmail.com", username: "disk@gmail.com", deliverTo: "inbox" });
    setBlobStore(full);
    try {
      expect(await importInfrastructureWorking()).toBe(false);
      for (let run = 1; run <= 5; run++) {
        await runSync();
        const s = (await accountState(a.id)).INBOX!;
        expect(s.failCount).toBeUndefined();
        expect(s.failTries).toBeUndefined();
        expect(s.lastUid).toBe(good.uid - 1);
      }
    } finally {
      setBlobStore(real);
    }
    expect(await importInfrastructureWorking()).toBe(true);
    await runSync();
    expect(await subjectsIn(ctx.mailboxId)).toContain("Good while the disk is full");
    // The fake server is shared by every account, and runSync runs every pending sync job: left in place, this
    // account would also fetch the next test's messages, in an unfixed order, and could be the one that crashes
    // the scanner, so the account under test would only see "connection refused" (correctly not counted).
    await removeAccount(ctx, userId, a.id);
  });
});

describe("a message that crashes the virus scanner", () => {
  it("is given up on after MAX_UNCOUNTED_ATTEMPTS runs instead of being retried forever", async () => {
    const bad = msg("Crashes clamd", "CRASH");
    const after = msg("After the crash");
    server.folders = [folder("INBOX", [bad, after])];
    const a = await addAccount(ctx, userId, { host: "203.0.113.8", password: "x", initialSync: "all", email: "crash@gmail.com", username: "crash@gmail.com", deliverTo: "inbox" });
    // Only this account may scan the CRASH file (see the end of the first test).
    expect((await getDb().select({ id: schema.externalAccounts.id }).from(schema.externalAccounts)).map((r) => r.id)).toEqual([a.id]);
    for (let run = 1; run <= MAX_UNCOUNTED_ATTEMPTS; run++) {
      await runSync();
      expect((await accountState(a.id)).INBOX).toMatchObject({ lastUid: bad.uid - 1, failUid: bad.uid, failCount: 0, failTries: run });
    }
    await runSync();
    const s = (await accountState(a.id)).INBOX!;
    expect(s.lastUid).toBe(after.uid);
    expect(s.failUid).toBeUndefined();
    expect(s.failTries).toBeUndefined();
    const got = await subjectsIn(ctx.mailboxId);
    expect(got).toContain("After the crash");
    expect(got).not.toContain("Crashes clamd");
  });
});
