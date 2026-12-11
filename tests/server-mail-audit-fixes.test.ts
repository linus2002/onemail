import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withoutSendInserts } from "@/server/mail/compose-service";
import { isTransientIngestError } from "@/server/mail/ingest";
import { Pop3Client, Pop3TooLargeError } from "@/server/mail/pop3-client";
import { ScannerUnavailableError } from "@/server/security/virus-scan";
import { htmlToText } from "@/server/mail/sanitize";

describe("undo send keeps no send-time additions", () => {
  it("strips everything from the first insert marker, text included", () => {
    const own = "<p>Hello</p>";
    const inserted = `<div data-filter-insert="1"><div data-org-signature="1"><br>-- <br><p>Ann</p></div></div><div data-filter-insert="1"><div>Disclaimer</div></div>`;
    const text = `Hello\n\n${htmlToText(inserted)}`;
    expect(withoutSendInserts(own + inserted, `Hello\n\n${htmlToText(inserted)}`)).toEqual({ htmlBody: own, textBody: "Hello", sendAppendedText: null });
    expect(withoutSendInserts(own + inserted, text.toUpperCase())?.textBody).toBe(htmlToText(own));
    expect(withoutSendInserts(own, "Hello")).toBeNull();
    expect(withoutSendInserts(null, "Hello")).toBeNull();
  });
  it("takes off exactly what was appended to a plain-text message, even after the text was edited", () => {
    const tail = "\n\n-- \nAnn Lee\nAcme Corp\n\nThis message is confidential.";
    expect(withoutSendInserts(null, `Hi Bob,\nsee you at 3.${tail}`, tail)).toEqual({ textBody: "Hi Bob,\nsee you at 3.", sendAppendedText: null });
    // Nothing recorded, or the text no longer ends with it: left alone.
    expect(withoutSendInserts(null, `Hi Bob${tail}`, null)).toBeNull();
    expect(withoutSendInserts(null, "Hi Bob, changed", tail)).toBeNull();
  });
});

describe("importers retry our own failures", () => {
  it("tells transient failures from bad messages", () => {
    expect(isTransientIngestError(new ScannerUnavailableError("down"))).toBe(true);
    // A statement timeout is about one (huge) message, not the connection: not retried forever.
    expect(isTransientIngestError(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }))).toBe(false);
    expect(isTransientIngestError(Object.assign(new Error("deadlock"), { code: "40P01" }))).toBe(true);
    expect(isTransientIngestError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    expect(isTransientIngestError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isTransientIngestError(Object.assign(new Error("invalid byte sequence"), { code: "22021" }))).toBe(false);
    expect(isTransientIngestError(new Error("Unexpected end of MIME"))).toBe(false);
  });
});

describe("POP3 client replies", () => {
  let port = 0;
  let body = Buffer.alloc(0);
  const server = net.createServer((sock) => {
    sock.write("+OK hi\r\n");
    let buf = "";
    sock.on("data", async (d) => {
      buf += d.toString("latin1");
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const cmd = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^(USER|PASS)/.test(cmd)) sock.write("+OK\r\n");
        else if (cmd === "QUIT") sock.end("+OK bye\r\n");
        else if (/^RETR/.test(cmd)) {
          // Sent in small pieces, the terminator split across two of them.
          const all = Buffer.concat([Buffer.from("+OK\r\n"), body, Buffer.from(".\r\n")]);
          for (let o = 0; o < all.length && !sock.destroyed; o += 7) {
            sock.write(all.subarray(o, o + 7));
            if (o % 7000 === 0) await new Promise((r) => setImmediate(r));
          }
        } else sock.write("-ERR\r\n"); // CAPA and anything else
      }
    });
    sock.on("error", () => undefined);
  });
  beforeAll(async () => {
    process.env.MIGRATION_ALLOW_PRIVATE_HOSTS = "true";
    port = await new Promise<number>((res) => server.listen(0, "127.0.0.1", () => res((server.address() as net.AddressInfo).port)));
  });
  afterAll(async () => {
    delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS;
    await new Promise<void>((r) => server.close(() => r()));
  });
  const connect = () => Pop3Client.connect({ host: "127.0.0.1", port, secure: false, username: "u", password: "p" }, { allowPlaintext: true });

  it("reassembles a reply that arrives in small pieces and undoes dot-stuffing", async () => {
    body = Buffer.from("Subject: x\r\n\r\n..dotted\r\nline two\r\n");
    const c = await connect();
    try {
      expect((await c.retrieve(1)).toString("latin1")).toBe("Subject: x\r\n\r\n.dotted\r\nline two\r\n");
    } finally { await c.quit(); }
  });

  it("refuses a message bigger than the limit", async () => {
    body = Buffer.from(`Subject: big\r\n\r\n${"x".repeat(70)}\r\n`.repeat(2000));
    const c = await connect();
    try {
      await expect(c.retrieve(1, 50_000)).rejects.toBeInstanceOf(Pop3TooLargeError);
    } finally { await c.quit(); }
  });
});
