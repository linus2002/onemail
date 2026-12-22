import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
import { backfillCategories, classifyMessage, isNoReplyAddress } from "@/server/mail/smart-views";
import { dispatch } from "@/server/api/router";
import { folderByKind } from "@/server/org/provisioning";
import { getDb, getPool, schema } from "@/server/db";
import { fileKind } from "@/lib/file-kinds";
import { preferencesSchema } from "@/server/settings/preferences";

/** Headers as stored with a message: [name, whole line]. */
const H = (...lines: string[]): [string, string][] => lines.map((l) => [l.slice(0, l.indexOf(":")), l]);

describe("smart view classifier", () => {
  it("sorts a marketing newsletter (List-Unsubscribe, List-Id, Precedence: bulk)", () => {
    expect(classifyMessage(H(
      "From: Acme News <news@mail.acme.example>", "Subject: Our December picks", "Precedence: bulk",
      "List-Unsubscribe: <https://acme.example/u/abc>, <mailto:unsub@acme.example>", "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
      "List-Id: Acme Weekly <weekly.acme.example>", "Feedback-ID: 123:campaign-42:mailchimp", "X-Mailer: MailChimp Mailer",
    ), "news@mail.acme.example")).toBe("newsletter");
    // Precedence alone, or List-Id alone (a folded line), is enough.
    expect(classifyMessage(H("Precedence: list"), "digest@club.example")).toBe("newsletter");
    expect(classifyMessage([["List-Id", "List-Id: Weekly\r\n <weekly.example.com>"]], "editor@paper.example")).toBe("newsletter");
  });

  it("sorts automated mail as notifications", () => {
    // A code host: a no-reply-style sender wins over list headers, even in a thread.
    expect(classifyMessage(H("From: GitHub <notifications@github.example>", "In-Reply-To: <repo/pull/1@github.example>", "References: <repo/pull/1@github.example>",
      "List-Id: org/repo <repo.org.github.example>", "List-Unsubscribe: <mailto:unsub@github.example>", "X-GitHub-Reason: review_requested"), "notifications@github.example")).toBe("notification");
    expect(classifyMessage(H("From: Accounts <no-reply@accounts.example>", "Subject: Reset your password"), "no-reply@accounts.example")).toBe("notification");
    expect(classifyMessage(H("From: Calendar <calendar@corp.example>", "Auto-Submitted: auto-generated"), "calendar@corp.example")).toBe("notification");
    expect(classifyMessage(H("Auto-Submitted: auto-notified; owner-email=\"x@y\""), "robot@corp.example")).toBe("notification");
    expect(classifyMessage(H("From: Mail Delivery System <MAILER-DAEMON@mx.example>", "Content-Type: multipart/report; report-type=delivery-status; boundary=x"), "MAILER-DAEMON@mx.example")).toBe("notification");
    expect(classifyMessage(H("Content-Type: multipart/report; report-type=disposition-notification"), "pat@corp.example")).toBe("notification");
    // Two weaker signals together: no auto-replies wanted, and a transactional feedback stream.
    expect(classifyMessage(H("From: Shop <orders@shop.example>", "X-Auto-Response-Suppress: All", "Feedback-ID: 77:order-receipt:shop"), "orders@shop.example")).toBe("notification");
  });

  it("leaves personal mail alone (false-positive guards)", () => {
    // Someone answering on a mailing list: list headers, but a reply in a conversation.
    expect(classifyMessage(H("From: Alice <alice@uni.example>", "To: dev@lists.example", "Cc: me@corp.example", "Subject: Re: build is broken",
      "In-Reply-To: <abc@uni.example>", "References: <xyz@lists.example> <abc@uni.example>", "List-Id: Developers <dev.lists.example>",
      "List-Unsubscribe: <mailto:dev-leave@lists.example>", "Precedence: list"), "alice@uni.example")).toBeNull();
    // An out-of-office answer is a person's reply.
    expect(classifyMessage(H("From: Bob <bob@corp.example>", "Auto-Submitted: auto-replied", "Subject: Out of office"), "bob@corp.example")).toBeNull();
    expect(classifyMessage(H("Auto-Submitted: no", "From: Carol <carol@corp.example>"), "carol@corp.example")).toBeNull();
    // One weak signal is not enough (Outlook sets X-Auto-Response-Suppress on ordinary mail too).
    expect(classifyMessage(H("From: Dan <dan@corp.example>", "X-Auto-Response-Suppress: All"), "dan@corp.example")).toBeNull();
    // A weak notification signal on a reply doesn't count.
    expect(classifyMessage(H("In-Reply-To: <a@b>", "X-Auto-Response-Suppress: All", "Feedback-ID: 1:security-alert:x"), "eve@corp.example")).toBeNull();
    expect(classifyMessage(H("From: Frank <frank@corp.example>", "Subject: Lunch?"), "frank@corp.example")).toBeNull();
    expect(classifyMessage([], null)).toBeNull();
  });

  it("recognizes no-reply senders without catching look-alike names", () => {
    for (const a of ["noreply@x.example", "no-reply@x.example", "do_not_reply@x.example", "DoNotReply@x.example", "notification@x.example", "alerts+team@x.example", "postmaster@x.example", "mailer-daemon@x.example"]) expect(isNoReplyAddress(a), a).toBe(true);
    for (const a of ["noreplyguy@x.example", "notifyme.bob@x.example", "alerton@x.example", "info@x.example", "jane@x.example", "", null]) expect(isNoReplyAddress(a), String(a)).toBe(false);
  });

  it("knows kinds of files by extension, then by type", () => {
    expect(fileKind("report.PDF", "application/octet-stream")).toBe("pdf");
    expect(fileKind("photo", "image/jpeg")).toBe("image");
    expect(fileKind("budget.xlsx", "application/octet-stream")).toBe("spreadsheet");
    expect(fileKind("deck.pptx", "application/zip")).toBe("presentation");
    expect(fileKind("notes.docx", "")).toBe("document");
    expect(fileKind("backup.7z", "")).toBe("archive");
    expect(fileKind("data.bin", "application/octet-stream")).toBe("other");
  });

  it("shows both views unless turned off", () => {
    expect(preferencesSchema.parse({}).views).toEqual({ newsletters: true, notifications: true });
    expect(preferencesSchema.parse({ views: { notifications: false } }).views).toEqual({ newsletters: true, notifications: false });
  });
});

// ---------------------------------------------------------------- with the database
const PW = "a-very-strong-password";
let mailboxId = "", otherMailboxId = "";
const tokens: Record<string, string> = {};
const pass = async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" });

type Part = { filename: string; type: string; body: string; inline?: boolean };
function mime(from: string, subject: string, headers: string[] = [], parts: Part[] = []): Buffer {
  const head = [`From: ${from}`, "To: sam@sv.test", `Subject: ${subject}`, `Message-ID: <${crypto.randomUUID()}@x>`, ...headers];
  if (!parts.length) return Buffer.from(`${head.join("\r\n")}\r\n\r\nHello\r\n`);
  const body = parts.map((p) => `--b\r\nContent-Type: ${p.type}; name="${p.filename}"\r\nContent-Disposition: ${p.inline ? "inline" : "attachment"}; filename="${p.filename}"\r\n${p.inline ? `Content-ID: <${p.filename}>\r\n` : ""}Content-Transfer-Encoding: base64\r\n\r\n${Buffer.from(p.body).toString("base64")}\r\n`).join("");
  return Buffer.from(`${head.join("\r\n")}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nSee attached\r\n${body}--b--\r\n`);
}
const deliver = async (raw: Buffer, mailFrom: string) => (await ingestRaw(raw, { mailFrom, rcptTo: ["sam@sv.test"] }, { authenticator: pass }))[0]!;
const list = (view: string, extra: Record<string, string> = {}) => listMessages(mailboxId, listQuerySchema.parse({ view, conversation: "false", ...extra }));

async function call(who: string, method: string, url: string, body?: unknown) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, {
    method, headers: { cookie: `rm_session=${tokens[who]}`, origin: "http://localhost:3000", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(req, url.split("?")[0]!.split("/"));
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Sv", domain: "sv.test", localPart: "sam", displayName: "Sam", password: PW }, { ip: null, userAgent: null });
  mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  const o = await register({ orgName: "Other", domain: "other.test", localPart: "oz", displayName: "Oz", password: PW }, { ip: null, userAgent: null });
  otherMailboxId = (await listAccessibleMailboxes(o.user.id))[0]!.id;
  tokens.sam = (await createSession(r.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
  tokens.oz = (await createSession(o.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
});

describe("smart views in the mailbox", () => {
  it("categorizes mail as it arrives and lists it in the Newsletters and Notifications views", async () => {
    await deliver(mime("Acme <news@acme.example>", "Weekly picks", ["List-Unsubscribe: <mailto:u@acme.example>", "Precedence: bulk"]), "bounce@acme.example");
    await deliver(mime("Acme <news@acme.example>", "More picks", ["List-Id: <weekly.acme.example>"]), "bounce@acme.example");
    await deliver(mime("Bank <no-reply@bank.example>", "Your statement is ready"), "no-reply@bank.example");
    await deliver(mime("Alice <alice@uni.example>", "Re: build", ["In-Reply-To: <a@uni.example>", "List-Id: <dev.lists.example>"]), "alice@uni.example");
    await deliver(mime("Frank <frank@far.example>", "Lunch?"), "frank@far.example");
    expect((await list("newsletters")).items.map((i) => i.subject).sort()).toEqual(["More picks", "Weekly picks"]);
    expect((await list("notifications")).items.map((i) => i.subject)).toEqual(["Your statement is ready"]);
    // Still in the Inbox: the views only gather mail.
    const inbox = await folderByKind(getDb(), mailboxId, "inbox");
    expect((await list("folder", { folderId: inbox.id })).items).toHaveLength(5);
    // Over the API, as the client asks for it.
    const r = await call("sam", "GET", `mailboxes/${mailboxId}/messages?view=newsletters&conversation=false`);
    expect(r.status).toBe(200);
    expect(r.json.items).toHaveLength(2);
  });

  it("leaves Spam and Trash out of the views, like the other views", async () => {
    const spam = await folderByKind(getDb(), mailboxId, "spam");
    await getDb().update(schema.messages).set({ folderId: spam.id }).where(eq(schema.messages.subject, "More picks"));
    expect((await list("newsletters")).items.map((i) => i.subject)).toEqual(["Weekly picks"]);
    const inbox = await folderByKind(getDb(), mailboxId, "inbox");
    await getDb().update(schema.messages).set({ folderId: inbox.id }).where(eq(schema.messages.subject, "More picks"));
  });

  it("“Not a newsletter” clears the sender's mail and keeps their later mail out", async () => {
    const msg = (await list("newsletters")).items.find((i) => i.subject === "Weekly picks")!;
    expect((await call("oz", "POST", `mailboxes/${mailboxId}/messages/${msg.id}/not-category`)).status).toBe(404); // not their mailbox
    const r = await call("sam", "POST", `mailboxes/${mailboxId}/messages/${msg.id}/not-category`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ cleared: 2, address: "news@acme.example" });
    expect((await list("newsletters")).items).toEqual([]);
    const detail = await call("sam", "GET", `mailboxes/${mailboxId}/messages/${msg.id}`);
    expect(detail.json.category).toBeNull();
    // Later mail from them stays ordinary (the address is matched whatever its case).
    await deliver(mime("Acme <News@Acme.example>", "Even more picks", ["List-Unsubscribe: <mailto:u@acme.example>"]), "bounce@acme.example");
    expect((await list("newsletters")).items).toEqual([]);
    // Others' newsletters still are.
    await deliver(mime("Club <digest@club.example>", "Club digest", ["Precedence: list"]), "digest@club.example");
    expect((await list("newsletters")).items.map((i) => i.subject)).toEqual(["Club digest"]);
    // Listed in settings, and can be forgotten: then their next mail is a newsletter again.
    const senders = await call("sam", "GET", `mailboxes/${mailboxId}/smart-view-senders`);
    expect(senders.json).toEqual([expect.objectContaining({ address: "news@acme.example", category: "newsletter" })]);
    expect((await call("oz", "GET", `mailboxes/${mailboxId}/smart-view-senders`)).status).toBe(404);
    expect((await call("sam", "DELETE", `mailboxes/${mailboxId}/smart-view-senders?address=NEWS%40acme.example`)).status).toBe(200);
    expect((await call("sam", "GET", `mailboxes/${mailboxId}/smart-view-senders`)).json).toEqual([]);
    await deliver(mime("Acme <news@acme.example>", "Back again", ["List-Unsubscribe: <mailto:u@acme.example>"]), "bounce@acme.example");
    expect((await list("newsletters")).items.map((i) => i.subject).sort()).toEqual(["Back again", "Club digest"]);
  });

  it("backfills older mail from its stored headers, skipping excluded senders", async () => {
    await getPool().query(`update messages set category = null where mailbox_id = $1`, [mailboxId]);
    await getPool().query(`insert into smart_view_senders (mailbox_id, address, category) values ($1, 'digest@club.example', 'newsletter')`, [mailboxId]);
    const r = await backfillCategories({ batch: 2 });
    expect(r.scanned).toBeGreaterThanOrEqual(8);
    expect((await list("newsletters")).items.map((i) => i.subject).sort()).toEqual(["Back again", "Even more picks", "More picks", "Weekly picks"]);
    expect((await list("notifications")).items.map((i) => i.subject)).toEqual(["Your statement is ready"]);
    // Running it again changes nothing.
    expect((await backfillCategories()).categorized).toBe(0);
  });
});

describe("attachments browser API", () => {
  type Row = { id: string; filename: string; kind: string; sizeBytes: number; scanStatus: string; subject: string; fromAddress: string; messageId: string };
  const files = async (qs = "", who = "sam", mb = mailboxId) => call(who, "GET", `mailboxes/${mb}/attachment-files${qs ? `?${qs}` : ""}`);

  beforeAll(async () => {
    await deliver(mime("Pat <pat@far.example>", "Quarterly report", [], [
      { filename: "report.pdf", type: "application/pdf", body: "%PDF-1.4 tiny" },
      { filename: "budget.xlsx", type: "application/octet-stream", body: "x".repeat(500) },
      { filename: "logo.png", type: "image/png", body: "png", inline: true },
    ]), "pat@far.example");
    await deliver(mime("Quinn <quinn@near.example>", "Holiday photos", [], [
      { filename: "beach.jpg", type: "image/jpeg", body: "j".repeat(2000) },
      { filename: "archive.zip", type: "application/zip", body: "z".repeat(50) },
    ]), "quinn@near.example");
    await deliver(mime("Rae <rae@far.example>", "Old deck", [], [{ filename: "deck.pptx", type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", body: "p" }]), "rae@far.example");
    // The deck goes to Trash; the zip is infected.
    const trash = await folderByKind(getDb(), mailboxId, "trash");
    await getDb().update(schema.messages).set({ folderId: trash.id }).where(eq(schema.messages.subject, "Old deck"));
    await getPool().query(`update attachments set scan_status = 'infected' where filename = 'archive.zip'`);
  });

  it("lists every file (not inline pictures) with its message, newest first", async () => {
    const r = await files();
    expect(r.status).toBe(200);
    const names = (r.json.items as Row[]).map((i) => i.filename);
    expect(names.sort()).toEqual(["archive.zip", "beach.jpg", "budget.xlsx", "report.pdf"]);
    const pdf = (r.json.items as Row[]).find((i) => i.filename === "report.pdf")!;
    expect(pdf).toMatchObject({ kind: "pdf", subject: "Quarterly report", fromAddress: "pat@far.example" });
    expect((r.json.items as Row[]).find((i) => i.filename === "archive.zip")).toMatchObject({ kind: "archive", scanStatus: "infected" });
    expect((r.json.items as Row[]).find((i) => i.filename === "budget.xlsx")!.kind).toBe("spreadsheet");
  });

  it("checks access to the mailbox", async () => {
    expect((await files("", "oz")).status).toBe(404);
    expect((await files("", "oz", otherMailboxId)).json.items).toEqual([]);
  });

  it("filters by type, searches names and senders, and includes Trash on request", async () => {
    expect(((await files("kind=image")).json.items as Row[]).map((i) => i.filename)).toEqual(["beach.jpg"]);
    expect(((await files("kind=pdf")).json.items as Row[]).map((i) => i.filename)).toEqual(["report.pdf"]);
    expect(((await files("kind=presentation")).json.items as Row[])).toEqual([]);
    expect(((await files("kind=presentation&all=true")).json.items as Row[]).map((i) => i.filename)).toEqual(["deck.pptx"]);
    expect(((await files("q=BUDG")).json.items as Row[]).map((i) => i.filename)).toEqual(["budget.xlsx"]);
    expect(((await files("q=quinn")).json.items as Row[]).map((i) => i.filename).sort()).toEqual(["archive.zip", "beach.jpg"]);
    expect(((await files("q=100%25")).json.items as Row[])).toEqual([]); // % is a character, not a wildcard
    expect((await files("kind=video")).status).toBe(400);
  });

  it("sorts by size and name and pages without repeats", async () => {
    expect(((await files("sort=size_desc")).json.items as Row[]).map((i) => i.filename)).toEqual(["beach.jpg", "budget.xlsx", "archive.zip", "report.pdf"]);
    for (const sort of ["date_desc", "date_asc", "size_asc", "name_asc", "name_desc"]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const r = await files(`sort=${sort}&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        expect(r.status).toBe(200);
        seen.push(...(r.json.items as Row[]).map((i) => i.filename));
        cursor = r.json.nextCursor;
      } while (cursor && seen.length < 10);
      expect(seen.length, sort).toBe(4);
      expect(new Set(seen).size, sort).toBe(4);
      if (sort === "name_asc") expect(seen).toEqual(["archive.zip", "beach.jpg", "budget.xlsx", "report.pdf"]);
      if (sort === "name_desc") expect(seen).toEqual(["report.pdf", "budget.xlsx", "beach.jpg", "archive.zip"]);
    }
  });
});
