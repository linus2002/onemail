import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { printableHtml } from "@/server/mail/print";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

let mailboxId: string, userId: string;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const idOf = async (subject: string) => (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) }))!.id;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Print", domain: "print.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  const first = [
    "From: Bob <bob@far.example>", "To: ann@print.test", "Subject: Plans <script>x</script>", "Message-ID: <p1@far>", "MIME-Version: 1.0",
    'Content-Type: multipart/related; boundary="b"', "", "--b", "Content-Type: text/html; charset=utf-8", "",
    '<p>Hello <img src="cid:logo@x"> <img src="https://tracker.example/p.gif"></p><script>alert(1)</script>', "--b",
    "Content-Type: image/png", "Content-ID: <logo@x>", "Content-Disposition: inline", "Content-Transfer-Encoding: base64", "", PNG.toString("base64"), "--b--", "",
  ].join("\r\n");
  const reply = "From: ann@print.test\r\nTo: bob@far.example\r\nSubject: Re: Plans\r\nMessage-ID: <p2@print.test>\r\nIn-Reply-To: <p1@far>\r\nReferences: <p1@far>\r\n\r\nSounds good.\r\n";
  for (const raw of [first, reply]) await ingestRaw(Buffer.from(raw), { mailFrom: "bob@far.example", rcptTo: ["ann@print.test"] }, { authenticator: async () => ({}) });
});

describe("printable HTML", () => {
  it("escapes headers, keeps scripts and remote images out, and embeds inline images", async () => {
    const { html, filename } = await printableHtml(mailboxId, userId, await idOf("Plans <script>x</script>"), { conversation: false });
    expect(html).toContain("Plans &lt;script&gt;x&lt;/script&gt;");
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/\ssrc="https:\/\/tracker/); // kept only as data-remote-src, never loaded
    expect(html).toMatch(/<img[^>]+src="data:image\/png;base64,/);
    expect(html).not.toContain("Sounds good");
    expect(filename).toMatch(/\.html$/);
    expect(filename).not.toMatch(/[<>]/);
  });

  it("prints the whole conversation in order", async () => {
    const { html } = await printableHtml(mailboxId, userId, await idOf("Re: Plans"), { conversation: true });
    expect(html.indexOf("Hello")).toBeGreaterThan(-1);
    expect(html.indexOf("Hello")).toBeLessThan(html.indexOf("Sounds good"));
  });

  it("only reads the person's own mailbox", async () => {
    const other = await register({ orgName: "O", domain: "o-print.test", localPart: "zed", displayName: "Zed", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    const otherBox = (await listAccessibleMailboxes(other.user.id))[0]!.id;
    await expect(printableHtml(otherBox, other.user.id, await idOf("Re: Plans"), { conversation: true })).rejects.toThrow(/not found/i);
  });
});
