import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { setTransport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";
import { eq } from "drizzle-orm";
import { clearEasAuthCache, handleEas, parseQuery, setPingTiming } from "@/server/access/eas/server";
import { child, decode, el, encode, kids, textOf, type WNode } from "@/server/access/eas/wbxml";

const AUTH = `Basic ${Buffer.from("ann@eas.test:a-very-strong-password").toString("base64")}`;
const wire: string[] = [];
const headers = (h: Record<string, string>) => ({ get: (k: string) => h[k.toLowerCase()] ?? null });

async function call(cmd: string, doc: WNode | null, opts: { auth?: string; raw?: Buffer; type?: string; extra?: string } = {}) {
  const r = await handleEas({
    method: "POST", query: `?Cmd=${cmd}&User=ann&DeviceId=PHONE1&DeviceType=iPhone${opts.extra ?? ""}`,
    headers: headers({ authorization: opts.auth ?? AUTH, "ms-asprotocolversion": "14.1", "content-type": opts.type ?? "application/vnd.ms-sync.wbxml" }),
    body: opts.raw ?? (doc ? encode(doc) : Buffer.alloc(0)), ip: "127.0.0.1",
  });
  return { ...r, doc: r.body?.length && r.headers["Content-Type"]?.includes("wbxml") ? decode(r.body) : null };
}
const deliver = (subject: string, body = "Hello there.") => ingestRaw(Buffer.from(`From: Bob <bob@far.example>\r\nTo: ann@eas.test\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\W/g, "")}@far.example>\r\nDate: Tue, 2 Jan 2024 10:00:00 +0000\r\n\r\n${body}\r\n`),
  { mailFrom: "bob@far.example", rcptTo: ["ann@eas.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });

let folders: { id: string; name: string; type: number }[] = [];
const keys: Record<string, string> = {};
const folderId = (type: number) => folders.find((f) => f.type === type)!.id;

async function sync(collectionId: string, commands?: WNode[], options: WNode[] = [el("AirSync:BodyPreference", [])]) {
  const r = await call("Sync", el("AirSync:Sync", [el("AirSync:Collections", [el("AirSync:Collection", [
    el("AirSync:SyncKey", keys[collectionId] ?? "0"), el("AirSync:CollectionId", collectionId), el("AirSync:GetChanges", 1), el("AirSync:WindowSize", 50),
    el("AirSync:Options", [el("AirSyncBase:BodyPreference", [el("AirSyncBase:Type", 1), el("AirSyncBase:TruncationSize", 200)]), ...options.filter((o) => o.tag !== "AirSync:BodyPreference")]),
    commands ? el("AirSync:Commands", commands) : null,
  ])])]));
  const col = child(child(r.doc, "AirSync:Collections"), "AirSync:Collection")!;
  if (textOf(col, "AirSync:Status") === "1") keys[collectionId] = textOf(col, "AirSync:SyncKey")!;
  return col;
}
const commandsOf = (col: WNode, tag: string) => kids(child(col, "AirSync:Commands"), tag);

beforeAll(async () => {
  await resetDb();
  clearEasAuthCache();
  await register({ orgName: "E", domain: "eas.test", localPart: "ann", displayName: "Ann Lee", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  setTransport({ async send(raw, env) { wire.push(raw.toString("latin1")); return { accepted: env.to, rejected: [] }; } });
  await deliver("Lunch plans", "Pizza at noon?");
});

describe("Exchange ActiveSync", () => {
  it("encodes and decodes WBXML", () => {
    const doc = el("AirSync:Sync", [el("AirSync:Collections", [el("AirSync:Collection", [el("AirSync:SyncKey", "12"), el("Email:Subject", "Héllo ✓"), el("ComposeMail:Mime", Buffer.from([0, 1, 2, 255]))])])]);
    const back = decode(encode(doc))!;
    const col = child(child(back, "AirSync:Collections"), "AirSync:Collection");
    expect(textOf(col, "AirSync:SyncKey")).toBe("12");
    expect(textOf(col, "Email:Subject")).toBe("Héllo ✓");
    expect([...child(col, "ComposeMail:Mime")!.opaque!]).toEqual([0, 1, 2, 255]);
  });

  it("reads the base64 query form", () => {
    // version 14.1, Sync (0), locale, device id 4 bytes, no policy key, type "SP", CollectionId "abc"
    const b = Buffer.from([141, 0, 9, 4, 4, 0xde, 0xad, 0xbe, 0xef, 0, 2, 0x53, 0x50, 1, 3, 0x61, 0x62, 0x63]);
    expect(parseQuery(b.toString("base64"))).toMatchObject({ cmd: "Sync", deviceId: "DEADBEEF", deviceType: "SP", version: "14.1", params: { CollectionId: "abc" } });
  });

  it("answers OPTIONS and refuses a wrong password", async () => {
    const o = await handleEas({ method: "OPTIONS", query: "", headers: headers({}), body: Buffer.alloc(0), ip: null });
    expect(o.headers["MS-ASProtocolVersions"]).toContain("14.1");
    expect(o.headers["MS-ASProtocolCommands"]).toContain("FolderSync");
    const bad = await call("FolderSync", null, { auth: `Basic ${Buffer.from("ann@eas.test:nope").toString("base64")}` });
    expect(bad.status).toBe(401);
  });

  it("provisions without a device policy", async () => {
    const r = await call("Provision", el("Provision:Provision", [el("Provision:Policies", [el("Provision:Policy", [el("Provision:PolicyType", "MS-EAS-Provisioning-WBXML")])])]));
    const policy = child(child(r.doc, "Provision:Policies"), "Provision:Policy");
    expect(textOf(r.doc, "Provision:Status")).toBe("1");
    expect(textOf(policy, "Provision:PolicyKey")).toMatch(/^\d+$/);
    expect(child(child(policy, "Provision:Data"), "Provision:EASProvisionDoc")).toBeTruthy();
  });

  it("lists folders, then only what changed", async () => {
    const r = await call("FolderSync", el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]));
    expect(textOf(r.doc, "FolderHierarchy:Status")).toBe("1");
    keys.folders = textOf(r.doc, "FolderHierarchy:SyncKey")!;
    folders = kids(child(r.doc, "FolderHierarchy:Changes"), "FolderHierarchy:Add").map((a) => ({ id: textOf(a, "FolderHierarchy:ServerId")!, name: textOf(a, "FolderHierarchy:DisplayName")!, type: Number(textOf(a, "FolderHierarchy:Type")) }));
    expect(folders.map((f) => f.type)).toEqual(expect.arrayContaining([2, 3, 4, 5, 9]));
    expect(folders.find((f) => f.type === 2)!.name).toBe("Inbox");
    const again = await call("FolderSync", el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", keys.folders)]));
    expect(textOf(child(again.doc, "FolderHierarchy:Changes"), "FolderHierarchy:Count")).toBe("0");
    const stale = await call("FolderSync", el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "999")]));
    expect(textOf(stale.doc, "FolderHierarchy:Status")).toBe("9");
    // A folder made on the phone isn't sent back to it.
    const made = await call("FolderCreate", el("FolderHierarchy:FolderCreate", [el("FolderHierarchy:SyncKey", keys.folders), el("FolderHierarchy:ParentId", "0"), el("FolderHierarchy:DisplayName", "Receipts"), el("FolderHierarchy:Type", 12)]));
    expect(textOf(made.doc, "FolderHierarchy:Status")).toBe("1");
    keys.folders = textOf(made.doc, "FolderHierarchy:SyncKey")!;
    const after = await call("FolderSync", el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", keys.folders)]));
    expect(textOf(child(after.doc, "FolderHierarchy:Changes"), "FolderHierarchy:Count")).toBe("0");
  });

  it("syncs mail both ways", async () => {
    const inbox = folderId(2);
    const first = await sync(inbox);
    expect(textOf(first, "AirSync:SyncKey")).toBe("1");
    expect(child(first, "AirSync:Commands")).toBeUndefined();
    const items = await sync(inbox);
    const [add] = commandsOf(items, "AirSync:Add");
    const data = child(add, "AirSync:ApplicationData");
    expect(textOf(data, "Email:Subject")).toBe("Lunch plans");
    expect(textOf(data, "Email:Read")).toBe("0");
    expect(textOf(child(data, "AirSyncBase:Body"), "AirSyncBase:Data")).toMatch(/Pizza at noon\?/);
    const id = textOf(add, "AirSync:ServerId")!;

    // The phone marks it read: the server takes it and doesn't send the change back.
    const changed = await sync(inbox, [el("AirSync:Change", [el("AirSync:ServerId", id), el("AirSync:ApplicationData", [el("Email:Read", 1)])])]);
    expect(child(changed, "AirSync:Commands")).toBeUndefined();
    expect((await getDb().query.messages.findFirst({ where: eq(schema.messages.id, id) }))!.isRead).toBe(true);

    // New mail arrives; the estimate and the next sync see it.
    await deliver("Second one");
    const est = await call("GetItemEstimate", el("GetItemEstimate:GetItemEstimate", [el("GetItemEstimate:Collections", [el("GetItemEstimate:Collection", [el("AirSync:SyncKey", keys[inbox]!), el("GetItemEstimate:CollectionId", inbox)])])]));
    expect(textOf(child(child(est.doc, "GetItemEstimate:Response"), "GetItemEstimate:Collection"), "GetItemEstimate:Estimate")).toBe("1");
    const keyBefore = keys[inbox]!;
    const next = await sync(inbox);
    expect(commandsOf(next, "AirSync:Add").map((a) => textOf(child(a, "AirSync:ApplicationData"), "Email:Subject"))).toEqual(["Second one"]);
    // The same request again (the phone never got the answer) gives the same items.
    keys[inbox] = keyBefore;
    expect(commandsOf(await sync(inbox), "AirSync:Add")).toHaveLength(1);

    // Deleted on the phone: moved to Deleted Items.
    await sync(inbox, [el("AirSync:Delete", [el("AirSync:ServerId", id)])]);
    const row = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, id) });
    expect(row!.folderId).toBe(folderId(4));
  });

  it("moves mail and fetches attachments' messages", async () => {
    const inbox = folderId(2);
    const [msg] = await getDb().select().from(schema.messages).where(eq(schema.messages.folderId, inbox));
    const receipts = folders.length ? (await call("FolderSync", el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]))) : null;
    const target = kids(child(receipts!.doc, "FolderHierarchy:Changes"), "FolderHierarchy:Add").find((a) => textOf(a, "FolderHierarchy:DisplayName") === "Receipts")!;
    const r = await call("MoveItems", el("Move:MoveItems", [el("Move:Move", [el("Move:SrcMsgId", msg!.id), el("Move:SrcFldId", inbox), el("Move:DstFldId", textOf(target, "FolderHierarchy:ServerId")!)])]));
    expect(textOf(child(r.doc, "Move:Response"), "Move:Status")).toBe("3");
    const f = await call("ItemOperations", el("ItemOperations:ItemOperations", [el("ItemOperations:Fetch", [el("ItemOperations:Store", "Mailbox"), el("AirSync:CollectionId", textOf(target, "FolderHierarchy:ServerId")!), el("AirSync:ServerId", msg!.id)])]));
    const fetched = child(child(f.doc, "ItemOperations:Response"), "ItemOperations:Fetch");
    expect(textOf(fetched, "ItemOperations:Status")).toBe("1");
    expect(textOf(child(fetched, "ItemOperations:Properties"), "Email:Subject")).toBe("Second one");
  });

  it("syncs contacts and calendar events", async () => {
    const contacts = folderId(9);
    await sync(contacts);
    const added = await sync(contacts, [el("AirSync:Add", [el("AirSync:ClientId", "c1"), el("AirSync:ApplicationData", [
      el("Contacts:FirstName", "Carol"), el("Contacts:LastName", "Diaz"), el("Contacts:Email1Address", "\"Carol Diaz\" <carol@far.example>"), el("Contacts:MobilePhoneNumber", "+1 555 0100"),
    ])])]);
    const resp = child(child(added, "AirSync:Responses"), "AirSync:Add");
    expect(textOf(resp, "AirSync:Status")).toBe("1");
    const c = await getDb().query.contacts.findFirst({ where: eq(schema.contacts.id, textOf(resp, "AirSync:ServerId")!) });
    expect(c).toMatchObject({ displayName: "Carol Diaz", emails: ["carol@far.example"], phones: ["+1 555 0100"] });
    expect(child(added, "AirSync:Commands")).toBeUndefined();

    const cal = folderId(8);
    await sync(cal);
    const ev = await sync(cal, [el("AirSync:Add", [el("AirSync:ClientId", "e1"), el("AirSync:ApplicationData", [
      el("Calendar:Subject", "Dentist"), el("Calendar:StartTime", "20300105T150000Z"), el("Calendar:EndTime", "20300105T160000Z"), el("Calendar:BusyStatus", 2),
      el("Calendar:Recurrence", [el("Calendar:Type", 1), el("Calendar:Interval", 2), el("Calendar:DayOfWeek", 2 | 8), el("Calendar:Occurrences", 4)]),
    ])])]);
    const evId = textOf(child(child(ev, "AirSync:Responses"), "AirSync:Add"), "AirSync:ServerId")!;
    const row = await getDb().query.events.findFirst({ where: eq(schema.events.id, evId) });
    expect(row).toMatchObject({ title: "Dentist" });
    expect(row!.startsAt.toISOString()).toBe("2030-01-05T15:00:00.000Z");
    expect(row!.rrule).toMatch(/FREQ=WEEKLY/);
    expect(row!.rrule).toMatch(/BYDAY=MO,WE/);
    // Changed on the web: the phone gets it.
    await getDb().update(schema.events).set({ title: "Dentist (moved)", updatedAt: new Date(Date.now() + 1000) }).where(eq(schema.events.id, evId));
    const next = await sync(cal);
    expect(textOf(child(commandsOf(next, "AirSync:Change")[0], "AirSync:ApplicationData"), "Calendar:Subject")).toBe("Dentist (moved)");
  });

  it("pings: answers at once when something changed, else waits", async () => {
    setPingTiming({ min: 1, pollMs: 50 });
    const inbox = folderId(2);
    await sync(inbox);
    const ping = (hb: number) => call("Ping", el("Ping:Ping", [el("Ping:HeartbeatInterval", hb), el("Ping:Folders", [el("Ping:Folder", [el("Ping:Id", inbox), el("Ping:Class", "Email")])])]));
    const quiet = await ping(1);
    expect(textOf(quiet.doc, "Ping:Status")).toBe("1");
    const waiting = ping(5);
    await new Promise((r) => setTimeout(r, 100));
    await deliver("Ping me");
    const woke = await waiting;
    expect(textOf(woke.doc, "Ping:Status")).toBe("2");
    expect(textOf(child(woke.doc, "Ping:Folders"), "Ping:Folder")).toBe(inbox);
    const tooShort = await call("Ping", el("Ping:Ping", [el("Ping:HeartbeatInterval", 0.5), el("Ping:Folders", [el("Ping:Folder", [el("Ping:Id", inbox), el("Ping:Class", "Email")])])]));
    expect(textOf(tooShort.doc, "Ping:Status")).toBe("5");
  });

  it("sends mail, and replies with the original quoted", async () => {
    const mime = Buffer.from("From: ann@eas.test\r\nTo: Carol <carol@far.example>\r\nSubject: From my phone\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nSent on the go.\r\n");
    const sent = await call("SendMail", el("ComposeMail:SendMail", [el("ComposeMail:ClientId", "s1"), el("ComposeMail:SaveInSentItems"), el("ComposeMail:Mime", mime)]));
    expect(sent.status).toBe(200);
    expect(sent.body).toBeUndefined();
    const [orig] = await getDb().select().from(schema.messages).where(eq(schema.messages.subject, "Ping me"));
    const reply = Buffer.from("From: ann@eas.test\r\nTo: bob@far.example\r\nSubject: Re: Ping me\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nGot it.\r\n");
    const r = await call("SmartReply", el("ComposeMail:SmartReply", [el("ComposeMail:ClientId", "s2"), el("ComposeMail:Source", [el("ComposeMail:ItemId", orig!.id), el("ComposeMail:FolderId", folderId(2))]), el("ComposeMail:Mime", reply)]));
    expect(r.status).toBe(200);
    expect(r.body).toBeUndefined();
    await drainJobs();
    expect(wire.find((w) => /Subject: From my phone/.test(w))).toMatch(/Sent on the go\./);
    const out = wire.find((w) => /Subject: Re: Ping me/.test(w))!;
    expect(out).toMatch(/In-Reply-To: <Pingme@far\.example>/);
    expect(out).toMatch(/> Hello there\./);
    expect((await getDb().query.messages.findFirst({ where: eq(schema.messages.id, orig!.id) }))!.isAnswered).toBe(true);
  });

  it("answers Settings and the address book search", async () => {
    const s = await call("Settings", el("Settings:Settings", [el("Settings:UserInformation", [el("Settings:Get")]), el("Settings:Oof", [el("Settings:Get", [el("Settings:BodyType", "Text")])])]));
    const acct = child(child(child(child(s.doc, "Settings:UserInformation"), "Settings:Get"), "Settings:Accounts"), "Settings:Account");
    expect(textOf(child(acct, "Settings:EmailAddresses"), "Settings:PrimarySmtpAddress")).toBe("ann@eas.test");
    expect(textOf(child(child(s.doc, "Settings:Oof"), "Settings:Get"), "Settings:OofState")).toBe("0");
    const g = await call("Search", el("Search:Search", [el("Search:Store", [el("Search:Name", "GAL"), el("Search:Query", "ann"), el("Search:Options", [el("Search:Range", "0-9")])])]));
    const store = child(child(g.doc, "Search:Response"), "Search:Store");
    expect(textOf(child(child(store, "Search:Result"), "Search:Properties"), "GAL:EmailAddress")).toBe("ann@eas.test");
  });
});
