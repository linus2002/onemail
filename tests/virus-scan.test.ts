import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { prepareForwardAsAttachment, prepareReply, sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { getMessage } from "@/server/mail/mailbox-service";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";
import {
  assertDownloadable, clamdScanner, ScannerUnavailableError, scanUpload, setVirusScanner, type VirusScanner,
} from "@/server/security/virus-scan";

// A harmless stand-in for a virus. (A real EICAR string in the repository would trip desktop antivirus.)
const MARKER = "RELAYMAIL-TEST-MALWARE-MARKER";
const SIGNATURE = "Relaymail.Test-Marker";

// ------------------------------------------------------------------ fake clamd (real INSTREAM protocol)
let clamd: net.Server;
let clamdPort: number;
let clamdLimit = 1024; // like clamd's StreamMaxLength
let clamdCommands: string[] = [];

function startFakeClamd(): Promise<void> {
  clamd = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let body = Buffer.alloc(0);
    let commandRead = false;
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (!commandRead) {
        const nul = buf.indexOf(0);
        if (nul < 0) return;
        clamdCommands.push(buf.subarray(0, nul).toString());
        buf = buf.subarray(nul + 1);
        commandRead = true;
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (len === 0) {
          const found = body.toString("latin1").includes(MARKER);
          sock.end(found ? `stream: ${SIGNATURE} FOUND\0` : "stream: OK\0");
          return;
        }
        if (buf.length < 4 + len) return;
        body = Buffer.concat([body, buf.subarray(4, 4 + len)]);
        buf = buf.subarray(4 + len);
        if (body.length > clamdLimit) { sock.end("INSTREAM size limit exceeded. ERROR\0"); return; }
      }
    });
    sock.on("error", () => {});
  });
  return new Promise((resolve) => clamd.listen(0, "127.0.0.1", () => { clamdPort = (clamd.address() as net.AddressInfo).port; resolve(); }));
}

const scannerAt = (port: number, over: Partial<{ timeoutMs: number; maxBytes: number }> = {}) =>
  clamdScanner({ host: "127.0.0.1", port, timeoutMs: 2000, maxBytes: 10 * 1024 * 1024, ...over });

describe("clamd client", () => {
  beforeAll(startFakeClamd);
  afterAll(() => new Promise<void>((r) => clamd.close(() => r())));
  beforeEach(() => { clamdCommands = []; });

  it("streams the file and reads a clean or infected reply", async () => {
    const s = scannerAt(clamdPort);
    expect(await s.scan(Buffer.from("quarterly figures"))).toEqual({ status: "clean" });
    expect(await s.scan(Buffer.from(`xx ${MARKER} xx`))).toEqual({ status: "infected", signature: SIGNATURE });
    expect(clamdCommands).toEqual(["zINSTREAM", "zINSTREAM"]);
  });

  it("sends large files in several chunks", async () => {
    clamdLimit = 1024 * 1024;
    try {
      // The marker sits in the last of four 64 KB chunks, so finding it means every chunk arrived intact.
      const big = Buffer.concat([Buffer.alloc(200 * 1024, 0x61), Buffer.from(MARKER)]);
      expect(await scannerAt(clamdPort).scan(big)).toEqual({ status: "infected", signature: SIGNATURE });
    } finally {
      clamdLimit = 1024;
    }
  });

  it("reports files over the limit as too large instead of failing", async () => {
    expect(await scannerAt(clamdPort).scan(Buffer.alloc(clamdLimit + 10, 0x61))).toEqual({ status: "too_large" }); // clamd's own limit
    expect(await scannerAt(clamdPort, { maxBytes: 5 }).scan(Buffer.from("123456"))).toEqual({ status: "too_large" }); // ours, without a round trip
    expect(clamdCommands).toEqual(["zINSTREAM"]);
  });

  it("fails as unavailable when clamd can't be reached or doesn't answer", async () => {
    const closed = net.createServer();
    const port = await new Promise<number>((r) => closed.listen(0, "127.0.0.1", () => r((closed.address() as net.AddressInfo).port)));
    await new Promise<void>((r) => closed.close(() => r()));
    await expect(scannerAt(port).scan(Buffer.from("x"))).rejects.toBeInstanceOf(ScannerUnavailableError);

    const silent = net.createServer((s) => s.on("error", () => {}));
    const silentPort = await new Promise<number>((r) => silent.listen(0, "127.0.0.1", () => r((silent.address() as net.AddressInfo).port)));
    await expect(scannerAt(silentPort, { timeoutMs: 200 }).scan(Buffer.from("x"))).rejects.toThrow(/no reply within 200 ms/);
    silent.close();
  });
});

// ------------------------------------------------------------------ mail flow with a scanner plugged in
const fakeScanner: VirusScanner = {
  async scan(data) {
    return data.toString("latin1").includes(MARKER) ? { status: "infected", signature: SIGNATURE } : { status: "clean" };
  },
};
const downScanner: VirusScanner = { async scan() { throw new ScannerUnavailableError("Virus scanner: connect ECONNREFUSED"); } };

const PW = "a-very-strong-password";
let alice: MailboxContext;
let aliceUserId: string;
const compose = (over: Partial<ComposeInput>): ComposeInput => ({
  from: alice.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hi</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
const withAttachment = (subject: string, content: string) => Buffer.from([
  "From: Carol <carol@far.example>", "To: alice@acme.test", `Subject: ${subject}`, `Message-ID: <${crypto.randomUUID()}@far.example>`,
  `Date: ${new Date().toUTCString()}`, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b1"', "",
  "--b1", "Content-Type: text/plain", "", "See attached.", "",
  "--b1", "Content-Type: application/octet-stream", 'Content-Disposition: attachment; filename="invoice.exe"', "Content-Transfer-Encoding: base64", "",
  Buffer.from(content).toString("base64"), "--b1--", "",
].join("\r\n"));
const inbound = (subject: string, content: string) =>
  ingestRaw(withAttachment(subject, content), { mailFrom: "carol@far.example", rcptTo: ["alice@acme.test"] }, { authenticator: async () => ({}) });
const stored = (subject: string) => getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, alice.mailboxId), eq(schema.messages.subject, subject)) });

describe("attachment scanning in the mail flow", () => {
  beforeAll(async () => {
    await resetDb();
    setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
    const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
    aliceUserId = a.user.id;
    alice = await requireMailbox(a.user.id, a.mailbox.id, "send");
  });
  beforeEach(() => setVirusScanner(fakeScanner));
  afterAll(() => setVirusScanner(undefined));

  it("refuses infected inbound mail and stores nothing", async () => {
    const [r] = await inbound("Your invoice", `MZ ${MARKER}`);
    expect(r).toMatchObject({ status: "rejected", reason: `550 5.7.1 Message rejected: it contains a virus (${SIGNATURE})` });
    expect(await stored("Your invoice")).toBeUndefined();
    // Logged for the admins (Admin → Security → Virus detections).
    const { getDb: db, schema: sc } = await import("@/server/db");
    const logged = await db().select().from(sc.virusDetections);
    expect(logged.find((d) => d.subject === "Your invoice")).toMatchObject({ source: "inbound", signature: SIGNATURE });
  });

  it("delivers clean mail and records the result", async () => {
    expect((await inbound("Clean invoice", "just a pdf"))[0]!.status).toBe("delivered");
    const msg = await getMessage(alice.mailboxId, (await stored("Clean invoice"))!.id);
    expect(msg.attachments.map((a) => a.scanStatus)).toEqual(["clean"]);
  });

  it("fails temporarily while the scanner is down, so the sender retries", async () => {
    setVirusScanner(downScanner);
    await expect(inbound("While down", "anything")).rejects.toBeInstanceOf(ScannerUnavailableError);
    expect(await stored("While down")).toBeUndefined();
    // Mail without attachments doesn't need the scanner.
    const plain = Buffer.from(`From: c@far.example\r\nTo: alice@acme.test\r\nSubject: No files\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nhello\r\n`);
    expect((await ingestRaw(plain, { mailFrom: "c@far.example", rcptTo: ["alice@acme.test"] }, { authenticator: async () => ({}) }))[0]!.status).toBe("delivered");
  });

  it("leaves attachments unscanned when scanning is off", async () => {
    setVirusScanner(null);
    expect((await inbound("Unscanned", `MZ ${MARKER}`))[0]!.status).toBe("delivered");
    expect((await getMessage(alice.mailboxId, (await stored("Unscanned"))!.id)).attachments[0]!.scanStatus).toBe("unscanned");
  });

  it("keeps imported mail but blocks the infected file everywhere", async () => {
    const inbox = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, alice.mailboxId), eq(schema.folders.kind, "inbox")) });
    const [r] = await ingestRaw(withAttachment("Imported old mail", `MZ ${MARKER}`), { mailFrom: "", rcptTo: [] }, { importToFolderId: inbox!.id, importMailboxId: alice.mailboxId });
    expect(r!.status).toBe("delivered");
    const msg = await getMessage(alice.mailboxId, r!.messageId!);
    const att = msg.attachments[0]!;
    expect(att.scanStatus).toBe("infected");
    expect(() => assertDownloadable(att)).toThrow(/contains a virus and can't be opened or downloaded/);

    // Forwarding leaves it behind; forwarding the whole message, or sending the attachment, is refused.
    const fwd = await prepareReply(alice, msg.id, "forward", aliceUserId);
    expect(fwd.forwardAttachments).toEqual([]);
    await expect(prepareForwardAsAttachment(alice, [msg.id])).rejects.toThrow(/contains a virus/);
    await expect(sendMessage(alice, compose({ to: "x@far.example", subject: "Fwd", attachmentIds: [att.id] }), { undoSeconds: 0 })).rejects.toThrow(/contains a virus/);
  });

  it("checks uploads before they are stored", async () => {
    expect(await scanUpload(Buffer.from("fine"), "notes.txt")).toBe("clean");
    await expect(scanUpload(Buffer.from(MARKER), "setup.exe")).rejects.toMatchObject({ code: "invalid_input", message: `"setup.exe" contains a virus (${SIGNATURE}) and can't be attached` });
    setVirusScanner(downScanner);
    await expect(scanUpload(Buffer.from("fine"), "notes.txt")).rejects.toMatchObject({ code: "unavailable" });
    setVirusScanner(null);
    expect(await scanUpload(Buffer.from(MARKER), "setup.exe")).toBe("unscanned");
  });

  it("logs blocked uploads when told where they came from", async () => {
    const { getDb: db, schema: sc } = await import("@/server/db");
    const org = (await db().select().from(sc.organizations))[0]!;
    const mb = (await db().select().from(sc.mailboxes))[0]!;
    await expect(scanUpload(Buffer.from(MARKER), "setup.exe", { orgId: org.id, mailboxId: mb.id, source: "upload" })).rejects.toThrow(/contains a virus/);
    const logged = await db().select().from(sc.virusDetections);
    expect(logged.find((d) => d.source === "upload")).toMatchObject({ filename: "setup.exe", mailboxId: mb.id });
  });
});
