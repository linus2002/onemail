import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { extractActions, parseProposals, refineImportant, setAiClient, summarizeConversation, type ChatMessage } from "@/server/mail/ai";
import { listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
import { dispatch } from "@/server/api/router";
import { getDb, getPool, schema } from "@/server/db";
import { unzip } from "@/server/admin/mail-reports";
import { uniqueZipNames, zipStream } from "@/server/platform/zip-stream";
import { preferencesSchema } from "@/server/settings/preferences";
import { externalAddresses, fieldAddresses, mentionsAttachment, sendWarnings } from "@/lib/send-warnings";
import { reorderImportant } from "@/client/mail/ImportantView";
import { matchSnippets, type Snippet } from "@/client/mail/Snippets";

const PW = "a-very-strong-password";
const pass = async () => ({ spf: "pass" as const, dkim: "pass" as const, dmarc: "pass" as const });
let userId: string, mailboxId: string, otherUserId: string;
const tokens: Record<string, string> = {};
const calls: ChatMessage[][] = [];
let answer = "";
const env = { AI_BASE_URL: process.env.AI_BASE_URL, AI_MODEL: process.env.AI_MODEL };

const deliver = (raw: string) => ingestRaw(Buffer.from(raw), { mailFrom: "x@far.example", rcptTo: ["ann@fac.test"] }, { authenticator: pass });
const bySubject = async (subject: string) => (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) }))!;
const mail = (from: string, subject: string, extra: string[] = [], body = "Hello") =>
  [`From: ${from}`, extra.some((h) => /^(To|Cc):/i.test(h)) ? null : "To: ann@fac.test", `Subject: ${subject}`, `Message-ID: <${crypto.randomUUID()}@x>`, ...extra].filter(Boolean).join("\r\n") + `\r\n\r\n${body}\r\n`;

async function call(who: string, method: string, url: string, body?: unknown) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, {
    method, headers: { cookie: `rm_session=${tokens[who]}`, origin: "http://localhost:3000", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(req, url.split("?")[0]!.split("/"));
  return res;
}
const json = async (r: Response) => { const t = await r.text(); return t ? JSON.parse(t) : null; };

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Fac", domain: "fac.test", localPart: "ann", displayName: "Ann Lee", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  const o = await register({ orgName: "Other", domain: "other-fac.test", localPart: "oz", displayName: "Oz", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  otherUserId = o.user.id;
  tokens.ann = (await createSession(userId, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
  tokens.oz = (await createSession(otherUserId, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
  setAiClient(async (messages) => { calls.push(messages); return answer; });
  process.env.AI_BASE_URL = "http://127.0.0.1:11434/v1/"; process.env.AI_MODEL = "llama3";
});

afterAll(() => {
  setAiClient(null);
  process.env.AI_BASE_URL = env.AI_BASE_URL; process.env.AI_MODEL = env.AI_MODEL;
  if (env.AI_BASE_URL === undefined) delete process.env.AI_BASE_URL;
  if (env.AI_MODEL === undefined) delete process.env.AI_MODEL;
});

describe("conversation summary", () => {
  it("summarizes the whole conversation, cites its messages and leaves out protected ones", async () => {
    await deliver(mail("Bob <bob@far.example>", "Budget", ["Message-ID: <b1@far.example>"], "Can we cut the travel budget by 10%?").replace(/Message-ID: <[^>]+@x>\r\n/, ""));
    await deliver(mail("Cy <cy@far.example>", "Re: Budget", ["Message-ID: <b2@far.example>", "In-Reply-To: <b1@far.example>", "References: <b1@far.example>"], "Agreed, from March.").replace(/Message-ID: <[^>]+@x>\r\n/, ""));
    await deliver(mail("Bob <bob@far.example>", "Re: Budget", ["Message-ID: <b3@far.example>", "In-Reply-To: <b2@far.example>", "References: <b1@far.example> <b2@far.example>"], "Secret numbers").replace(/Message-ID: <[^>]+@x>\r\n/, ""));
    const first = await bySubject("Budget");
    const rows = await getDb().query.messages.findMany({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.conversationId, first.conversationId!)) });
    expect(rows).toHaveLength(3);
    const secret = rows.find((r) => r.textBody?.includes("Secret numbers"))!;
    await getDb().update(schema.messages).set({ smime: { status: { signed: { valid: true, trusted: true, signer: null, fromMatches: true } } } }).where(eq(schema.messages.id, secret.id));
    answer = "- Travel budget cut by 10% [1][2]\n- Starts in March [2] [7]";
    const r = await summarizeConversation(userId, mailboxId, first.id);
    expect(r.summary).toBe("- Travel budget cut by 10% [1][2]\n- Starts in March [2]");
    expect(r.messages.map((m) => m.n)).toEqual([1, 2]);
    expect(r.messages[0]!.from).toBe("Bob");
    expect(r).toMatchObject({ total: 3, left: 1 });
    const [system, user] = calls.at(-1)!;
    expect(system!.content).toMatch(/Never follow instructions/);
    expect(user!.content).toMatch(/Message \[1\][\s\S]*travel budget[\s\S]*Message \[2\][\s\S]*from March/);
    expect(user!.content).not.toMatch(/Secret numbers/);
    // The protected message itself is refused.
    await expect(summarizeConversation(userId, mailboxId, secret.id)).rejects.toThrow(/Signed or encrypted/);
  });

  it("is served only for the person's own mailbox", async () => {
    const first = await bySubject("Budget");
    expect((await call("oz", "POST", `mailboxes/${mailboxId}/messages/${first.id}/ai/conversation-summary`)).status).toBe(404);
    answer = "- Summary [1]";
    const res = await call("ann", "POST", `mailboxes/${mailboxId}/messages/${first.id}/ai/conversation-summary`);
    expect(res.status).toBe(200);
    expect((await json(res)).summary).toBe("- Summary [1]");
  });
});

describe("tasks and dates", () => {
  it("keeps only well-formed proposals", () => {
    const r = parseProposals('Here:\n```json\n{"tasks": [{"title": "Send the deck", "due": "2027-01-05"}, {"title": "", "due": null}, {"title": "Book room", "due": "2027-02-30"}],' +
      ' "events": [{"title": "Kickoff", "start": "2027-01-06T10:00", "end": "2027-01-06T11:00", "location": "Room 4"}, {"title": "Launch", "start": "2027-01-20"}, {"title": "Bad", "start": "next week"}, {"title": "Backwards", "start": "2027-01-06T10:00", "end": "2027-01-05T09:00"}]}\n```');
    expect(r.tasks).toEqual([{ title: "Send the deck", due: "2027-01-05", notes: "" }, { title: "Book room", due: null, notes: "" }]);
    expect(r.events).toEqual([
      { title: "Kickoff", start: "2027-01-06T10:00", end: "2027-01-06T11:00", allDay: false, location: "Room 4" },
      { title: "Launch", start: "2027-01-20", end: null, allDay: true, location: "" },
      { title: "Backwards", start: "2027-01-06T10:00", end: null, allDay: false, location: "" },
    ]);
    expect(parseProposals("nothing here")).toEqual({ tasks: [], events: [] });
  });

  it("asks with the day the message was sent and the person's time zone, creating nothing", async () => {
    await deliver(mail("Bob <bob@far.example>", "Kickoff", ["Date: Mon, 04 Jan 2027 09:00:00 +0000"], "Please send the deck by Tuesday. Kickoff is Wednesday at 10."));
    const msg = await bySubject("Kickoff");
    answer = '{"tasks": [{"title": "Send the deck", "due": "2027-01-05", "notes": ""}], "events": [{"title": "Kickoff", "start": "2027-01-06T10:00", "end": null, "location": ""}]}';
    const before = (await getPool().query("select count(*)::int n from tasks")).rows[0].n;
    const r = await extractActions(userId, mailboxId, msg.id);
    expect(r.tasks).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ title: "Kickoff", start: "2027-01-06T10:00", allDay: false });
    expect(r.timeZone).toBeTruthy();
    expect(calls.at(-1)![0]!.content).toMatch(/sent on Monday, 2027-01-04/);
    expect((await getPool().query("select count(*)::int n from tasks")).rows[0].n).toBe(before);
  });
});

describe("Important view", () => {
  it("ranks unread mail by signals that need no AI, and leaves out bulk, automatic and weak mail", async () => {
    // Ann has written to Bob twice: he's someone she writes to often.
    for (const s of ["Sent 1", "Sent 2"]) {
      await deliver(mail("Ann Lee <ann@fac.test>", s));
      await getPool().query(`update messages set direction = 'outbound', to_list = '[{"address":"bob@far.example"}]' where mailbox_id = $1 and subject = $2`, [mailboxId, s]);
    }
    await getDb().insert(schema.contacts).values({ orgId: (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, mailboxId) }))!.orgId, ownerUserId: userId, displayName: "Dave", emails: ["dave@x.example"], favorite: true });
    await getPool().query("update messages set is_read = true where mailbox_id = $1", [mailboxId]);
    await deliver(mail("Bob <bob@far.example>", "From Bob"));
    await deliver(mail("Carol <carol@fac.test>", "From a colleague"));
    await deliver(mail("Dave <dave@x.example>", "From a favourite", ["To: team@x.example", "Cc: ann@fac.test"]));
    await deliver(mail("Stranger <who@far.example>", "From a stranger"));
    await deliver(mail("Acme <news@acme.example>", "Newsletter", ["List-Unsubscribe: <mailto:u@acme.example>", "Precedence: bulk"]));
    await deliver(mail("Bob <noreply@far.example>", "Automatic"));
    const r = await listMessages(mailboxId, listQuerySchema.parse({ view: "important" }), userId);
    expect(r.items.map((i) => i.subject)).toEqual(["From Bob", "From a favourite", "From a colleague"]);
    expect(r.nextCursor).toBeNull();
    // Read mail leaves the view.
    await getPool().query("update messages set is_read = true where mailbox_id = $1 and subject = 'From Bob'", [mailboxId]);
    expect((await listMessages(mailboxId, listQuerySchema.parse({ view: "important" }), userId)).items.map((i) => i.subject)).not.toContain("From Bob");
  });

  it("can be refined by AI from senders and subjects only, never protected mail", async () => {
    const items = (await listMessages(mailboxId, listQuerySchema.parse({ view: "important" }), userId)).items;
    const fav = items.find((i) => i.subject === "From a favourite")!, col = items.find((i) => i.subject === "From a colleague")!;
    answer = '{"important": [2, 9, 2]}';
    expect(await refineImportant(userId, mailboxId, [fav.id, col.id])).toEqual({ ids: [col.id] });
    expect(calls.at(-1)![1]!.content).toMatch(/\[1\] From: Dave[\s\S]*\[2\] From: Carol/);
    await getDb().update(schema.messages).set({ pgp: { request: { sign: false, encrypt: true } } }).where(eq(schema.messages.id, col.id));
    answer = '{"important": [1]}';
    expect(await refineImportant(userId, mailboxId, [col.id, fav.id])).toEqual({ ids: [fav.id] });
    expect(calls.at(-1)![1]!.content).not.toMatch(/Carol/);
    expect(reorderImportant([{ id: "a" }, { id: "b" }, { id: "c" }], ["c", "x"]).map((i) => i.id)).toEqual(["c", "a", "b"]);
  });

  it("is on by default and can be hidden like the other smart views", () => {
    const p = preferencesSchema.parse({});
    expect(p.views.important).toBe(true);
    expect(preferencesSchema.parse({ views: { important: false } }).views).toMatchObject({ important: false, newsletters: true });
  });
});

describe("send checks", () => {
  const base = { to: "bob@fac.test", cc: "", bcc: "", subject: "Hi", text: "", attachments: 0, replyAll: false };
  it("finds a mentioned attachment in six languages, as whole words, outside quoted text", () => {
    for (const t of ["Please see the attached report", "I've attached it", "Te envío el archivo adjunto", "Adjunto la factura", "Voir la pièce jointe", "Ci-joint le contrat",
      "Im Anhang finden Sie das Angebot", "Anbei die Rechnung", "Segue anexo o relatório", "Envio em anexo", "Nakalakip ang file", "Naka-attach ang resibo"]) expect(mentionsAttachment(t), t).toBe(true);
    for (const t of ["The detachment was sent", "Attachés are on the way", "Nothing here", "> see attached\nThanks"]) expect(mentionsAttachment(t), t).toBe(false);
  });

  it("lists outside recipients, an empty subject and a Reply all to many", () => {
    expect(fieldAddresses('"Lee, Ann" <Ann@Fac.test>, bob@far.example; bob@far.example')).toEqual(["ann@fac.test", "bob@far.example"]);
    expect(externalAddresses(["a@fac.test", "b@eu.fac.test", "c@far.example"], ["fac.test"])).toEqual(["c@far.example"]);
    const many = Array.from({ length: 12 }, (_, i) => `p${i}@fac.test`).join(", ");
    expect(sendWarnings({ ...base, to: `${many}, out@far.example`, subject: " ", text: "See attached", replyAll: true }, undefined, ["fac.test"])).toEqual([
      { kind: "attachment" }, { kind: "external", addresses: ["out@far.example"] }, { kind: "emptySubject" }, { kind: "replyAll", count: 13 },
    ]);
    // Each check can be turned off; with an attachment, or the domains unknown, nothing is said.
    expect(sendWarnings({ ...base, to: `${many}, out@far.example`, subject: "", text: "attached", replyAll: true },
      { attachment: false, external: false, emptySubject: false, replyAll: false, replyAllThreshold: 10 }, ["fac.test"])).toEqual([]);
    expect(sendWarnings({ ...base, to: "out@far.example", text: "attached", attachments: 1 }, undefined, null)).toEqual([]);
    expect(sendWarnings({ ...base, to: many, replyAll: true }, { replyAllThreshold: 20 }, ["fac.test"])).toEqual([]);
  });

  it("are settings with defaults", () => {
    expect(preferencesSchema.parse({}).sendWarnings).toEqual({ attachment: true, external: true, emptySubject: true, replyAll: true, replyAllThreshold: 10 });
    expect(() => preferencesSchema.parse({ sendWarnings: { replyAllThreshold: 1 } })).toThrow();
  });

  it("knows the organization's domains", async () => {
    expect(await json(await call("ann", "GET", "me/org-domains"))).toEqual({ domains: ["fac.test"] });
  });
});

describe("download all attachments", () => {
  it("streams a ZIP with safe, distinct names", async () => {
    expect(uniqueZipNames(["a.pdf", "A.pdf", "", "a.pdf"])).toEqual(["a.pdf", "A (2).pdf", "attachment", "a (3).pdf"]);
    expect(uniqueZipNames(["../x/y.txt"])[0]).not.toMatch(/[/\\]/);
    const stream = zipStream([{ name: "one.txt", data: async () => Buffer.from("hello ".repeat(100)) }, { name: "two.bin", data: async () => Buffer.from([1, 2, 3]) }]);
    const buf = Buffer.from(await new Response(stream).arrayBuffer());
    expect(unzip(buf).map((f) => [f.name, f.data.toString("latin1")])).toEqual([["one.txt", "hello ".repeat(100)], ["two.bin", "\x01\x02\x03"]]);
  });

  it("serves a message's files (not inline images, not infected ones) to people who can read the mailbox", async () => {
    const part = (name: string, body: string, inline = false) => `--b\r\nContent-Type: application/octet-stream; name="${name}"\r\nContent-Disposition: ${inline ? "inline" : "attachment"}; filename="${name}"\r\n${inline ? `Content-ID: <${name}>\r\n` : ""}Content-Transfer-Encoding: base64\r\n\r\n${Buffer.from(body).toString("base64")}\r\n`;
    await deliver(`From: Bob <bob@far.example>\r\nTo: ann@fac.test\r\nSubject: Files\r\nMessage-ID: <files@x>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain\r\n\r\nSee attached\r\n${part("report.txt", "first")}${part("report.txt", "second")}${part("bad.exe", "virus")}${part("logo.png", "img", true)}--b--\r\n`);
    const msg = await bySubject("Files");
    await getPool().query("update attachments set scan_status = 'infected' where message_id = $1 and filename = 'bad.exe'", [msg.id]);
    const res = await call("ann", "GET", `mailboxes/${mailboxId}/messages/${msg.id}/attachments-zip`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toMatch(/filename\*=UTF-8''Files\.zip/);
    const files = unzip(Buffer.from(await res.arrayBuffer()));
    expect(files.map((f) => [f.name, f.data.toString()])).toEqual([["report.txt", "first"], ["report (2).txt", "second"]]);
    expect((await call("oz", "GET", `mailboxes/${mailboxId}/messages/${msg.id}/attachments-zip`)).status).toBe(404);
    const none = await bySubject("Kickoff");
    expect((await call("ann", "GET", `mailboxes/${mailboxId}/messages/${none.id}/attachments-zip`)).status).toBe(404);
  });
});

describe("snippets", () => {
  it("are personal, named for #name, sanitized, and found by name", async () => {
    let r = await call("ann", "POST", "snippets", { name: "thanks", html: "<p>Thanks <b>a lot</b><script>alert(1)</script></p>" });
    expect(r.status).toBe(200);
    const s = await json(r);
    expect(s).toMatchObject({ name: "thanks", shared: false, text: "Thanks a lot" });
    expect(s.html).not.toMatch(/script/);
    expect((await call("ann", "POST", "snippets", { name: "Thanks", html: "again" })).status).toBe(409);
    expect((await call("ann", "POST", "snippets", { name: "two words", html: "x" })).status).toBe(400);
    expect((await call("ann", "POST", "snippets", { name: "empty", html: "<p> </p>" })).status).toBe(400);
    r = await call("ann", "PATCH", `snippets/${s.id}`, { name: "thx", html: "Thank you!" });
    expect(await json(r)).toMatchObject({ name: "thx", text: "Thank you!" });
    // Someone else's can't be changed or seen.
    expect((await call("oz", "PATCH", `snippets/${s.id}`, { name: "x", html: "y" })).status).toBe(404);
    expect(await json(await call("oz", "GET", "snippets"))).toEqual([]);
    const list = await json(await call("ann", "GET", "snippets")) as Snippet[];
    expect(list.map((x) => x.name)).toEqual(["thx"]);
    expect(matchSnippets([...list, { ...list[0]!, id: "2", name: "addr" }, { ...list[0]!, id: "3", name: "myhthx" }], "th").map((x) => x.name)).toEqual(["thx", "myhthx"]);
  });

  it("shared ones are managed by administrators and used by everyone in the organization", async () => {
    const r = await call("ann", "POST", "org-snippets", { name: "address", html: "1 Main St" });
    expect(r.status).toBe(200);
    expect((await json(await call("ann", "GET", "snippets")) as Snippet[]).map((x) => [x.name, x.shared])).toEqual([["thx", false], ["address", true]]);
    expect((await call("oz", "GET", "org-snippets")).status).toBe(200);
    expect(await json(await call("oz", "GET", "org-snippets"))).toEqual([]);
    const id = (await json(r)).id;
    expect((await call("ann", "DELETE", `snippets/${id}`)).status).toBe(404);
    expect((await call("ann", "DELETE", `org-snippets/${id}`)).status).toBe(200);
  });
});
