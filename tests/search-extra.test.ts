import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
import { sendMessage } from "@/server/mail/compose-service";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { attachmentText } from "@/server/mail/attachment-text";

let ctx: MailboxContext;
const search = async (q: string) => (await listMessages(ctx.mailboxId, listQuerySchema.parse({ view: "all", q, conversation: false }))).items.map((i) => i.subject).sort();
const withAttachment = (subject: string, filename: string, type: string, body: Buffer) => Buffer.from([
  "From: x@far.example", "To: ann@srch.test", `Subject: ${subject}`, `Message-ID: <${crypto.randomUUID()}@x>`, "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b"', "", "--b", "Content-Type: text/plain", "", "see attached", "--b",
  `Content-Type: ${type}`, `Content-Disposition: attachment; filename="${filename}"`, "Content-Transfer-Encoding: base64", "", body.toString("base64"), "--b--", "",
].join("\r\n"));

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Srch", domain: "srch.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
  const deliver = (raw: Buffer) => ingestRaw(raw, { mailFrom: "x@far.example", rcptTo: ["ann@srch.test"] }, { authenticator: async () => ({}) });
  await deliver(withAttachment("Quarterly numbers", "q3.csv", "text/csv", Buffer.from("region,revenue\nNorth,4200\nSouth,3900 Zanzibar\n")));
  await deliver(withAttachment("Invite", "page.html", "text/html", Buffer.from("<html><body><p>Agenda: <b>roadmap</b> review</p></body></html>")));
  await deliver(withAttachment("Binary", "blob.bin", "application/octet-stream", Buffer.from([0, 1, 2, 3, 0, 0, 7, 8, 9, 0, 0, 0])));
  await deliver(withAttachment("Percent", "notes.txt", "text/plain", Buffer.from("discount 50% off_now")));
  await sendMessage(ctx, { from: ctx.address, to: "boss@far.example", cc: "", bcc: "auditor@far.example", subject: "Report with Bcc", html: "<p>x</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false }, { undoSeconds: 0 });
  await drainJobs();
});

describe("search", () => {
  it("finds words inside text attachments, including HTML ones, and never in binary files", async () => {
    expect(await search("attachment:zanzibar")).toEqual(["Quarterly numbers"]);
    expect(await search("attachment:roadmap")).toEqual(["Invite"]);
    expect(await search("attachment:Agenda -attachment:zanzibar")).toEqual(["Invite"]);
    expect(await search("attachment:see")).toEqual([]); // body text isn't attachment text
  });

  it("treats % and _ literally", async () => {
    expect(await search(`attachment:"50%"`)).toEqual(["Percent"]);
    expect(await search("attachment:off_now")).toEqual(["Percent"]);
    expect(await search("attachment:offxnow")).toEqual([]);
  });

  it("finds sent mail by Bcc", async () => {
    expect(await search("bcc:auditor")).toEqual(["Report with Bcc"]);
    expect(await search("bcc:boss")).toEqual([]);
  });

  it("only extracts text from text-like files", async () => {
    expect(await attachmentText(Buffer.from("hello"), "application/pdf", "a.pdf")).toBeNull();
    expect(await attachmentText(Buffer.from([0, 0, 0, 1, 2]), "text/plain", "a.txt")).toBeNull();
    expect(await attachmentText(Buffer.from("caf\xe9", "latin1"), "text/plain", "a.txt")).toBe("café");
    expect(await attachmentText(Buffer.from("a\0b"), "text/plain", "x.txt")).toBeNull(); // NUL-heavy: not text
  });
});
