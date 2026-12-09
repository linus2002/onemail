import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { setTransport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { blobBytes, clearJmapAuthCache, handleRequest, jmapAuth, RequestError, session, upload, type JmapUser } from "@/server/access/jmap";
import { NextRequest } from "next/server";
import { dispatch } from "@/server/api/router";
import { getPool } from "@/server/db";
import { requireMailbox } from "@/server/auth/authz";
import { composeSchema, saveDraft } from "@/server/mail/compose-service";
import { createAppPassword, revokeAppPassword } from "@/server/access/auth";

const BASIC = `Basic ${Buffer.from("ann@jmap.test:a-very-strong-password").toString("base64")}`;
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];
let user: JmapUser, acc: string;
const wire: string[] = [];
type R = [string, Record<string, any>, string];
const run = async (...calls: [string, Record<string, unknown>, string][]) => (await handleRequest(user, { using: USING, methodCalls: calls })).methodResponses as R[];
const one = async (name: string, args: Record<string, unknown>) => (await run([name, { accountId: acc, ...args }, "c"]))[0]!;
const deliver = (subject: string, body = "Hello there.") => ingestRaw(Buffer.from(`From: Bob <bob@far.example>\r\nTo: ann@jmap.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@far.example>\r\nDate: Tue, 2 Jan 2024 10:00:00 +0000\r\n\r\n${body}\r\n`),
  { mailFrom: "bob@far.example", rcptTo: ["ann@jmap.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });

beforeAll(async () => {
  await resetDb();
  clearJmapAuthCache();
  const r = await register({ orgName: "J", domain: "jmap.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  acc = (await listAccessibleMailboxes(r.user.id))[0]!.id;
  user = await jmapAuth(`Basic ${Buffer.from("ann@jmap.test:a-very-strong-password").toString("base64")}`, "127.0.0.1", "GET");
  setTransport({ async send(raw, env) { wire.push(raw.toString("latin1")); return { accepted: env.to, rejected: [] }; } });
  await deliver("Lunch plans", "Pizza at noon?");
});

describe("JMAP", () => {
  it("signs in like a mail app and describes the session", async () => {
    await expect(jmapAuth(`Basic ${Buffer.from("ann@jmap.test:wrong").toString("base64")}`, "127.0.0.9", "GET")).rejects.toThrow(/Incorrect email address or password/);
    const s = await session(user);
    expect(s.primaryAccounts["urn:ietf:params:jmap:mail"]).toBe(acc);
    expect(s.accounts[acc]).toMatchObject({ name: "ann@jmap.test", isPersonal: true, isReadOnly: false });
    expect(s.apiUrl).toMatch(/\/api\/jmap$/);
    expect(s.capabilities["urn:ietf:params:jmap:core"].maxCallsInRequest).toBe(32);
  });

  it("rejects bad requests and unknown methods", async () => {
    await expect(handleRequest(user, { using: ["urn:example:nope"], methodCalls: [] })).rejects.toBeInstanceOf(RequestError);
    await expect(handleRequest(user, { nope: true })).rejects.toThrow(/valid JMAP request/);
    const [r] = await run(["Foo/get", {}, "x"]);
    expect(r).toEqual(["error", { type: "unknownMethod" }, "x"]);
    const [echo] = await run(["Core/echo", { hello: 1 }, "e"]);
    expect(echo).toEqual(["Core/echo", { hello: 1 }, "e"]);
    const [bad] = await run(["Mailbox/get", { accountId: "nope" }, "a"]);
    expect(bad![1].type).toBe("accountNotFound");
  });

  it("lists mailboxes with roles and counts", async () => {
    const r = await one("Mailbox/get", { ids: null });
    const inbox = r[1].list.find((m: any) => m.role === "inbox");
    expect(inbox).toMatchObject({ name: "Inbox", totalEmails: 1, unreadEmails: 1, parentId: null, myRights: { mayReadItems: true, mayDelete: false } });
    expect(r[1].list.map((m: any) => m.role)).toEqual(expect.arrayContaining(["inbox", "sent", "drafts", "trash", "junk"]));
    expect(r[1].list.some((m: any) => /outbox|snoozed/i.test(m.name))).toBe(false);
  });

  it("queries and fetches mail with result references", async () => {
    const inboxId = (await one("Mailbox/query", { filter: { role: "inbox" } }))[1].ids[0];
    const [q, g] = await run(
      ["Email/query", { accountId: acc, filter: { inMailbox: inboxId, text: "pizza" }, sort: [{ property: "receivedAt", isAscending: false }], calculateTotal: true }, "q"],
      ["Email/get", { accountId: acc, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["subject", "from", "keywords", "mailboxIds", "bodyValues", "textBody", "threadId"], fetchTextBodyValues: true }, "g"],
    );
    expect(q![1].total).toBe(1);
    const e = g![1].list[0];
    expect(e).toMatchObject({ subject: "Lunch plans", from: [{ name: "Bob", email: "bob@far.example" }], keywords: {}, mailboxIds: { [inboxId]: true } });
    expect(e.bodyValues[e.textBody[0].partId].value).toMatch(/Pizza at noon\?/);
    const t = await one("Thread/get", { ids: [e.threadId] });
    expect(t[1].list[0].emailIds).toEqual([e.id]);
    expect((await one("Email/query", { filter: { text: "nothing-like-this" } }))[1].ids).toEqual([]);
    expect((await one("Email/query", { filter: { operator: "NOT", conditions: [{ hasKeyword: "$seen" }] } }))[1].ids).toEqual([e.id]);
    const raw = await blobBytes({ id: acc }, `m${e.id}`);
    expect(raw!.body.toString()).toMatch(/Subject: Lunch plans/);
  });

  it("creates a mailbox, moves and flags mail in one request, and reports the changes", async () => {
    const before = (await one("Email/get", { ids: [] }))[1].state;
    const id = (await one("Email/query", {}))[1].ids[0];
    const [mset, eset] = await run(
      ["Mailbox/set", { accountId: acc, create: { k1: { name: "Food" } } }, "m"],
      ["Email/set", { accountId: acc, update: { [id]: { "mailboxIds": { "#k1": true }, "keywords/$seen": true, "keywords/$flagged": true, "keywords/lunch": true } } }, "e"],
    );
    const food = mset![1].created.k1.id;
    expect(eset![1].updated).toEqual({ [id]: null });
    const e = (await one("Email/get", { ids: [id], properties: ["mailboxIds", "keywords"] }))[1].list[0];
    expect(e.mailboxIds).toEqual({ [food]: true });
    expect(e.keywords).toEqual({ $seen: true, $flagged: true, lunch: true });
    const ch = await one("Email/changes", { sinceState: before });
    expect(ch[1]).toMatchObject({ created: [], updated: [id], destroyed: [] });
    expect((await one("Email/changes", { sinceState: ch[1].newState }))[1]).toMatchObject({ created: [], updated: [], destroyed: [] });
    expect((await one("Email/query", { filter: { hasKeyword: "lunch" } }))[1].ids).toEqual([id]);
    // Only keywords and mailboxes change; one mailbox per message.
    const bad = await one("Email/set", { update: { [id]: { subject: "x" } } });
    expect(bad[1].notUpdated[id].type).toBe("invalidProperties");
  });

  it("reports new and deleted mail since a state", async () => {
    const before = (await one("Email/get", { ids: [] }))[1].state;
    await deliver("Second one");
    const old = (await one("Email/query", { filter: { text: "Lunch" } }))[1].ids[0];
    expect((await one("Email/set", { destroy: [old] }))[1].destroyed).toEqual([old]);
    const ch = (await one("Email/changes", { sinceState: before }))[1];
    expect(ch.created).toHaveLength(1);
    expect(ch.destroyed).toEqual([old]);
    const destroyed = await one("Email/set", { destroy: [ch.created[0]] });
    expect(destroyed[1].destroyed).toEqual([ch.created[0]]);
    expect((await one("Mailbox/changes", { sinceState: "nope.1" }))[1].type).toBe("cannotCalculateChanges");
  });

  it("creates a draft and sends it", async () => {
    const drafts = (await one("Mailbox/query", { filter: { role: "drafts" } }))[1].ids[0];
    const identity = (await one("Identity/get", { ids: null }))[1].list.find((i: any) => i.email === "ann@jmap.test");
    const file = await upload(user, acc, Buffer.from("col1,col2\n1,2\n"), "text/csv");
    const [set, sub, implicit] = await run(
      ["Email/set", { accountId: acc, create: { d1: { mailboxIds: { [drafts]: true }, keywords: { $draft: true }, from: [{ email: "ann@jmap.test" }], to: [{ name: "Carol", email: "carol@far.example" }], subject: "Numbers",
        bodyValues: { b: { value: "See attached." } }, textBody: [{ partId: "b", type: "text/plain" }], attachments: [{ blobId: file.blobId, name: "numbers.csv", type: "text/csv" }] } } }, "s"],
      ["EmailSubmission/set", { accountId: acc, create: { s1: { identityId: identity.id, emailId: "#d1" } }, onSuccessDestroyEmail: ["#s1"] }, "t"],
    );
    expect(set![1].created.d1.id).toBeTruthy();
    expect(sub![1].created.s1.undoStatus).toBe("final");
    expect(implicit![0]).toBe("Email/set");
    expect(implicit![1].destroyed).toEqual([set![1].created.d1.id]);
    await drainJobs();
    const out = wire.find((w) => /Subject: Numbers/.test(w))!;
    expect(out).toMatch(/To: "?Carol"? <carol@far\.example>/);
    expect(out).toMatch(/filename="?numbers\.csv"?/);
    // Not a draft: refused.
    const inbox = (await one("Email/query", {}))[1].ids;
    const notDraft = await one("EmailSubmission/set", { create: { s2: { identityId: identity.id, emailId: inbox[0] ?? "x" } } });
    expect(notDraft[1].notCreated.s2.type).toBe("invalidProperties");
  });

  it("reports a change committed after a newer state was handed out", async () => {
    const id = (await one("Email/query", {}))[1].ids[0];
    const late = await getPool().connect();
    try {
      await late.query("begin");
      // Takes its mod-sequence now, commits later.
      await late.query("update messages set is_read = not is_read where id = $1", [id]);
      await deliver("Overtakes");
      const state = (await one("Email/get", { ids: [] }))[1].state;
      await late.query("commit");
      // Reported (as created: it was made recently, and a client that already has it just updates it).
      const ch = (await one("Email/changes", { sinceState: state }))[1];
      expect([...ch.created, ...ch.updated]).toContain(id);
    } finally {
      late.release();
    }
  });

  it("gives a draft saved again a new blob id and reports it changed", async () => {
    const drafts = (await one("Mailbox/query", { filter: { role: "drafts" } }))[1].ids[0];
    const set = await one("Email/set", { create: { d: { mailboxIds: { [drafts]: true }, subject: "v1", bodyValues: { b: { value: "first words" } }, textBody: [{ partId: "b" }] } } });
    const { id, blobId: first } = set[1].created.d;
    const state = (await one("Email/get", { ids: [] }))[1].state;
    await saveDraft(await requireMailbox(user.userId, acc, "write"), composeSchema.parse({ draftId: id, from: "ann@jmap.test", subject: "v2", html: "second words", plainText: true }));
    const e = (await one("Email/get", { ids: [id], properties: ["blobId", "subject"] }))[1].list[0];
    expect(e.subject).toBe("v2");
    expect(e.blobId).not.toBe(first);
    expect(await blobBytes({ id: acc }, first)).toBeNull();
    expect((await blobBytes({ id: acc }, e.blobId))!.body.toString()).toMatch(/second words/);
    expect((await one("Email/changes", { sinceState: state }))[1].updated).toContain(id);
  });

  it("stores a JSON upload byte for byte", async () => {
    const raw = '{ "keep":   "the spacing" }\n';
    const res = await dispatch(new NextRequest(`http://localhost:3000/api/jmap/upload/${acc}`, { method: "POST", headers: { authorization: BASIC, "content-type": "application/json" }, body: raw }), ["jmap", "upload", acc]);
    expect(res.status).toBe(201);
    const { blobId } = await res.json();
    expect((await blobBytes({ id: acc }, blobId))!.body.toString()).toBe(raw);
  });

  it("notices a revoked app password at once despite the sign-in cache", async () => {
    const app = await createAppPassword(user.userId, "Mail app");
    const auth = `Basic ${Buffer.from(`ann@jmap.test:${app.password}`).toString("base64")}`;
    expect((await jmapAuth(auth, "127.0.0.1", "GET")).userId).toBe(user.userId);
    expect((await jmapAuth(auth, "127.0.0.1", "GET")).userId).toBe(user.userId);
    await revokeAppPassword(user.userId, app.id);
    await expect(jmapAuth(auth, "127.0.0.1", "GET")).rejects.toThrow(/Incorrect email address or password/);
  });

  it("imports a message from an upload", async () => {
    const inboxId = (await one("Mailbox/query", { filter: { role: "inbox" } }))[1].ids[0];
    const blob = await upload(user, acc, Buffer.from("From: dan@far.example\r\nTo: ann@jmap.test\r\nSubject: Imported\r\nMessage-ID: <imp1@far.example>\r\n\r\nOld mail.\r\n"), "message/rfc822");
    const r = await one("Email/import", { emails: { i1: { blobId: blob.blobId, mailboxIds: { [inboxId]: true }, keywords: { $seen: true }, receivedAt: "2020-05-01T00:00:00Z" } } });
    const id = r[1].created.i1.id;
    const e = (await one("Email/get", { ids: [id], properties: ["subject", "keywords", "receivedAt"] }))[1].list[0];
    expect(e).toMatchObject({ subject: "Imported", keywords: { $seen: true }, receivedAt: "2020-05-01T00:00:00Z" });
  });
});
