import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { addAccount, listAccounts, removeAccount, testAccount } from "@/server/mail/external-sync";
import { Pop3Client } from "@/server/mail/pop3-client";
import { createPop3Server } from "@/server/access/pop3";
import { ingestRaw } from "@/server/mail/ingest";
import { updateClientSettings } from "@/server/access/auth";
import { claimJobs, runJob } from "@/server/platform/jobs";
import { handlers } from "@/server/jobs/handlers";
import { getDb, getPool, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ctx: MailboxContext, userId = "", remoteMb = "", popPort = 0;
const servers: net.Server[] = [];
const ids: string[] = [];

let n = 0;
const remoteMail = (subject: string, opts: { daysAgo?: number; body?: string } = {}) => {
  const date = new Date(Date.now() - (opts.daysAgo ?? 0) * 86400_000).toUTCString();
  const raw = `From: Far <x@far.example>\r\nTo: me@remote.test\r\nSubject: ${subject}\r\nDate: ${date}\r\nMessage-ID: <pop-${++n}@far>\r\n\r\n${opts.body ?? "hello"}\r\n`;
  return ingestRaw(Buffer.from(raw), { mailFrom: "x@far.example", rcptTo: ["me@remote.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
};
const account = (extra: Record<string, unknown> = {}) => ({ protocol: "pop3", email: "me@remote.test", host: "127.0.0.1", port: popPort, secure: false, username: "me@remote.test", password: PW, deliverTo: "folder", ...extra });

async function runSync() {
  await getPool().query(`update jobs set run_at = now() where status = 'pending' and queue = 'external.sync'`);
  for (const j of await claimJobs(["external.sync"], "test", 20)) expect(await runJob(j, handlers[j.queue]!)).toBe("done");
}
const local = async () => (await getDb().select({ s: schema.messages.subject, f: schema.folders.name, text: schema.messages.textBody, isRead: schema.messages.isRead })
  .from(schema.messages).innerJoin(schema.folders, eq(schema.folders.id, schema.messages.folderId)).where(eq(schema.messages.mailboxId, ctx.mailboxId)));
const remoteCount = async () => (await getDb().select({ id: schema.messages.id }).from(schema.messages).where(eq(schema.messages.mailboxId, remoteMb))).length;

beforeAll(async () => {
  await resetDb();
  process.env.MIGRATION_ALLOW_PRIVATE_HOSTS = "true";
  const remote = await register({ orgName: "Remote", domain: "remote.test", localPart: "me", displayName: "Remote me", password: PW }, client);
  remoteMb = (await listAccessibleMailboxes(remote.user.id))[0]!.id;
  await updateClientSettings(remote.user.id, { popEnabled: true });
  const r = await register({ orgName: "Here", domain: "here.test", localPart: "me", displayName: "Me", password: PW }, client);
  userId = r.user.id;
  ctx = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "admin");
  const s = createPop3Server({ allowPlaintext: true });
  popPort = await new Promise<number>((res) => s.listen(0, "127.0.0.1", () => res((s.address() as net.AddressInfo).port)));
  servers.push(s);
});
afterAll(async () => {
  delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS;
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
});

describe("POP3 client", () => {
  it("signs in, lists and downloads exactly, and refuses plaintext without STLS", async () => {
    await remoteMail("Dots", { body: ".starts with a dot\r\n..two dots\r\n." });
    const c = await Pop3Client.connect({ host: "127.0.0.1", port: popPort, secure: false, username: "me@remote.test", password: PW });
    try {
      const list = await c.uidl();
      expect(list).toHaveLength(1);
      const raw = (await c.retrieve(list[0]!.n)).toString("latin1");
      expect(raw).toContain("\r\n\r\n.starts with a dot\r\n..two dots\r\n.\r\n");
      expect((await c.headers(list[0]!.n))!.toString("latin1")).toMatch(/^From: Far/);
      expect((await c.list()).get(list[0]!.n)).toBeGreaterThan(50);
    } finally { await c.quit(); }
    await expect(Pop3Client.connect({ host: "127.0.0.1", port: popPort, secure: false, username: "me@remote.test", password: "wrong" })).rejects.toThrow();
    await expect(Pop3Client.connect({ host: "127.0.0.1", port: popPort, secure: false, username: "me@remote.test", password: PW }, { allowPlaintext: false }))
      .rejects.toThrow(/doesn't offer encryption/);
    await expect(Pop3Client.connect({ host: "127.0.0.1", port: popPort, secure: false, username: "me\r\nDELE 1", password: PW })).rejects.toThrow(/line breaks/);
  });
});

describe("external POP3 accounts", () => {
  it("tests the sign-in before saving", async () => {
    await expect(testAccount(ctx.mailboxId, account({ password: "wrong" }))).rejects.toThrow(/rejected the username or password/);
    expect(await testAccount(ctx.mailboxId, account())).toEqual({ ok: true, folders: 1, messages: 1 });
  });

  it("copies everything the first time, then only new mail, and never deletes on the server", async () => {
    await remoteMail("Second");
    const a = await addAccount(ctx, userId, account({ initialSync: "all", folderScope: "all" }));
    ids.push(a.id);
    expect(a).toMatchObject({ protocol: "pop3", folderScope: "inbox", targetFolderName: "me@remote.test" });
    await runSync();
    let mine = await local();
    expect(mine.map((m) => m.s).sort()).toEqual(["Dots", "Second"]);
    expect(mine.every((m) => m.f === "me@remote.test" && !m.isRead)).toBe(true);
    expect(mine.find((m) => m.s === "Dots")!.text).toContain(".starts with a dot\n..two dots\n.");

    await runSync();
    expect(await local()).toHaveLength(2);
    await remoteMail("Third");
    await runSync();
    mine = await local();
    expect(mine.map((m) => m.s).sort()).toEqual(["Dots", "Second", "Third"]);
    expect(await remoteCount()).toBe(3);

    // Mail removed on the server is forgotten, so the saved state doesn't grow forever.
    await getDb().delete(schema.messages).where(eq(schema.messages.subject, "Dots"));
    await runSync();
    const st = (await getDb().query.externalAccounts.findFirst({ where: eq(schema.externalAccounts.id, a.id) }))!;
    expect(st.syncState.pop3!.uidls).toHaveLength(2);
    expect(st.messagesImported).toBe(3);
    expect(st.lastError).toBeNull();
    expect((await listAccounts(ctx.mailboxId)).accounts[0]).toMatchObject({ protocol: "pop3", messagesImported: 3 });
    await removeAccount(ctx, userId, a.id);
  });

  it("the first time, can take only the last 30 days or only new mail", async () => {
    await getDb().delete(schema.messages).where(eq(schema.messages.mailboxId, ctx.mailboxId));
    await remoteMail("Old", { daysAgo: 90 });
    const recent = await addAccount(ctx, userId, account({ initialSync: "recent", deliverTo: "inbox" }));
    await runSync();
    expect((await local()).map((m) => m.s).sort()).toEqual(["Second", "Third"]);
    await removeAccount(ctx, userId, recent.id);

    await getDb().delete(schema.messages).where(eq(schema.messages.mailboxId, ctx.mailboxId));
    const fresh = await addAccount(ctx, userId, account({ initialSync: "new", deliverTo: "inbox" }));
    await runSync();
    expect(await local()).toEqual([]);
    await remoteMail("Brand new");
    await runSync();
    expect((await local()).map((m) => m.s)).toEqual(["Brand new"]);
    await removeAccount(ctx, userId, fresh.id);
  });
});
