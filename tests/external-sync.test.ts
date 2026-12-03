import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { listPolicies, updatePolicy } from "@/server/admin/policies";
import { addAccount, ensureSyncScheduled, listAccounts, removeAccount, syncNow, updateAccount } from "@/server/mail/external-sync";
import { setSourceFactory, SourceAuthError, type MailSource, type SourceFolder } from "@/server/migration/source";
import { claimJobs, enqueue, runJob } from "@/server/platform/jobs";
import { handlers } from "@/server/jobs/handlers";
import { getDb, getPool, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ctx: MailboxContext, userId: string;

type FakeMsg = { uid: number; raw: string; flags: string[]; date: Date };
const server: { folders: (SourceFolder & { uidValidity: string; msgs: FakeMsg[] })[]; password: string } = { folders: [], password: "app-pass" };
let n = 0;
const msg = (subject: string, daysAgo = 0, flags: string[] = []): FakeMsg => ({ uid: ++n, raw: `From: x@far.example\r\nTo: me@gmail.com\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}${n}@far>\r\n\r\nhi\r\n`, flags, date: new Date(Date.now() - daysAgo * 86400_000) });
const folder = (path: string, specialUse?: string, msgs: FakeMsg[] = []) => ({ path, name: path, delimiter: "/", specialUse, selectable: true, uidValidity: "1", msgs });
function fakeSource(): MailSource {
  let open: (typeof server.folders)[number] | undefined;
  return {
    async listFolders() { return server.folders.map(({ uidValidity: _u, msgs: _m, ...f }) => f); },
    async openFolder(path, after, since) {
      open = server.folders.find((f) => f.path === path)!;
      return { uidValidity: open.uidValidity, uids: open.msgs.filter((m) => m.uid > after && (!since || m.date >= since)).map((m) => m.uid) };
    },
    async sizes(uids) { return new Map(uids.map((u) => [u, 100])); },
    async *fetch(uids) { for (const m of open!.msgs.filter((x) => uids.includes(x.uid))) yield { uid: m.uid, source: Buffer.from(m.raw), flags: new Set(m.flags), internalDate: m.date }; },
    async close() {},
  };
}

/** Run due sync jobs once (drainJobs would loop forever: every run schedules the next). */
async function runSync() {
  await getPool().query(`update jobs set run_at = now() where status = 'pending' and queue = 'external.sync'`);
  for (const j of await claimJobs(["external.sync"], "test", 20)) expect(await runJob(j, handlers[j.queue]!)).toBe("done");
}
const subjects = async (folderName?: string) => {
  const rows = await getDb().select({ s: schema.messages.subject, f: schema.folders.name, kind: schema.folders.kind, parentId: schema.folders.parentId, isRead: schema.messages.isRead }).from(schema.messages)
    .innerJoin(schema.folders, eq(schema.folders.id, schema.messages.folderId)).where(eq(schema.messages.mailboxId, ctx.mailboxId));
  return rows.filter((r) => !folderName || r.f === folderName);
};
const pendingSync = async (id: string) => (await getPool().query(`select run_at from jobs where queue = 'external.sync' and dedupe_key = $1 and status = 'pending'`, [`ext:${id}`])).rows as { run_at: Date }[];

beforeAll(async () => {
  await resetDb();
  process.env.MIGRATION_ALLOW_PRIVATE_HOSTS = "true";
  setSourceFactory(async (cfg) => { if (cfg.password !== server.password) throw new SourceAuthError("rejected"); return fakeSource(); });
  const r = await register({ orgName: "Ext", domain: "ext.test", localPart: "me", displayName: "Me", password: PW }, client);
  userId = r.user.id;
  const mb = (await listAccessibleMailboxes(userId))[0]!;
  ctx = await requireMailbox(userId, mb.id, "admin");
});
afterAll(() => { setSourceFactory(null); delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS; });

const input = (over: Record<string, unknown> = {}) => ({ email: "me@gmail.com", host: "203.0.113.5", username: "me@gmail.com", password: server.password, ...over });

describe("external accounts", () => {
  it("saves only working sign-ins and fetches the last 30 days into its own folder", async () => {
    server.folders = [folder("INBOX", undefined, [msg("Old news", 90), msg("Recent", 3, ["\\Seen"])]), folder("Spam", "\\Junk", [msg("Junk")])];
    await expect(addAccount(ctx, userId, input({ password: "wrong" }))).rejects.toThrow(/app password/);
    const a = await addAccount(ctx, userId, input());
    await expect(addAccount(ctx, userId, input())).rejects.toThrow(/already connected/);
    await runSync();
    const got = await subjects("me@gmail.com");
    expect(got.map((r) => r.s)).toEqual(["Recent"]);
    expect(got[0]!.isRead).toBe(true);
    const [next] = await pendingSync(a.id);
    expect(next!.run_at.getTime()).toBeGreaterThan(Date.now() + 9 * 60_000); // next check in ~10 minutes
    expect((await listAccounts(ctx.mailboxId)).accounts[0]).toMatchObject({ status: "active", messagesImported: 1, lastError: null });
  });

  it("fetches only new mail on later runs, and Fetch now pulls the schedule forward", async () => {
    const [a] = (await listAccounts(ctx.mailboxId)).accounts;
    server.folders[0]!.msgs.push(msg("Brand new"));
    await syncNow(ctx.mailboxId, a!.id);
    expect((await pendingSync(a!.id))).toHaveLength(1); // pulled forward, not duplicated
    expect((await pendingSync(a!.id))[0]!.run_at.getTime()).toBeLessThan(Date.now() + 1000);
    await runSync();
    expect((await subjects("me@gmail.com")).map((r) => r.s).sort()).toEqual(["Brand new", "Recent"]);
  });

  it("stops on a rejected password and resumes after it is updated", async () => {
    const [a] = (await listAccounts(ctx.mailboxId)).accounts;
    server.password = "rotated";
    await runSync();
    expect((await listAccounts(ctx.mailboxId)).accounts[0]).toMatchObject({ status: "error", lastError: expect.stringMatching(/rejected the password/) });
    expect(await pendingSync(a!.id)).toHaveLength(0);
    await expect(updateAccount(ctx, userId, a!.id, { password: "still-wrong" })).rejects.toThrow();
    server.folders[0]!.msgs.push(msg("After rotation"));
    await updateAccount(ctx, userId, a!.id, { password: "rotated" });
    await runSync();
    expect((await listAccounts(ctx.mailboxId)).accounts[0]!.status).toBe("active");
    expect((await subjects("me@gmail.com")).some((r) => r.s === "After rotation")).toBe(true);
    await removeAccount(ctx, userId, a!.id);
  });

  it("'only new mail' skips existing mail; 'all folders' keeps the folder tree and skips spam", async () => {
    server.folders = [folder("INBOX", undefined, [msg("Existing")]), folder("Work/Clients", undefined, [msg("Client note", 400)]), folder("Sent", "\\Sent", [msg("I wrote this", 1)]), folder("Junk", "\\Junk", [msg("Spam!")])];
    const a = await addAccount(ctx, userId, input({ email: "me@work.example", username: "me", folderScope: "all", initialSync: "new" }));
    await runSync();
    expect(await subjects("me@work.example")).toHaveLength(0);
    server.folders[0]!.msgs.push(msg("Fresh"));
    server.folders[1]!.msgs.push(msg("New client mail"));
    await syncNow(ctx.mailboxId, a.id);
    await runSync();
    const all = await subjects();
    expect(all.find((r) => r.s === "Fresh")?.f).toBe("me@work.example");
    const client = all.find((r) => r.s === "New client mail")!;
    expect(client.f).toBe("Clients");
    const parent = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, client.parentId!) });
    expect(parent?.name).toBe("Work");
    expect(all.some((r) => r.s === "Spam!" || r.s === "Existing" || r.s === "I wrote this")).toBe(false);
    await removeAccount(ctx, userId, a.id);
  });

  it("respects the organization's mail policy", async () => {
    const admin = await adminContext(userId);
    const a = await addAccount(ctx, userId, input({ email: "me@yahoo.com", username: "me@yahoo.com" }));
    const policyId = (await listPolicies(admin)).find((p) => p.isDefault)!.id;
    await updatePolicy(admin, policyId, { rules: { externalAccounts: false } });
    await runSync();
    expect((await listAccounts(ctx.mailboxId))).toMatchObject({ allowed: false, accounts: [{ status: "paused" }] });
    await expect(addAccount(ctx, userId, input({ email: "x@other.example", username: "x" }))).rejects.toThrow(/doesn't allow/);
    await expect(updateAccount(ctx, userId, a.id, { paused: false })).rejects.toThrow(/doesn't allow/);
    await updatePolicy(admin, policyId, { rules: { externalAccounts: true } });
  });

  it("runs spam scoring, sender lists and incoming filters on fetched mail, but not on sent mail", async () => {
    await getDb().insert(schema.senderLists).values({ mailboxId: ctx.mailboxId, listType: "block", value: "@spammer.example" });
    await getDb().insert(schema.filters).values({
      mailboxId: ctx.mailboxId, name: "Invoices", direction: "incoming", match: "all", position: 0,
      conditions: [{ field: "subject", op: "contains", value: "Invoice" }],
      actions: [{ type: "flag", flag: "followup" }, { type: "mark_read" }, { type: "forward", to: "boss@far.example" }],
    });
    const spam: FakeMsg = { uid: ++n, raw: `From: bad@spammer.example\r\nTo: me@gmail.com\r\nSubject: Cheap pills\r\nMessage-ID: <pills${n}@far>\r\n\r\nbuy\r\n`, flags: [], date: new Date() };
    server.folders = [folder("INBOX", undefined, [msg("Invoice 42"), spam]), folder("Sent", "\\Sent", [msg("Invoice we sent")])];
    await addAccount(ctx, userId, input({ email: "me@outlook.com", username: "me@outlook.com", folderScope: "all" }));
    await runSync();
    const rows = await getDb().select({ s: schema.messages.subject, kind: schema.folders.kind, flag: schema.messages.flag, isRead: schema.messages.isRead }).from(schema.messages)
      .innerJoin(schema.folders, eq(schema.folders.id, schema.messages.folderId)).where(eq(schema.messages.mailboxId, ctx.mailboxId));
    const get = (s: string) => rows.find((r) => r.s === s);
    expect(get("Invoice 42")).toMatchObject({ kind: "custom", flag: "followup", isRead: true });
    expect(get("Cheap pills")?.kind).toBe("spam");
    expect(get("Invoice we sent")?.flag).toBe("none"); // sent mail isn't filtered
    // Filter actions that send mail don't run for fetched mail.
    expect((await getPool().query(`select 1 from jobs where queue = 'mail.forward'`)).rows).toHaveLength(0);
  });

  it("maintenance re-creates missing schedules", async () => {
    const [a] = (await listAccounts(ctx.mailboxId)).accounts;
    await updateAccount(ctx, userId, a!.id, { paused: false });
    await getPool().query(`delete from jobs where queue = 'external.sync'`);
    await ensureSyncScheduled();
    expect(await pendingSync(a!.id)).toHaveLength(1);
  });
});

describe("job engine", () => {
  it("periodic jobs reschedule themselves (maintenance used to run only once per worker start)", async () => {
    await getPool().query(`delete from jobs where queue = 'maintenance'`);
    await enqueue("maintenance", {}, { dedupeKey: "maintenance" });
    const [job] = await claimJobs(["maintenance"], "test", 1);
    expect(await runJob(job!, handlers.maintenance!)).toBe("done");
    const { rows } = await getPool().query(`select run_at from jobs where queue = 'maintenance' and status = 'pending'`);
    expect(rows).toHaveLength(1);
    expect(new Date(rows[0].run_at).getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
  });
});
