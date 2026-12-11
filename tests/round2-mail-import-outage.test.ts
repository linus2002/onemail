import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DrizzleQueryError, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { addAccounts, createMigration, startAccounts } from "@/server/admin/migration";
import { addAccount } from "@/server/mail/external-sync";
import { ingestRaw, isTransientIngestError } from "@/server/mail/ingest";
import { migrationJob } from "@/server/migration/engine";
import { setSourceFactory, type MailSource, type SourceFolder } from "@/server/migration/source";
import { claimJobs, runJob } from "@/server/platform/jobs";
import { handlers } from "@/server/jobs/handlers";
import { clamdScanner, ScannerUnavailableError, setVirusScanner } from "@/server/security/virus-scan";
import { createPop3Server } from "@/server/access/pop3";
import { updateClientSettings } from "@/server/access/auth";
import { getDb, getPool, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";

// ---------------------------------------------------------------- 1: drizzle-wrapped pg errors
describe("isTransientIngestError and drizzle's wrapped errors", () => {
  const pgError = (message: string, code: string) => Object.assign(new Error(message), { code });
  const wrapped = (cause: unknown, params: unknown[] = ["a subject"]) => new DrizzleQueryError("insert into messages ...", params, cause as Error);

  it("finds the connection failure in the cause", () => {
    expect(isTransientIngestError(wrapped(pgError("connection failure", "08006")))).toBe(true);
    expect(isTransientIngestError(wrapped(new Error("Connection terminated unexpectedly")))).toBe(true);
    expect(isTransientIngestError(wrapped(pgError("terminating connection due to administrator command", "57P01")))).toBe(true);
    // Nested a level deeper (e.g. rethrown by a transaction wrapper).
    expect(isTransientIngestError(new Error("outer", { cause: wrapped(pgError("too many connections", "53300")) }))).toBe(true);
    expect(isTransientIngestError(new Error("outer", { cause: new ScannerUnavailableError("Virus scanner: connect ECONNREFUSED 127.0.0.1:3310") }))).toBe(true);
  });

  it("keeps per-message failures permanent, whatever the query's parameters say", () => {
    expect(isTransientIngestError(wrapped(pgError("canceling statement due to statement timeout", "57014")))).toBe(false);
    expect(isTransientIngestError(wrapped(pgError("invalid byte sequence", "22021")))).toBe(false);
    // The message's own text ends up in the wrapper's message: it must not make the failure look transient.
    expect(isTransientIngestError(wrapped(pgError("value too long", "22001"), ["Connection terminated by the boss"]))).toBe(false);
    expect(isTransientIngestError(wrapped(undefined))).toBe(false);
  });

  it("stops on a cause cycle", () => {
    const a = new Error("a") as Error & { cause?: unknown };
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(isTransientIngestError(a)).toBe(false);
  });
});

// ---------------------------------------------------------------- 2: clamd timeouts
describe("virus scanner timeouts", () => {
  const servers: net.Server[] = [];
  const sockets: net.Socket[] = [];
  // The stalled scanner never answers, so its connections stay open: close them, or server.close() waits forever.
  afterAll(async () => {
    for (const s of sockets) s.destroy();
    for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  });

  it("treat a stalled or unreachable clamd as transient, and a clamd error reply as about the file", async () => {
    // Accepts the connection and never answers: what an overloaded clamd looks like.
    const silent = net.createServer((sock) => { sockets.push(sock); });
    const port = await new Promise<number>((res) => silent.listen(0, "127.0.0.1", () => res((silent.address() as net.AddressInfo).port)));
    servers.push(silent);
    const stalled = await clamdScanner({ host: "127.0.0.1", port, timeoutMs: 150, maxBytes: 1e6 }).scan(Buffer.from("x")).catch((e: unknown) => e);
    expect(stalled).toBeInstanceOf(ScannerUnavailableError);
    expect(String((stalled as Error).message)).toMatch(/no reply within/);
    expect(isTransientIngestError(stalled)).toBe(true);
    // Nothing listening.
    const closed = net.createServer();
    const deadPort = await new Promise<number>((res) => closed.listen(0, "127.0.0.1", () => res((closed.address() as net.AddressInfo).port)));
    await new Promise<void>((r) => closed.close(() => r()));
    const refused = await clamdScanner({ host: "127.0.0.1", port: deadPort, timeoutMs: 1000, maxBytes: 1e6 }).scan(Buffer.from("x")).catch((e: unknown) => e);
    expect(isTransientIngestError(refused)).toBe(true);
    expect(isTransientIngestError(new ScannerUnavailableError(`Virus scanner: unexpected reply "stream: INSTREAM size limit ERROR"`))).toBe(false);
  });
});

// ---------------------------------------------------------------- 3: outages don't use up a message's attempts
let ctx: MailboxContext, userId = "";
type FakeMsg = { uid: number; raw: string; date: Date };
const server: { folders: (SourceFolder & { uidValidity: string; msgs: FakeMsg[] })[] } = { folders: [] };
let n = 0;
const msg = (subject: string, o: { poison?: boolean } = {}): FakeMsg => {
  const uid = ++n;
  const head = `From: x@far.example\r\nTo: me@gmail.com\r\nSubject: ${subject}\r\nMessage-ID: <r2-${uid}@far>\r\n`;
  const raw = o.poison
    ? `${head}MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="p.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from("POISON").toString("base64")}\r\n--b--\r\n`
    : `${head}MIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="ok.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from("GOOD").toString("base64")}\r\n--b--\r\n`;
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

/** "down": clamd unreachable for everything (the health probe fails too); "poison": only the POISON file times out. */
let scanner: "up" | "down" | "poison" = "up";
async function runSync() {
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
    if (scanner === "down") throw new ScannerUnavailableError("Virus scanner: connect ECONNREFUSED 127.0.0.1:3310");
    if (scanner === "poison" && data.toString().includes("POISON")) throw new ScannerUnavailableError("Virus scanner: no reply within 30000 ms");
    return { status: "clean" };
  } });
  const r = await register({ orgName: "Round2", domain: "r2.test", localPart: "me", displayName: "Me", password: PW }, client);
  userId = r.user.id;
  ctx = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "admin");
});
afterAll(() => { setSourceFactory(null); setVirusScanner(undefined); delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS; });

describe("external IMAP sync during an outage", () => {
  it("doesn't skip a good message however many runs the scanner is down, but still skips a bad one", async () => {
    const good = msg("Good during outage");
    const poison = msg("Bad attachment", { poison: true });
    const after = msg("After the bad one");
    server.folders = [folder("INBOX", [good, poison, after])];
    const a = await addAccount(ctx, userId, { host: "203.0.113.5", password: "x", initialSync: "all", email: "imap@gmail.com", username: "imap@gmail.com", deliverTo: "inbox" });
    scanner = "down";
    for (let run = 1; run <= 4; run++) {
      await runSync();
      const s = (await accountState(a.id)).INBOX!;
      expect(s.failCount).toBeUndefined(); // the outage isn't the message's fault
      expect(s.lastUid).toBe(good.uid - 1);
    }
    expect(await subjectsIn(ctx.mailboxId)).not.toContain("Good during outage");
    scanner = "poison"; // back up; one file hangs clamd
    for (let run = 1; run <= 3; run++) {
      await runSync();
      expect((await accountState(a.id)).INBOX).toMatchObject({ lastUid: good.uid, failUid: poison.uid, failCount: run });
    }
    await runSync(); // given up on after MAX_MESSAGE_ATTEMPTS
    const s = (await accountState(a.id)).INBOX!;
    expect(s.lastUid).toBe(after.uid);
    expect(s.failUid).toBeUndefined();
    const got = await subjectsIn(ctx.mailboxId);
    expect(got).toEqual(expect.arrayContaining(["Good during outage", "After the bad one"]));
    expect(got).not.toContain("Bad attachment");
    scanner = "up";
  });
});

describe("migration during an outage", () => {
  it("retries without counting attempts against the message", async () => {
    const admin = await adminContext(userId);
    const good = msg("Mig good");
    server.folders = [folder("INBOX", [good])];
    const { id } = await createMigration(admin, { name: "R2", host: "203.0.113.10" });
    await addAccounts(admin, id, [{ username: "src", password: "x", mailboxId: ctx.mailboxId }]);
    await startAccounts(admin, id);
    const acct = (await getDb().query.migrationAccounts.findFirst({ where: eq(schema.migrationAccounts.migrationId, id) }))!;
    scanner = "down";
    for (let attempt = 1; attempt <= 4; attempt++) {
      // Round 3: an outage on our side queues the account again later instead of spending the job's attempts.
      await expect(migrationJob({ accountId: acct.id }, { attempt, jobId: "t" })).resolves.toBeUndefined();
      const row = (await getDb().query.migrationAccounts.findFirst({ where: eq(schema.migrationAccounts.id, acct.id) }))!;
      expect(row.status).toBe("queued");
      expect(row.lastError).toMatch(/our side is unavailable/);
      expect(row.folderState.INBOX!).not.toHaveProperty("failCount");
      expect(row.folderState.INBOX!).not.toHaveProperty("failTries");
    }
    const { rows: later } = await getPool().query(`select run_at from jobs where queue = 'migration.account' and status = 'pending' and payload->>'accountId' = $1 and payload ? 'outageSince'`, [acct.id]);
    expect(later).toHaveLength(4);
    for (const j of later) expect(new Date(j.run_at as string).getTime()).toBeGreaterThan(Date.now() + 60_000);
    scanner = "up";
    await migrationJob({ accountId: acct.id }, { attempt: 5, jobId: "t" });
    const done = (await getDb().query.migrationAccounts.findFirst({ where: eq(schema.migrationAccounts.id, acct.id) }))!;
    expect(done).toMatchObject({ status: "done", messagesImported: 1, messagesSkipped: 0 });
  });
});

// ---------------------------------------------------------------- 3 + 4: POP3 (outage, batched progress)
describe("external POP3 sync", () => {
  let pop: net.Server;
  afterAll(async () => { await new Promise<void>((r) => pop.close(() => r())); });

  it("keeps a good message through an outage, then copies everything with batched progress saves", async () => {
    const remote = await register({ orgName: "Remote2", domain: "remote2.test", localPart: "me", displayName: "Remote", password: PW }, client);
    await updateClientSettings(remote.user.id, { popEnabled: true });
    pop = createPop3Server({ allowPlaintext: true });
    const port = await new Promise<number>((res) => pop.listen(0, "127.0.0.1", () => res((pop.address() as net.AddressInfo).port)));
    const put = (subject: string) => ingestRaw(Buffer.from(`From: x@far.example\r\nTo: me@remote2.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@pop2>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nhi\r\n--b\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="a.bin"\r\n\r\nx\r\n--b--\r\n`),
      { mailFrom: "x@far.example", rcptTo: ["me@remote2.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    for (let i = 0; i < 30; i++) await put(`Pop2 ${i}`);
    const a = await addAccount(ctx, userId, { protocol: "pop3", email: "me@remote2.test", host: "127.0.0.1", port, secure: false, username: "me@remote2.test", password: PW, initialSync: "all", deliverTo: "folder" });
    scanner = "down";
    for (let run = 1; run <= 4; run++) {
      await runSync();
      const s = (await accountState(a.id)).pop3!;
      expect(s.failCount).toBeUndefined();
      expect(s.uidls).toEqual([]);
    }
    scanner = "up";
    await runSync();
    const s = (await accountState(a.id)).pop3!;
    expect(s.uidls).toHaveLength(30); // the batches and the final save left nothing out
    const got = await subjectsIn(ctx.mailboxId);
    for (let i = 0; i < 30; i++) expect(got).toContain(`Pop2 ${i}`);
  });
});
