import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { drainJobs, resetDb } from "./helpers";
import { beginTotpSetup, confirmTotpSetup, register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createShared } from "@/server/admin/shared";
import { listPolicies, updatePolicy } from "@/server/admin/policies";
import { placeHold, releaseHold } from "@/server/admin/retention";
import { createAppPassword, revokeAppPassword, updateClientSettings } from "@/server/access/auth";
import { createImapServer } from "@/server/access/imap";
import { createPop3Server } from "@/server/access/pop3";
import { createSubmissionServer } from "@/server/access/submission";
import { decodeMUtf7, encodeMUtf7 } from "@/server/access/mime";
import { ingestRaw } from "@/server/mail/ingest";
import { applyAction } from "@/server/mail/mailbox-service";
import { setTransport } from "@/server/mail/delivery";
import { totp } from "@/server/security/crypto";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let annId: string, annMb: string, benId: string, benMb: string, ctx: Awaited<ReturnType<typeof adminContext>>;
let imapPort = 0, popPort = 0, smtpPort = 0;
const servers: { close: (cb?: () => void) => void }[] = [];
const relayed: { from: string; to: string[] }[] = [];
const RAW1 = "From: Client <client@far.example>\r\nTo: ann@ma.test\r\nSubject: Hello IMAP\r\nMessage-ID: <imap-1@far>\r\nDate: Mon, 6 Jan 2025 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"b1\"\r\n\r\n--b1\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nFirst line\r\n.leading dot\r\n--b1\r\nContent-Type: application/pdf; name=\"q.pdf\"\r\nContent-Disposition: attachment; filename=\"q.pdf\"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0x\r\n--b1--\r\n";

const inbound = (to: string, raw: string) => ingestRaw(Buffer.from(raw), { mailFrom: "client@far.example", rcptTo: [to] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
const imap = (user: string, pass: string) => new ImapFlow({ host: "127.0.0.1", port: imapPort, secure: false, doSTARTTLS: false, auth: { user, pass }, logger: false, disableAutoIdle: true } as ConstructorParameters<typeof ImapFlow>[0]);
const msgCount = async (c: ImapFlow, path: string) => ((await c.status(path, { messages: true })) as { messages?: number }).messages;
async function withImap<T>(user: string, pass: string, fn: (c: ImapFlow) => Promise<T>) { const c = imap(user, pass); await c.connect(); try { return await fn(c); } finally { await c.logout().catch(() => c.close()); } }
const listen = (s: { listen: (port: number, host: string, cb: () => void) => unknown; address: () => unknown }) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as net.AddressInfo).port)));

/** A tiny line-based POP3 client. */
async function pop(commands: string[]): Promise<string[]> {
  const sock = net.connect(popPort, "127.0.0.1");
  let buf = "";
  sock.on("data", (d) => (buf += d.toString("latin1")));
  const waitFor = (pred: (s: string) => boolean) => new Promise<string>((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => { if (pred(buf)) { const out = buf; buf = ""; resolve(out); } else if (Date.now() - t0 > 5000) reject(new Error(`timeout: ${buf}`)); else setTimeout(tick, 10); };
    tick();
  });
  await waitFor((s) => s.includes("\r\n"));
  const out: string[] = [];
  for (const c of commands) {
    sock.write(`${c}\r\n`);
    const multi = /^(LIST|UIDL|CAPA)$/i.test(c) || /^(RETR|TOP) /i.test(c);
    out.push(await waitFor((s) => (multi ? s.startsWith("-ERR") ? s.includes("\r\n") : s.endsWith("\r\n.\r\n") : s.includes("\r\n"))));
  }
  sock.end();
  return out;
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { relayed.push(env); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Ma", domain: "ma.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  annId = r.user.id; ctx = await adminContext(annId);
  annMb = (await listAccessibleMailboxes(annId))[0]!.id;
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const inv = await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" });
  benId = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  benMb = (await listAccessibleMailboxes(benId))[0]!.id;
  await createShared(ctx, { displayName: "Support", localPart: "support", domainId, members: [{ userId: annId, access: "delegate" }, { userId: benId, access: "read" }] });
  await inbound("ann@ma.test", RAW1);
  await inbound("support@ma.test", RAW1.replace("imap-1@far", "sup-1@far").replace("Hello IMAP", "Support ticket"));
  const imapServer = createImapServer({ allowPlaintext: true, maxMessageBytes: 10 * 1024 * 1024 });
  const popServer = createPop3Server({ allowPlaintext: true });
  const smtpServer = createSubmissionServer({ allowPlaintext: true, maxMessageBytes: 10 * 1024 * 1024, hostname: "mx.test" });
  imapPort = await listen(imapServer); popPort = await listen(popServer);
  smtpPort = await new Promise<number>((r) => smtpServer.listen(0, "127.0.0.1", () => r((smtpServer.server.address() as net.AddressInfo).port)));
  servers.push(imapServer, popServer, smtpServer);
});
afterAll(async () => { for (const s of servers) await new Promise<void>((r) => s.close(() => r())); });

describe("IMAP", () => {
  it("encodes folder names as modified UTF-7", () => {
    expect(encodeMUtf7("Rechnungen & Belege ü")).toBe("Rechnungen &- Belege &APw-");
    expect(decodeMUtf7(encodeMUtf7("日本語 / ok"))).toBe("日本語 / ok");
  });

  it("signs in, lists folders with special-use flags and shared mailboxes", async () => {
    await expect(withImap("ann@ma.test", "wrong", async () => 0)).rejects.toThrow();
    const list = await withImap("ann@ma.test", PW, (c) => c.list());
    const by = Object.fromEntries(list.map((f) => [f.path, f]));
    expect(by.INBOX).toBeTruthy();
    expect(by.Sent?.specialUse).toBe("\\Sent");
    expect(by.Trash?.specialUse).toBe("\\Trash");
    expect(by.Spam?.specialUse).toBe("\\Junk");
    expect(by.Outbox).toBeUndefined();
    expect(by["Shared/Support/INBOX"]).toBeTruthy();
  });

  it("fetches the exact message, its structure and envelope", async () => {
    await withImap("ann@ma.test", PW, async (c) => {
      const box = await c.mailboxOpen("INBOX");
      expect(box.exists).toBe(1);
      const msg = await c.fetchOne("1", { uid: true, flags: true, envelope: true, bodyStructure: true, source: true, size: true, internalDate: true });
      expect(msg && msg.source!.toString("latin1")).toBe(RAW1);
      if (!msg) throw new Error("no message");
      expect(msg.size).toBe(RAW1.length);
      expect(msg.envelope!.subject).toBe("Hello IMAP");
      expect(msg.envelope!.from![0]).toMatchObject({ name: "Client", address: "client@far.example" });
      expect(msg.envelope!.messageId).toBe("<imap-1@far>");
      expect(msg.bodyStructure!.type).toBe("multipart/mixed");
      expect(msg.bodyStructure!.childNodes!.map((n) => n.type)).toEqual(["text/plain", "application/pdf"]);
      expect(msg.bodyStructure!.childNodes![1]!.dispositionParameters).toMatchObject({ filename: "q.pdf" });
      expect(msg.flags!.has("\\Seen")).toBe(false);
      const part = await c.download("1", "1");
      const chunks: Buffer[] = [];
      for await (const ch of part.content!) chunks.push(ch as Buffer);
      expect(Buffer.concat(chunks).toString()).toContain(".leading dot");
      // Partial header fetch, as clients do for message lists.
      const hdr = await c.fetchOne("1", { headers: ["subject", "from"] });
      expect(hdr && hdr.headers!.toString()).toMatch(/^Subject: Hello IMAP\r\nFrom: Client <client@far\.example>\r\n\r\n$|^From: Client <client@far\.example>\r\nSubject: Hello IMAP\r\n\r\n$/);
    });
  });

  it("keeps flags in sync both ways and pushes new mail while idling", async () => {
    await withImap("ann@ma.test", PW, async (c) => {
      await c.mailboxOpen("INBOX");
      await c.messageFlagsAdd("1", ["\\Seen", "\\Flagged"]);
      const row = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, annMb), eq(schema.messages.subject, "Hello IMAP")) });
      expect(row).toMatchObject({ isRead: true, flag: "important" });
      // A change made on the web shows up at the next NOOP.
      const flags = new Promise<Set<string>>((r) => c.once("flags", (ev: { flags: Set<string> }) => r(ev.flags)));
      await applyAction(annMb, [row!.id], { op: "mark_unread" } as never, { userId: annId });
      await c.noop();
      expect((await flags).has("\\Seen")).toBe(false);
      // New mail arrives during IDLE.
      const exists = new Promise<number>((r) => c.once("exists", (ev: { count: number }) => r(ev.count)));
      const idle = c.idle();
      await new Promise((r) => setTimeout(r, 100));
      await inbound("ann@ma.test", RAW1.replace("imap-1@far", "imap-2@far").replace("Hello IMAP", "Second"));
      expect(await Promise.race([exists, new Promise((_r, j) => setTimeout(() => j(new Error("no push")), 5000))])).toBe(2);
      await c.noop();
      await idle.catch(() => undefined);
    });
  });

  it("searches, moves with COPYUID, appends, and dedupes the Sent copy", async () => {
    await withImap("ann@ma.test", PW, async (c) => {
      await c.mailboxOpen("INBOX");
      expect(await c.search({ subject: "second" }, { uid: false })).toEqual([2]);
      expect(await c.search({ from: "client@far.example" })).toEqual([1, 2]);
      expect(await c.search({ seen: true })).toEqual([]);
      expect(await c.search({ header: { "message-id": "imap-2@far" } })).toEqual([2]);
      await c.mailboxCreate("Projects");
      await c.mailboxCreate("Projects/2025");
      const moved = await c.messageMove("2", "Projects/2025");
      expect(moved && moved.uidMap?.size).toBe(1);
      expect((await msgCount(c, "Projects/2025"))).toBe(1);
      const folder = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, annMb), eq(schema.folders.name, "2025")) });
      expect(folder?.parentId).toBeTruthy();
      const sentRaw = "From: ann@ma.test\r\nTo: x@far.example\r\nSubject: Filed by app\r\nMessage-ID: <app-1@ma.test>\r\n\r\nbody\r\n";
      const r1 = await c.append("Sent", sentRaw, ["\\Seen"]);
      const r2 = await c.append("Sent", sentRaw, ["\\Seen"]);
      expect(r1 && r1.uid).toBeTruthy();
      expect(r2 && r2.uid).toBe(r1 && r1.uid); // same message again: no duplicate
      await c.mailboxRename("Projects", "Clients");
      expect((await c.list()).some((f) => f.path === "Clients/2025")).toBe(true);
    });
  });

  it("deleting moves to Trash; deleting in Trash is permanent unless on legal hold", async () => {
    await withImap("ann@ma.test", PW, async (c) => {
      await c.mailboxOpen("INBOX");
      await c.messageDelete("1"); // \Deleted + EXPUNGE
      expect((await msgCount(c, "INBOX"))).toBe(0);
      await c.mailboxOpen("Trash");
      expect((await msgCount(c, "Trash"))).toBe(1);
      await placeHold(ctx, [annMb], "case");
      await c.messageDelete("1");
      expect((await msgCount(c, "Trash"))).toBe(1); // held: kept
      await releaseHold(ctx, annMb);
      await c.messageDelete("1");
      expect((await msgCount(c, "Trash"))).toBe(0);
    });
  });

  it("enforces shared-mailbox permissions", async () => {
    await withImap("ben@ma.test", PW, async (c) => {
      await c.mailboxOpen("Shared/Support/INBOX");
      await expect(c.messageFlagsAdd("1", ["\\Seen"])).resolves.toBe(false); // read-only: NO
      const row = await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Support ticket") });
      expect(row?.isRead).toBe(false);
    });
  });

  it("requires an app password with two-factor, and follows user and policy switches", async () => {
    const setup = await beginTotpSetup(benId);
    await confirmTotpSetup(benId, totp(setup.secret));
    await expect(withImap("ben@ma.test", PW, async () => 0)).rejects.toThrow();
    const app = await createAppPassword(benId, "Phone");
    expect(app.password).toMatch(/^[a-z]{4} [a-z]{4} [a-z]{4} [a-z]{4}$/);
    expect(await withImap("ben@ma.test", app.password, async (c) => (await c.list()).length)).toBeGreaterThan(3);
    expect(await withImap("ben@ma.test", app.password.replace(/ /g, "-").toUpperCase(), async () => "ok")).toBe("ok"); // typed with dashes or caps
    await updateClientSettings(benId, { imapEnabled: false });
    await expect(withImap("ben@ma.test", app.password, async () => 0)).rejects.toThrow();
    await updateClientSettings(benId, { imapEnabled: true });
    const policyId = (await listPolicies(ctx)).find((p) => p.isDefault)!.id;
    await updatePolicy(ctx, policyId, { rules: { imapAccess: false } });
    await expect(withImap("ben@ma.test", app.password, async () => 0)).rejects.toThrow();
    await updatePolicy(ctx, policyId, { rules: { imapAccess: true } });
    await revokeAppPassword(benId, app.id);
    await expect(withImap("ben@ma.test", app.password, async () => 0)).rejects.toThrow();
  });
});

describe("POP3", () => {
  it("is off until turned on, then downloads the Inbox and applies the delete choice", async () => {
    await inbound("ann@ma.test", RAW1.replace("imap-1@far", "pop-1@far").replace("Hello IMAP", "POP one"));
    const off = await pop(["USER ann@ma.test", `PASS ${PW}`]);
    expect(off[1]).toMatch(/^-ERR .*turned off/);
    await updateClientSettings(annId, { popEnabled: true, popDeleteAction: "trash" });
    const [, pass, stat, uidl, retr, dele, quit] = await pop(["USER ann@ma.test", `PASS ${PW}`, "STAT", "UIDL", "RETR 1", "DELE 1", "QUIT"]);
    expect(pass).toMatch(/^\+OK 1 messages/);
    expect(stat).toMatch(/^\+OK 1 \d+/);
    expect(uidl).toMatch(/^\+OK\r\n1 [0-9a-f-]{36}\r\n\.\r\n$/);
    expect(retr).toContain("Subject: POP one");
    expect(retr).toContain("\r\n..leading dot\r\n"); // dot-stuffed
    expect(dele).toMatch(/^\+OK/);
    expect(quit).toMatch(/^\+OK/);
    const row = await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "POP one") });
    const folder = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, row!.folderId) });
    expect(folder?.kind).toBe("trash");
  });
});

describe("SMTP submission", () => {
  const smtp = (user: string, pass: string) => nodemailer.createTransport({ host: "127.0.0.1", port: smtpPort, secure: false, ignoreTLS: true, auth: { user, pass } });

  it("sends like the web composer: Sent copy, local and remote delivery, no Bcc leak", async () => {
    const info = await smtp("ann@ma.test", PW).sendMail({ from: "Ann Lee <ann@ma.test>", to: "ben@ma.test, partner@far.example", bcc: "secret@far.example", subject: "From my phone", text: "sent from an app", messageId: "<phone-1@ma.test>" });
    expect(info.accepted.sort()).toEqual(["ben@ma.test", "partner@far.example", "secret@far.example"]);
    const sent = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, annMb), eq(schema.messages.subject, "From my phone")) });
    const sentFolder = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, sent!.folderId) });
    expect(sentFolder?.kind).toBe("sent");
    expect(sent!.bccList).toEqual([{ address: "secret@far.example" }]);
    const benCopy = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, benMb), eq(schema.messages.subject, "From my phone")) });
    expect(benCopy).toBeTruthy();
    await drainJobs();
    expect(relayed.at(-1)).toMatchObject({ from: "ann@ma.test" });
    expect(relayed.at(-1)!.to.sort()).toEqual(["partner@far.example", "secret@far.example"]);
    const { blobStore } = await import("@/server/platform/storage");
    expect((await blobStore().get(sent!.rawBlobKey!)).toString()).not.toMatch(/^bcc:/im);
    // The app then files its own copy in Sent over IMAP: recognised, not duplicated.
    await withImap("ann@ma.test", PW, async (c) => {
      await c.append("Sent", `From: Ann Lee <ann@ma.test>\r\nTo: ben@ma.test\r\nSubject: From my phone\r\nMessage-ID: <phone-1@ma.test>\r\n\r\nsent from an app\r\n`);
    });
    expect(await getDb().select().from(schema.messages).where(and(eq(schema.messages.mailboxId, annMb), eq(schema.messages.subject, "From my phone")))).toHaveLength(1);
  });

  it("can send from a shared mailbox it may send from, but not as anyone else", async () => {
    await smtp("ann@ma.test", PW).sendMail({ from: "support@ma.test", to: "partner@far.example", subject: "From support", text: "hi" });
    const supportSent = await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "From support") });
    expect(supportSent?.fromAddress).toBe("support@ma.test");
    await expect(smtp("ann@ma.test", PW).sendMail({ from: "ben@ma.test", to: "x@far.example", subject: "Spoof", text: "x" })).rejects.toThrow(/can't send as/);
    await expect(smtp("ann@ma.test", PW).sendMail({ envelope: { from: "ann@ma.test", to: ["x@far.example"] }, from: "ceo@ma.test", to: "x@far.example", subject: "Header spoof", text: "x" })).rejects.toThrow(/From address/);
    await expect(smtp("ann@ma.test", "wrong").sendMail({ from: "ann@ma.test", to: "x@far.example", subject: "x", text: "x" })).rejects.toThrow();
  });
});
