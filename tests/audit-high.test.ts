/** Regression tests for the security audit's high-severity findings (S/MIME has its own in smime.test.ts). */
import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { deflateRawSync } from "node:zlib";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { beginTotpSetup, completeMfa, confirmTotpSetup, login, register } from "@/server/auth/service";
import { MAX_MFA_FAILURES_PER_USER } from "@/server/auth/mfa";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { saveDraft, type ComposeInput } from "@/server/mail/compose-service";
import { createPop3Server } from "@/server/access/pop3";
import { createManageSieveServer } from "@/server/access/managesieve";
import { createImapServer } from "@/server/access/imap";
import { limitConnections } from "@/server/access/limits";
import { unzip } from "@/server/admin/mail-reports";
import { totp } from "@/server/security/crypto";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password-1!";
const client = { ip: "203.0.113.9", userAgent: "vitest" };
let userId: string, mb: MailboxContext;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Audit", domain: "audit.test", localPart: "ann", displayName: "Ann", password: PW }, client);
  userId = r.user.id;
  mb = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "send");
});

describe("two-factor codes", () => {
  it("each code works once, and wrong codes are limited per person, not per sign-in", async () => {
    const { secret } = await beginTotpSetup(userId);
    await confirmTotpSetup(userId, totp(secret));
    const first = await login("ann@audit.test", PW, client);
    if (first.status !== "mfa_required") throw new Error("expected two-factor");
    const code = totp(secret);
    await completeMfa(first.token, code);
    // The same code again, on a new sign-in within its 30 seconds: refused.
    const again = await login("ann@audit.test", PW, client);
    if (again.status !== "mfa_required") throw new Error("expected two-factor");
    await expect(completeMfa(again.token, code)).rejects.toThrow(/already used/);

    // Signing in again with the password no longer buys fresh guesses past the per-person limit.
    let wrong = 1; // the reused code counted
    while (wrong < MAX_MFA_FAILURES_PER_USER) {
      const p = await login("ann@audit.test", PW, client);
      if (p.status !== "mfa_required") throw new Error("expected two-factor");
      for (let i = 0; i < 4 && wrong < MAX_MFA_FAILURES_PER_USER; i++, wrong++) await expect(completeMfa(p.token, "000000")).rejects.toThrow();
    }
    const last = await login("ann@audit.test", PW, client);
    if (last.status !== "mfa_required") throw new Error("expected two-factor");
    await expect(completeMfa(last.token, totp(secret, Date.now() + 30_000))).rejects.toThrow(/Wait 15 minutes/);
    await getDb().update(schema.users).set({ totpEnabledAt: null, totpSecretEnc: null }).where(eq(schema.users.id, userId));
  });
});

describe("drafts", () => {
  it("an attachment removed in the editor is no longer part of the message", async () => {
    const [a, b] = await getDb().insert(schema.attachments).values([
      { mailboxId: mb.mailboxId, filename: "keep.pdf", contentType: "application/pdf", sizeBytes: 3, blobKey: "k-keep" },
      { mailboxId: mb.mailboxId, filename: "wrong-file.xlsx", contentType: "application/octet-stream", sizeBytes: 3, blobKey: "k-wrong" },
    ]).returning();
    const input = (attachmentIds: string[], draftId?: string): ComposeInput => ({ from: "ann@audit.test", to: "bob@far.example", cc: "", bcc: "", subject: "Figures", html: "<p>x</p>",
      plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds, saveAsTemplate: false, ...(draftId ? { draftId } : {}) } as ComposeInput);
    const { id } = await saveDraft(mb, input([a!.id, b!.id]));
    await saveDraft(mb, input([a!.id], id));
    const linked = await getDb().select().from(schema.attachments).where(eq(schema.attachments.messageId, id));
    expect(linked.map((x) => x.filename)).toEqual(["keep.pdf"]);
    expect((await getDb().query.messages.findFirst({ where: and(eq(schema.messages.id, id)) }))!.hasAttachments).toBe(true);
    await saveDraft(mb, input([], id));
    expect(await getDb().select().from(schema.attachments).where(eq(schema.attachments.messageId, id))).toHaveLength(0);
  });
});

/** Connects, sends `payload` without ever ending the line, and resolves when the server hangs up. */
async function closesOnEndlessLine(server: net.Server, payload: Buffer): Promise<boolean> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<boolean>((resolve) => {
      const s = net.connect(port, "127.0.0.1");
      const timer = setTimeout(() => { s.destroy(); resolve(false); }, 5000);
      s.on("error", () => undefined);
      s.on("close", () => { clearTimeout(timer); resolve(true); });
      s.once("data", () => { s.write(payload); s.write(Buffer.alloc(200 * 1024, 0x61)); });
    });
  } finally { await new Promise<void>((r) => server.close(() => r())); }
}

describe("mail-app servers don't buffer endless input", () => {
  it("POP3 closes a line that never ends", async () => {
    expect(await closesOnEndlessLine(createPop3Server({ allowPlaintext: true, hostname: "t" } as never), Buffer.from("USER "))).toBe(true);
  });
  it("ManageSieve closes a command that never ends, and refuses big literals before sign-in", async () => {
    expect(await closesOnEndlessLine(createManageSieveServer({ allowPlaintext: true }), Buffer.from('AUTHENTICATE "PLAIN" "'))).toBe(true);
    expect(await closesOnEndlessLine(createManageSieveServer({ allowPlaintext: true }), Buffer.from("PUTSCRIPT \"x\" {500000+}\r\n"))).toBe(true);
  });
  it("IMAP closes an endless AUTHENTICATE response", async () => {
    expect(await closesOnEndlessLine(createImapServer({ allowPlaintext: true, hostname: "t" } as never), Buffer.from("a AUTHENTICATE PLAIN\r\n"))).toBe(true);
  });
});

describe("connection limits", () => {
  let server: net.Server;
  beforeAll(async () => {
    server = limitConnections(net.createServer((s) => s.write("hi\r\n")), { perIp: 2, max: 100 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  it("closes connections over the per-address limit", async () => {
    const { port } = server.address() as AddressInfo;
    const open = () => new Promise<{ s: net.Socket; greeted: boolean }>((resolve) => {
      const s = net.connect(port, "127.0.0.1");
      s.on("error", () => undefined);
      s.once("data", () => resolve({ s, greeted: true }));
      s.once("close", () => resolve({ s, greeted: false }));
    });
    const a = await open(), b = await open(), c = await open();
    expect([a.greeted, b.greeted, c.greeted]).toEqual([true, true, false]);
    [a, b, c].forEach((x) => x.s.destroy());
  });
});

describe("report archives", () => {
  it("counts what actually comes out of a zip, not what its directory claims", () => {
    const big = deflateRawSync(Buffer.alloc(3 * 1024 * 1024, 0x20));
    // A zip with two entries whose directory claims 10 bytes each.
    const entry = (name: string, data: Buffer, offset: number) => {
      const n = Buffer.from(name);
      const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(10, 22); local.writeUInt16LE(n.length, 26);
      const dir = Buffer.alloc(46); dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(8, 10); dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(10, 24); dir.writeUInt16LE(n.length, 28); dir.writeUInt32LE(offset, 42);
      return { local: Buffer.concat([local, n, data]), dir: Buffer.concat([dir, n]) };
    };
    const e1 = entry("a.xml", big, 0);
    const e2 = entry("b.xml", big, e1.local.length);
    const dirs = Buffer.concat([e1.dir, e2.dir]);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(2, 8); end.writeUInt16LE(2, 10); end.writeUInt32LE(dirs.length, 12); end.writeUInt32LE(e1.local.length + e2.local.length, 16);
    const zip = Buffer.concat([e1.local, e2.local, dirs, end]);
    expect(() => unzip(zip, 4 * 1024 * 1024)).toThrow(/too large|buffer|Cannot create/i);
    expect(unzip(zip, 8 * 1024 * 1024).map((f) => f.data.length)).toEqual([3 * 1024 * 1024, 3 * 1024 * 1024]);
  });
});
