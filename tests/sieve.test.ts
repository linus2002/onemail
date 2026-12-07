import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { and, eq, isNull } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { compileSieve, deleteScript, listScripts, putScript, setActive } from "@/server/mail/sieve";
import { createManageSieveServer } from "@/server/access/managesieve";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

const SCRIPT = `require ["fileinto", "imap4flags"];
# rule:[Reports from the team]
if allof (address :domain "from" "sv.test", header :contains "subject" "report") {
  fileinto "Work/Reports";
  addflag "\\\\Seen";
  stop;
}
# rule:[Newsletters]
if anyof (header :matches "subject" "*newsletter*", address :is "from" ["news@shop.example", "deals@shop.example"]) {
  fileinto "Junk";
}
if not header :contains "to" "ann@sv.test" { redirect "archive@sv.test"; }
`;

let userId: string, mailboxId: string;
beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Sv", domain: "sv.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
});

describe("Sieve translation", () => {
  it("turns supported Sieve into filter rules, named from rule comments", () => {
    const rules = compileSieve(SCRIPT);
    expect(rules.map((r) => r.name)).toEqual(["Reports from the team", "Newsletters", "Sieve rule 3"]);
    expect(rules[0]).toMatchObject({ match: "all", stop: true, conditions: [{ field: "sender_domain", op: "is", value: "sv.test" }, { field: "subject", op: "contains", value: "report" }],
      actions: [{ type: "fileinto", folder: "Work/Reports" }, { type: "mark_read" }] });
    expect(rules[1]).toMatchObject({ match: "any", actions: [{ type: "spam" }], conditions: [{ field: "subject", op: "contains", value: "newsletter" }, { field: "from", op: "is", value: "news@shop.example" }, { field: "from", op: "is", value: "deals@shop.example" }] });
    expect(rules[2]).toMatchObject({ conditions: [{ field: "to", op: "not_contains", value: "ann@sv.test" }], actions: [{ type: "forward", to: "archive@sv.test" }] });
  });

  it("refuses what it can't do faithfully, saying where", () => {
    expect(() => compileSieve('if header :is "subject" "a" { keep; } elsif true { discard; }')).toThrow(/elsif isn't supported/);
    expect(() => compileSieve('require "vacation";')).toThrow(/"vacation" extension isn't supported/);
    expect(() => compileSieve('require "fileinto";\nif header :contains "list-id" "x" { discard; }')).toThrow(/line 2: the "list-id" header isn't supported/);
    expect(() => compileSieve('if size :over 1M { discard; }')).toThrow(/"size" test isn't supported/);
    expect(() => compileSieve('if header :is "subject" "x" { reject "no"; }')).toThrow(/reject isn't supported/);
    expect(() => compileSieve('if header :is "subject" "x" { discard; ')).toThrow(/expected "}"/);
  });
});

describe("scripts become filters", () => {
  it("an active script's rules run, in a folder it creates; switching off removes them, web filters stay", async () => {
    const [web] = await getDb().insert(schema.filters).values({ mailboxId, direction: "incoming", name: "Mine", match: "always", conditions: [], actions: [{ type: "flag", flag: "info" }] }).returning();
    await putScript(mailboxId, "roundcube", SCRIPT);
    expect(await getDb().select().from(schema.filters).where(eq(schema.filters.mailboxId, mailboxId))).toHaveLength(1);
    await setActive(mailboxId, "roundcube");
    const made = await getDb().select().from(schema.filters).where(and(eq(schema.filters.mailboxId, mailboxId), eq(schema.filters.sieveScriptId, (await listScripts(mailboxId)).length ? (await getDb().query.sieveScripts.findFirst())!.id : "")));
    // "anyof … fileinto Junk" becomes one filter per alternative (Spam isn't allowed with "any" conditions).
    expect(made.map((f) => f.name)).toEqual(["Reports from the team", "Newsletters (1)", "Newsletters (2)", "Newsletters (3)", "Sieve rule 3"]);
    expect(made.every((f) => f.position > web!.position)).toBe(true);
    const work = (await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), isNull(schema.folders.parentId), eq(schema.folders.name, "Work")) }))!;
    const reports = (await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.parentId, work.id)) }))!;
    expect(reports.name).toBe("Reports");

    await ingestRaw(Buffer.from("From: bob@sv.test\r\nTo: ann@sv.test\r\nSubject: Weekly report\r\nMessage-ID: <sv1@sv.test>\r\n\r\nx\r\n"), { mailFrom: "bob@sv.test", rcptTo: ["ann@sv.test"] }, { trustedLocal: true });
    const msg = (await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Weekly report") }))!;
    expect(msg).toMatchObject({ folderId: reports.id, isRead: true });

    await expect(deleteScript(mailboxId, "roundcube")).rejects.toThrow(/active script can't be deleted/);
    await setActive(mailboxId, "");
    const left = await getDb().select().from(schema.filters).where(eq(schema.filters.mailboxId, mailboxId));
    expect(left.map((f) => f.name)).toEqual(["Mine"]);
    await deleteScript(mailboxId, "roundcube");
  });
});

describe("ManageSieve", () => {
  let server: net.Server, port = 0;
  beforeAll(async () => {
    server = createManageSieveServer({ allowPlaintext: true, hostname: "mx.test" });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  /** Sends one command and collects the response up to its OK / NO / BYE line. */
  function client() {
    const s = net.connect(port, "127.0.0.1");
    let buf = "";
    const waiters: (() => void)[] = [];
    s.on("data", (d) => { buf += d.toString(); waiters.splice(0).forEach((w) => w()); });
    const until = () => new Promise<string>((resolve) => {
      const check = () => { const m = /(^|\r\n)(OK|NO|BYE)\b[^\r\n]*\r\n/.exec(buf); if (m) { const out = buf.slice(0, m.index + m[0].length); buf = buf.slice(m.index + m[0].length); resolve(out); } else waiters.push(check); };
      check();
    });
    return { send: (line: string) => { s.write(line); return until(); }, greeting: until, close: () => s.destroy() };
  }

  it("signs in, stores, activates, lists, returns and checks scripts", async () => {
    const c = client();
    try {
    expect(await c.greeting()).toMatch(/"SIEVE" "fileinto imap4flags"[\s\S]*OK/);
    expect(await c.send(`AUTHENTICATE "PLAIN" "${Buffer.from("\0ann@sv.test\0wrong").toString("base64")}"\r\n`)).toMatch(/^NO/);
    expect(await c.send(`AUTHENTICATE "PLAIN" "${Buffer.from("\0ann@sv.test\0a-very-strong-password").toString("base64")}"\r\n`)).toMatch(/^OK/);
    const script = 'require "fileinto";\r\nif header :contains "subject" "invoice" { fileinto "Bills"; }\r\n';
    expect(await c.send(`PUTSCRIPT "phone" {${Buffer.byteLength(script)}+}\r\n${script}\r\n`)).toMatch(/^OK/);
    expect(await c.send('SETACTIVE "phone"\r\n')).toMatch(/^OK/);
    expect(await c.send("LISTSCRIPTS\r\n")).toMatch(/"phone" ACTIVE\r\nOK/);
    expect(await c.send('GETSCRIPT "phone"\r\n')).toContain(script);
    const bad = 'if body :contains "x" { discard; }';
    expect(await c.send(`CHECKSCRIPT {${bad.length}+}\r\n${bad}\r\n`)).toMatch(/^NO "line 1: the \\"body\\" test isn't supported"/);
    expect(await c.send('DELETESCRIPT "phone"\r\n')).toMatch(/^NO \(ACTIVE\)/);
    expect(await getDb().query.filters.findFirst({ where: eq(schema.filters.name, "Sieve rule 1") })).toBeTruthy();
    expect(await c.send("LOGOUT\r\n")).toMatch(/^OK/);
    } finally { c.close(); }
  });
});
