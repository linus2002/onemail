import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { ingestRaw } from "@/server/mail/ingest";
import { applyAction } from "@/server/mail/mailbox-service";
import { getDb, getPool, schema } from "@/server/db";
import { blobBytes, clearJmapAuthCache, handleRequest, jmapAuth, statesChanged, states, upload, type JmapUser } from "@/server/access/jmap";
import { clearEasAuthCache, handleEas } from "@/server/access/eas/server";
import { encodeTimeZone } from "@/server/access/eas/timezone";
import { child, decode, el, encode, kids, textOf, type WNode } from "@/server/access/eas/wbxml";

const PASSWORD = "a-very-strong-password";
const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];
type R = [string, Record<string, any>, string];
let user: JmapUser, acc: string, userId: string;
const one = async (name: string, args: Record<string, unknown>) => ((await handleRequest(user, { using: USING, methodCalls: [[name, { accountId: acc, ...args }, "c"]] })).methodResponses as R[])[0]!;
const deliver = (subject: string, thread?: string) => ingestRaw(Buffer.from(`From: Bob <bob@far.example>\r\nTo: ann@fix.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@far.example>\r\n${thread ? `In-Reply-To: <${thread}@far.example>\r\nReferences: <${thread}@far.example>\r\n` : ""}Date: Tue, 2 Jan 2024 10:00:00 +0000\r\n\r\nHello.\r\n`),
  { mailFrom: "bob@far.example", rcptTo: ["ann@fix.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });

// ---------------------------------------------------------------- ActiveSync helpers
const AUTH = `Basic ${Buffer.from(`ann@fix.test:${PASSWORD}`).toString("base64")}`;
async function eas(cmd: string, doc: WNode | null) {
  const r = await handleEas({
    method: "POST", query: `?Cmd=${cmd}&User=ann&DeviceId=FIXPHONE&DeviceType=iPhone`,
    headers: { get: (k: string) => ({ authorization: AUTH, "ms-asprotocolversion": "14.1", "content-type": "application/vnd.ms-sync.wbxml" } as Record<string, string>)[k.toLowerCase()] ?? null },
    body: doc ? encode(doc) : Buffer.alloc(0), ip: "127.0.0.1",
  });
  return r.body?.length ? decode(r.body) : null;
}
const keys: Record<string, string> = {};
async function sync(collectionId: string, commands?: WNode[]) {
  const doc = await eas("Sync", el("AirSync:Sync", [el("AirSync:Collections", [el("AirSync:Collection", [
    el("AirSync:SyncKey", keys[collectionId] ?? "0"), el("AirSync:CollectionId", collectionId), el("AirSync:GetChanges", 1), el("AirSync:WindowSize", 100),
    commands ? el("AirSync:Commands", commands) : null,
  ])])]));
  const col = child(child(doc, "AirSync:Collections"), "AirSync:Collection")!;
  if (textOf(col, "AirSync:Status") === "1") keys[collectionId] = textOf(col, "AirSync:SyncKey")!;
  return col;
}
const ids = (col: WNode, tag: string) => kids(child(col, "AirSync:Commands"), tag).map((c) => textOf(c, "AirSync:ServerId"));
let folders: { id: string; name: string; type: number }[] = [];

beforeAll(async () => {
  await resetDb();
  clearJmapAuthCache();
  clearEasAuthCache();
  const r = await register({ orgName: "F", domain: "fix.test", localPart: "ann", displayName: "Ann", password: PASSWORD }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  acc = (await listAccessibleMailboxes(userId))[0]!.id;
  user = await jmapAuth(AUTH, "127.0.0.1", "GET");
  for (const s of ["One", "Two", "Three", "Four"]) await deliver(s);
  await deliver("Re: One", "One");
});

describe("JMAP states", () => {
  it("keeps the same state while nothing changes, so ifInState holds", async () => {
    const a = (await one("Email/get", { ids: [] }))[1].state;
    const b = (await one("Email/query", {}))[1].queryState;
    expect(b).toBe(a);
    const id = (await one("Email/query", {}))[1].ids[0];
    const ok = await one("Email/set", { ifInState: a, update: { [id]: { "keywords/$seen": true } } });
    expect(ok[0]).toBe("Email/set");
    expect(ok[1].updated).toHaveProperty(id);
    // Now it changed: the old state is refused.
    expect((await one("Email/set", { ifInState: a, update: { [id]: { "keywords/$seen": false } } }))[1].type).toBe("stateMismatch");
    // A state that differs only in the in-flight-transactions part (no write to this account since) still holds.
    const now = (await one("Email/get", { ids: [] }))[1].state as string;
    const withXid = `${now.split(".").slice(0, 2).join(".")}.999999999999`;
    expect((await one("Email/set", { ifInState: withXid, update: {} }))[0]).toBe("Email/set");
  });

  it("push has nothing to say when only the in-flight part differs", async () => {
    const s = await states(acc);
    expect(await statesChanged(acc, s, await states(acc))).toBe(false);
    expect(await statesChanged(acc, { ...s, Email: `${s.Email.split(".").slice(0, 2).join(".")}.999999999999` }, s)).toBe(false);
    await deliver("Five");
    expect(await statesChanged(acc, s, await states(acc))).toBe(true);
  });

  it("reports a message back from Snoozed as created", async () => {
    const id = (await one("Email/query", {}))[1].ids[0];
    await applyAction(acc, [id], { op: "snooze", until: new Date(Date.now() + 3600_000) }, { userId });
    const state = (await one("Email/get", { ids: [] }))[1].state;
    // As the snooze job wakes it: back in its folder, delivered now.
    await getPool().query("update messages set folder_id = coalesce(snooze_return_folder_id, folder_id), snoozed_until = null, snooze_return_folder_id = null, received_at = now() where id = $1", [id]);
    const ch = (await one("Email/changes", { sinceState: state }))[1];
    expect(ch.created).toContain(id);
    expect(ch.updated).not.toContain(id);
  });

  it("reports a message unsnoozed by hand as created, without moving its received time", async () => {
    const id = (await one("Email/query", {}))[1].ids[0];
    const before = (await getPool().query("select received_at from messages where id = $1", [id])).rows[0].received_at;
    await applyAction(acc, [id], { op: "snooze", until: new Date(Date.now() + 3600_000) }, { userId });
    const state = (await one("Email/get", { ids: [] }))[1].state;
    await applyAction(acc, [id], { op: "unsnooze" }, { userId });
    const ch = (await one("Email/changes", { sinceState: state }))[1];
    expect(ch.created).toContain(id);
    expect(ch.updated).not.toContain(id);
    expect((await getPool().query("select received_at from messages where id = $1", [id])).rows[0].received_at).toEqual(before);
  });
});

describe("JMAP Email/query", () => {
  it("pages, counts and anchors in the database", async () => {
    const all = (await one("Email/query", { calculateTotal: true }))[1];
    expect(all.total).toBe(all.ids.length);
    expect(all.total).toBeGreaterThanOrEqual(6);
    const page = (await one("Email/query", { position: 2, limit: 2, calculateTotal: true }))[1];
    expect(page).toMatchObject({ position: 2, total: all.total, ids: all.ids.slice(2, 4) });
    const last = (await one("Email/query", { position: -2 }))[1];
    expect(last).toMatchObject({ position: all.total - 2, ids: all.ids.slice(-2) });
    const anchored = (await one("Email/query", { anchor: all.ids[3], anchorOffset: -1, limit: 2 }))[1];
    expect(anchored).toMatchObject({ position: 2, ids: all.ids.slice(2, 4) });
    expect((await one("Email/query", { anchor: "00000000-0000-0000-0000-000000000000" }))[1].type).toBe("anchorNotFound");
    // Threads collapsed: one id per thread ("One" and "Re: One" share one).
    const threads = (await one("Email/query", { collapseThreads: true, calculateTotal: true }))[1];
    expect(threads.total).toBe(all.total - 1);
    expect(new Set(threads.ids).size).toBe(threads.ids.length);
    const oldest = (await one("Email/query", { sort: [{ property: "receivedAt", isAscending: true }], limit: 1 }))[1];
    expect(oldest.ids[0]).toBe(all.ids[all.ids.length - 1]);
  });

  it("gives an imported draft a blob id that can be downloaded", async () => {
    const drafts = (await one("Mailbox/query", { filter: { role: "drafts" } }))[1].ids[0];
    const blob = await upload(user, acc, Buffer.from("From: ann@fix.test\r\nTo: carol@far.example\r\nSubject: Draft import\r\n\r\nHi.\r\n"), "message/rfc822");
    const r = await one("Email/import", { emails: { d: { blobId: blob.blobId, mailboxIds: { [drafts]: true } } } });
    const created = r[1].created.d;
    expect(created.blobId).toMatch(/^m[0-9a-f-]{36}~\d+$/);
    expect((await blobBytes({ id: acc }, created.blobId))!.body.toString()).toMatch(/Draft import/);
  });
});

describe("ActiveSync", () => {
  beforeAll(async () => {
    const doc = await eas("FolderSync", el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]));
    folders = kids(child(doc, "FolderHierarchy:Changes"), "FolderHierarchy:Add").map((a) => ({ id: textOf(a, "FolderHierarchy:ServerId")!, name: textOf(a, "FolderHierarchy:DisplayName")!, type: Number(textOf(a, "FolderHierarchy:Type")) }));
  });
  const folder = (type: number) => folders.find((f) => f.type === type)!.id;

  it("doesn't send a message the phone moved back to it", async () => {
    const inbox = folder(2), archive = folders.find((f) => f.name === "Archive")?.id ?? folder(4);
    for (const f of [inbox, archive]) { await sync(f); await sync(f); }
    const msg = (await getDb().select().from(schema.messages).where(eq(schema.messages.folderId, inbox)))[0]!;
    const doc = await eas("MoveItems", el("Move:MoveItems", [el("Move:Move", [el("Move:SrcMsgId", msg.id), el("Move:SrcFldId", inbox), el("Move:DstFldId", archive)])]));
    expect(textOf(child(doc, "Move:Response"), "Move:Status")).toBe("3");
    const there = await sync(archive);
    expect(ids(there, "AirSync:Add")).not.toContain(msg.id);
    const here = await sync(inbox);
    expect([...ids(here, "AirSync:Delete"), ...ids(here, "AirSync:SoftDelete")]).not.toContain(msg.id);
  });

  it("keeps a phone's zone, and its deleted and moved dates of a series", async () => {
    const cal = folder(8);
    await sync(cal);
    const added = await sync(cal, [el("AirSync:Add", [el("AirSync:ClientId", "r1"), el("AirSync:ApplicationData", [
      el("Calendar:TimeZone", encodeTimeZone("America/New_York")), el("Calendar:Subject", "Standup"),
      el("Calendar:StartTime", "20300107T140000Z"), el("Calendar:EndTime", "20300107T143000Z"),
      el("Calendar:Recurrence", [el("Calendar:Type", 1), el("Calendar:Interval", 1), el("Calendar:DayOfWeek", 2)]),
    ])])]);
    const id = textOf(child(child(added, "AirSync:Responses"), "AirSync:Add"), "AirSync:ServerId")!;
    const row = await getDb().query.events.findFirst({ where: eq(schema.events.id, id) });
    expect(row).toMatchObject({ timezone: "America/New_York", rrule: "FREQ=WEEKLY;BYDAY=MO" });
    // The phone deletes one date and moves another.
    const changed = await sync(cal, [el("AirSync:Change", [el("AirSync:ServerId", id), el("AirSync:ApplicationData", [
      el("Calendar:TimeZone", encodeTimeZone("America/New_York")), el("Calendar:Subject", "Standup"),
      el("Calendar:StartTime", "20300107T140000Z"), el("Calendar:EndTime", "20300107T143000Z"),
      el("Calendar:Recurrence", [el("Calendar:Type", 1), el("Calendar:Interval", 1), el("Calendar:DayOfWeek", 2)]),
      el("Calendar:Exceptions", [
        el("Calendar:Exception", [el("Calendar:Deleted", 1), el("Calendar:ExceptionStartTime", "20300114T140000Z")]),
        el("Calendar:Exception", [el("Calendar:ExceptionStartTime", "20300121T140000Z"), el("Calendar:StartTime", "20300122T150000Z"), el("Calendar:EndTime", "20300122T153000Z")]),
      ]),
    ])])]);
    expect(textOf(child(child(changed, "AirSync:Responses"), "AirSync:Change"), "AirSync:Status") ?? "1").toBe("1");
    const series = await getDb().query.events.findFirst({ where: eq(schema.events.id, id) });
    expect(series!.exdates.map((d) => new Date(d).toISOString()).sort()).toEqual(["2030-01-14T14:00:00.000Z", "2030-01-21T14:00:00.000Z"]);
    const moved = (await getDb().select().from(schema.events).where(eq(schema.events.calendarId, cal.replace(/^c-/, "")))).find((e) => e.id !== id && e.title === "Standup");
    expect(moved!.startsAt.toISOString()).toBe("2030-01-22T15:00:00.000Z");
    // The phone gets the new event and the series again (that date now deleted from it).
    const next = await sync(cal);
    expect([...ids(changed, "AirSync:Add"), ...ids(next, "AirSync:Add")]).toContain(moved!.id);
    const back = kids(child(next, "AirSync:Commands"), "AirSync:Change").find((c) => textOf(c, "AirSync:ServerId") === id)!;
    const exceptions = kids(child(child(back, "AirSync:ApplicationData"), "Calendar:Exceptions"), "Calendar:Exception");
    expect(exceptions.map((x) => textOf(x, "Calendar:ExceptionStartTime")).sort()).toEqual(["20300114T140000Z", "20300121T140000Z"]);
    // Sending the same exceptions again changes nothing.
    await sync(cal, [el("AirSync:Change", [el("AirSync:ServerId", id), el("AirSync:ApplicationData", [
      el("Calendar:Subject", "Standup"), el("Calendar:StartTime", "20300107T140000Z"), el("Calendar:EndTime", "20300107T143000Z"),
      el("Calendar:Recurrence", [el("Calendar:Type", 1), el("Calendar:DayOfWeek", 2)]),
      el("Calendar:Exceptions", [el("Calendar:Exception", [el("Calendar:Deleted", 1), el("Calendar:ExceptionStartTime", "20300121T140000Z")])]),
    ])])]);
    expect((await getDb().select().from(schema.events).where(eq(schema.events.calendarId, cal.replace(/^c-/, "")))).filter((e) => e.title === "Standup")).toHaveLength(2);
  });
});
