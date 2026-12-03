import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { addAccounts, createMigration, getMigration, startAccounts, stopAccounts, testConnection, updateMigration } from "@/server/admin/migration";
import { planFolders, defaultOptions, setSliceMs } from "@/server/migration/engine";
import { isInternalAddress, setSourceFactory, SourceAuthError, vetHost, type MailSource, type SourceFolder } from "@/server/migration/source";
import { createCase, createExport, createSearch, discoveryContext, exportFile, holdCustodians, mboxEntry, runSearch, updateCase, viewMessage } from "@/server/admin/ediscovery";
import { createRule, retentionOverview, updateRule } from "@/server/admin/retention";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ctx: Awaited<ReturnType<typeof adminContext>>;
let annMb: string, benMb: string, benUser: string;

// ---------------------------------------------------------------- fake IMAP server
type FakeMsg = { uid: number; raw: string; flags: string[]; date: Date };
const server: { folders: (SourceFolder & { uidValidity: string; msgs: FakeMsg[] })[]; password: string; fetched: number } = { folders: [], password: "src-pass", fetched: 0 };
const eml = (subject: string, id: string, from = "old@legacy.example") => `From: ${from}\r\nTo: ben@mig.test\r\nSubject: ${subject}\r\nMessage-ID: <${id}@legacy>\r\nDate: Mon, 6 Jan 2025 10:00:00 +0000\r\n\r\nFrom the old system\r\n`;
function fakeSource(): MailSource {
  let open: (typeof server.folders)[number] | undefined;
  return {
    async listFolders() { return server.folders.map(({ uidValidity: _u, msgs: _m, ...f }) => f); },
    async openFolder(path, after) { open = server.folders.find((f) => f.path === path)!; return { uidValidity: open.uidValidity, uids: open.msgs.map((m) => m.uid).filter((u) => u > after) }; },
    async sizes(uids) { return new Map(uids.map((u) => [u, open!.msgs.find((m) => m.uid === u)!.raw.length])); },
    async *fetch(uids) { for (const m of open!.msgs.filter((x) => uids.includes(x.uid))) { server.fetched++; yield { uid: m.uid, source: Buffer.from(m.raw), flags: new Set(m.flags), internalDate: m.date }; } },
    async close() {},
  };
}

beforeAll(async () => {
  await resetDb();
  process.env.MIGRATION_ALLOW_PRIVATE_HOSTS = "true";
  setSourceFactory(async (cfg) => { if (cfg.password !== server.password) throw new SourceAuthError("The server rejected the username or password"); return fakeSource(); });
  const r = await register({ orgName: "Mig", domain: "mig.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ctx = await adminContext(r.user.id);
  annMb = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const inv = await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" });
  benUser = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  benMb = (await listAccessibleMailboxes(benUser))[0]!.id;
});
afterAll(() => { setSourceFactory(null); delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS; setSliceMs(4 * 60_000); });

describe("migration", () => {
  it("plans folders: special folders map, duplicates/drafts/spam are skipped, nested paths are kept", () => {
    const f = (path: string, specialUse?: string, selectable = true): SourceFolder => ({ path, name: path.split("/").pop()!, delimiter: "/", specialUse, selectable });
    const plans = planFolders([f("INBOX"), f("[Gmail]", undefined, false), f("[Gmail]/All Mail", "\\All"), f("[Gmail]/Sent Mail", "\\Sent"), f("[Gmail]/Spam", "\\Junk"), f("Drafts", "\\Drafts"), f("INBOX/Projects/2025"), f("Old")], { ...defaultOptions(), excludeFolders: ["old"] });
    const by = Object.fromEntries(plans.map((p) => [p.path, p]));
    expect(by["INBOX"]).toMatchObject({ kind: "inbox" });
    expect(by["[Gmail]/Sent Mail"]).toMatchObject({ kind: "sent", direction: "outbound" });
    expect(by["INBOX/Projects/2025"]).toMatchObject({ kind: "custom", segments: ["Projects", "2025"] });
    for (const p of ["[Gmail]", "[Gmail]/All Mail", "[Gmail]/Spam", "Drafts", "Old"]) expect(by[p]).toHaveProperty("skip");
  });

  it("refuses internal network addresses unless allowed", async () => {
    expect(isInternalAddress("10.1.2.3")).toBe(true);
    expect(isInternalAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isInternalAddress("8.8.8.8")).toBe(false);
    delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS;
    await expect(vetHost("127.0.0.1")).rejects.toThrow(/private or internal/);
    process.env.MIGRATION_ALLOW_PRIVATE_HOSTS = "true";
  });

  it("copies folders with dates and flags, resumes without duplicates, and syncs only new mail", async () => {
    server.folders = [
      { path: "INBOX", name: "INBOX", delimiter: "/", selectable: true, uidValidity: "7", msgs: [1, 2, 3].map((i) => ({ uid: i, raw: eml(`Old ${i}`, `in${i}`), flags: i === 1 ? ["\\Seen", "\\Flagged"] : [], date: new Date("2025-01-0" + i + "T09:00:00Z") })) },
      { path: "Sent", name: "Sent", delimiter: "/", specialUse: "\\Sent", selectable: true, uidValidity: "1", msgs: [{ uid: 5, raw: eml("Sent before", "s1", "ben@mig.test"), flags: ["\\Seen"], date: new Date("2025-02-01T00:00:00Z") }] },
      { path: "Clients/Acme", name: "Acme", delimiter: "/", selectable: true, uidValidity: "1", msgs: [{ uid: 9, raw: eml("Acme contract", "a1"), flags: [], date: new Date("2025-03-01T00:00:00Z") }] },
    ];
    const { id } = await createMigration(ctx, { name: "Legacy", host: "203.0.113.10", port: 993 });
    expect((await testConnection(ctx, id, { username: "ben", password: "wrong" })).ok).toBe(false);
    const t = await testConnection(ctx, id, { username: "ben", password: server.password });
    expect(t.folders.filter((f) => f.copy).map((f) => f.path)).toEqual(["INBOX", "Sent", "Clients/Acme"]);

    await addAccounts(ctx, id, [{ username: "ben", password: server.password, mailboxId: benMb }]);
    const detail0 = await getMigration(ctx, id);
    expect(JSON.stringify(detail0)).not.toContain(server.password);
    await startAccounts(ctx, id);
    await drainJobs();

    const acct = (await getMigration(ctx, id)).accounts[0]!;
    expect(acct).toMatchObject({ status: "done", messagesImported: 5, messagesTotal: 5 });
    const old1 = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, benMb), eq(schema.messages.subject, "Old 1")) });
    expect(old1).toMatchObject({ isRead: true, flag: "important" });
    expect(old1!.receivedAt.toISOString()).toBe("2025-01-01T09:00:00.000Z");
    const sent = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, benMb), eq(schema.messages.subject, "Sent before")) });
    const sentFolder = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, sent!.folderId) });
    expect(sentFolder?.kind).toBe("sent");
    expect(sent!.direction).toBe("outbound");
    const acme = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, benMb), eq(schema.messages.subject, "Acme contract")) });
    const acmeFolder = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, acme!.folderId) });
    const parent = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, acmeFolder!.parentId!) });
    expect([parent?.name, acmeFolder?.name]).toEqual(["Clients", "Acme"]);

    // Sync again: only the new message is fetched.
    server.fetched = 0;
    server.folders[0]!.msgs.push({ uid: 4, raw: eml("New 4", "in4"), flags: [], date: new Date() });
    await startAccounts(ctx, id);
    await drainJobs();
    expect(server.fetched).toBe(1);
    expect((await getMigration(ctx, id)).accounts[0]).toMatchObject({ status: "done", messagesImported: 6 });

    // UIDVALIDITY changed: folder re-read, but per-folder dedupe prevents copies.
    server.folders[0]!.uidValidity = "8";
    await startAccounts(ctx, id);
    await drainJobs();
    const inboxCopies = await getDb().select().from(schema.messages).where(and(eq(schema.messages.mailboxId, benMb), eq(schema.messages.subject, "Old 2")));
    expect(inboxCopies).toHaveLength(1);
  });

  it("time-slices long runs, honours Stop, and fails on bad credentials", async () => {
    server.folders = [{ path: "INBOX", name: "INBOX", delimiter: "/", selectable: true, uidValidity: "1", msgs: Array.from({ length: 60 }, (_, i) => ({ uid: i + 1, raw: eml(`Bulk ${i}`, `b${i}`), flags: [], date: new Date() })) }];
    const { id } = await createMigration(ctx, { name: "Bulk", host: "203.0.113.10" });
    await addAccounts(ctx, id, [{ username: "ann", password: server.password, mailboxId: annMb }, { username: "x", password: "nope", mailboxId: benMb }]);
    setSliceMs(0); // every chunk boundary ends the slice and queues a continuation
    await startAccounts(ctx, id);
    await drainJobs(40);
    setSliceMs(4 * 60_000);
    const accts = (await getMigration(ctx, id)).accounts;
    expect(accts.find((a) => a.username === "ann")).toMatchObject({ status: "done", messagesImported: 60 });
    expect(accts.find((a) => a.username === "x")).toMatchObject({ status: "failed", lastError: expect.stringMatching(/rejected/) });

    await updateMigration(ctx, id, { name: "Bulk renamed" });
    expect((await getMigration(ctx, id))).toMatchObject({ name: "Bulk renamed", port: 993, options: { skipSpamTrash: true } });
    await startAccounts(ctx, id);
    expect((await stopAccounts(ctx, id)).stopped).toBe(2);
    await drainJobs();
    expect((await getMigration(ctx, id)).accounts.every((a) => a.status === "stopped")).toBe(true);
  });
});

describe("ediscovery", () => {
  it("is limited to super admins", async () => {
    await expect(discoveryContext(benUser)).rejects.toThrow(/Administrator|super admins/);
    await expect(discoveryContext(ctx.userId)).resolves.toBeTruthy();
  });

  it("searches across mailboxes, audits views, exports mbox + manifest, and places holds", async () => {
    const send = (to: string, subject: string, body: string) => ingestRaw(
      Buffer.from(`From: Vendor <sales@vendor.example>\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@v>\r\n\r\n${body}\r\nFrom here on, terms apply.\r\n`),
      { mailFrom: "sales@vendor.example", rcptTo: [to] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    await send("ann@mig.test", "Project Falcon pricing", "falcon discount");
    await send("ben@mig.test", "Falcon follow-up", "about falcon");
    await send("ben@mig.test", "Lunch", "unrelated");

    const c = await createCase(ctx, { name: "Vendor dispute" });
    const s = await createSearch(ctx, c.id, { name: "Falcon", query: "falcon from:vendor.example" });
    const r = await runSearch(ctx, c.id, s.id);
    expect(r.total?.count).toBe(2);
    expect(r.items.map((i) => i.address).sort()).toEqual(["ann@mig.test", "ben@mig.test"]);
    await expect(createSearch(ctx, c.id, { name: "Bad", query: "before:notadate" })).rejects.toThrow();

    const onlyBen = await createSearch(ctx, c.id, { name: "Ben", query: "falcon", allMailboxes: false, mailboxIds: [benMb] });
    expect((await runSearch(ctx, c.id, onlyBen.id)).total?.count).toBe(1);

    const v = await viewMessage(ctx, c.id, r.items[0]!.id);
    expect(v.textBody).toContain("falcon");
    const views = await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "admin.ediscovery.message_view"));
    expect(views).toHaveLength(1);

    const ex = await createExport(ctx, c.id, s.id);
    expect(ex.messages).toBe(2);
    await drainJobs();
    const mbox = (await exportFile(ctx, c.id, ex.id, "mbox")).data.toString("latin1");
    expect(mbox.match(/^From MAILER-DAEMON /gm)).toHaveLength(2);
    expect(mbox).toContain("\n>From here on, terms apply.");
    const manifest = (await exportFile(ctx, c.id, ex.id, "manifest")).data.toString("utf8");
    expect(manifest.trim().split("\r\n")).toHaveLength(3);
    // The same mail as .eml files in a ZIP, by mailbox and folder, with the manifest.
    const { readZip } = await import("@/server/mail/attachment-text");
    const zip = await exportFile(ctx, c.id, ex.id, "zip");
    expect(zip.filename).toMatch(/-eml\.zip$/);
    const entries = readZip(zip.data, () => true);
    const emls = [...entries.keys()].filter((k) => k.endsWith(".eml"));
    expect(emls).toHaveLength(2);
    expect(emls.every((k) => /^[^/]+@[^/]+\/.+\/\d{5} .+\.eml$/.test(k))).toBe(true);
    expect(entries.get("manifest.csv")!.toString("utf8")).toBe(manifest);

    await holdCustodians(ctx, c.id, [benMb]);
    const ben = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, benMb) });
    expect(ben?.legalHoldNote).toBe("eDiscovery case: Vendor dispute");

    await updateCase(ctx, c.id, { status: "closed" });
    await expect(runSearch(ctx, c.id, s.id)).rejects.toThrow(/closed/);
    await expect(exportFile(ctx, c.id, ex.id, "mbox")).rejects.toThrow(/closed/);
  });

  it("mbox escaping is reversible-safe for nested From lines", () => {
    const out = mboxEntry(Buffer.from("Subject: x\n\nFrom me\n>From you\n"), new Date("2025-01-02T03:04:05Z")).toString("latin1");
    expect(out.split("\n")[0]).toBe("From MAILER-DAEMON Thu Jan  2 03:04:05 2025");
    expect(out).toContain("\n>From me\n>>From you\n");
  });
});

describe("retention rule partial update", () => {
  it("turning a rule off keeps who it applies to", async () => {
    const rule = await createRule(ctx, { name: "Ben only", folderKinds: ["inbox"], days: 400, appliesToAll: false, mailboxIds: [benMb] });
    await updateRule(ctx, rule.id, { enabled: false });
    const r = (await retentionOverview(ctx)).rules.find((x) => x.id === rule.id)!;
    expect(r).toMatchObject({ enabled: false, appliesToAll: false, mailboxIds: [benMb] });
  });
});
