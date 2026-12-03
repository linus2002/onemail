import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { createImapServer } from "@/server/access/imap";
import { keywordOf, tagNameOf } from "@/server/access/imap-store";
import { ingestRaw } from "@/server/mail/ingest";
import { applyAction, createTag } from "@/server/mail/mailbox-service";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let mailboxId = "", userId = "", port = 0;
let server: ReturnType<typeof createImapServer>;
const raw = (n: number) => `From: x@far.example\r\nTo: ann@kw.test\r\nSubject: Message ${n}\r\nMessage-ID: <kw${n}@far>\r\nDate: Mon, 6 Jan 2025 10:00:00 +0000\r\n\r\nhello ${n}\r\n`;
const imap = () => new ImapFlow({ host: "127.0.0.1", port, secure: false, doSTARTTLS: false, auth: { user: "ann@kw.test", pass: PW }, logger: false, disableAutoIdle: true } as ConstructorParameters<typeof ImapFlow>[0]);
async function withImap<T>(fn: (c: ImapFlow) => Promise<T>) { const c = imap(); await c.connect(); try { return await fn(c); } finally { await c.logout().catch(() => c.close()); } }
const msgId = async (subject: string) => (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) }))!.id;
const tagsOf = async (subject: string) => (await getDb().select({ name: schema.tags.name }).from(schema.messageTags).innerJoin(schema.tags, eq(schema.tags.id, schema.messageTags.tagId))
  .where(eq(schema.messageTags.messageId, await msgId(subject)))).map((t) => t.name).sort();

/** Raw protocol, for commands imapflow doesn't expose (STORE UNCHANGEDSINCE, SEARCH MODSEQ). */
async function rawSession(commands: string[]): Promise<string[]> {
  const sock = net.connect(port, "127.0.0.1");
  let buf = "";
  sock.on("data", (d) => (buf += d.toString("utf8")));
  const until = (tag: string) => new Promise<string>((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => { const m = new RegExp(`(^|\\r\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r\\n`).exec(buf); if (m) { const out = buf; buf = ""; resolve(out); } else if (Date.now() - t0 > 5000) reject(new Error(`timeout: ${buf}`)); else setTimeout(tick, 10); };
    tick();
  });
  await new Promise((r) => setTimeout(r, 50));
  buf = "";
  const out: string[] = [];
  const all = [`a0 LOGIN "ann@kw.test" "${PW}"`, ...commands];
  for (let i = 0; i < all.length; i++) { sock.write(`${all[i]!.startsWith("a0 ") ? "" : `t${i} `}${all[i]}\r\n`); out.push(await until(i === 0 ? "a0" : `t${i}`)); }
  sock.end();
  return out.slice(1);
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Kw", domain: "kw.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  for (const n of [1, 2, 3]) await ingestRaw(Buffer.from(raw(n)), { mailFrom: "x@far.example", rcptTo: ["ann@kw.test"] }, { authenticator: async () => ({}) });
  server = createImapServer({ allowPlaintext: true, maxMessageBytes: 10 * 1024 * 1024 });
  port = await new Promise<number>((res) => server.listen(0, "127.0.0.1", () => res((server.address() as net.AddressInfo).port)));
});
afterAll(async () => { await new Promise<void>((r) => server.close(() => r())); });

describe("tags as IMAP keywords", () => {
  it("names keywords safely and back", () => {
    expect(keywordOf("Client Work")).toBe("Client_Work");
    expect(tagNameOf("Client_Work")).toBe("Client Work");
    expect(keywordOf('A (b) "c"')).toBe("A_b_c");
    expect(tagNameOf(keywordOf("Café"))).toBe("Café"); // modified UTF-7 round trip
  });

  it("shows Relaymail tags as keywords, and keywords set in a mail app become tags", async () => {
    const t = await createTag(mailboxId, { name: "Client Work", color: "#2563eb" });
    await applyAction(mailboxId, [await msgId("Message 1")], { op: "tag_add", tagId: t.id }, { userId });
    await withImap(async (c) => {
      const box = await c.mailboxOpen("INBOX");
      expect([...box.flags]).toEqual(expect.arrayContaining(["Client_Work", "$Forwarded"]));
      expect([...(box.permanentFlags ?? [])]).toContain("\\*");
      const m1 = await c.fetchOne("1", { flags: true, uid: true });
      expect([...(m1 as { flags: Set<string> }).flags]).toContain("Client_Work");
      await c.messageFlagsAdd("2", ["Receipts", "$Forwarded", "$MDNSent"]);
      await c.messageFlagsRemove("1", ["Client_Work"]);
      const hits = await c.search({ keyword: "Receipts" });
      expect(hits).toEqual([2]);
    });
    expect(await tagsOf("Message 2")).toEqual(["Receipts"]); // $Forwarded is a state, $MDNSent isn't stored
    expect((await getDb().query.messages.findFirst({ where: eq(schema.messages.id, await msgId("Message 2")) }))!.isForwarded).toBe(true);
    expect(await tagsOf("Message 1")).toEqual([]);
    expect((await getDb().query.tags.findFirst({ where: and(eq(schema.tags.mailboxId, mailboxId), eq(schema.tags.name, "Receipts")) }))).toBeTruthy();
  });

  it("replaces a message's tags with FLAGS (set)", async () => {
    await withImap(async (c) => {
      await c.mailboxOpen("INBOX");
      await c.messageFlagsSet("3", ["\\Seen", "Alpha", "Beta"]);
    });
    expect(await tagsOf("Message 3")).toEqual(["Alpha", "Beta"]);
  });
});

describe("CONDSTORE", () => {
  it("advertises CONDSTORE and reports HIGHESTMODSEQ and per-message MODSEQ", async () => {
    await withImap(async (c) => {
      expect(c.capabilities.has("CONDSTORE")).toBe(true);
      const box = await c.mailboxOpen("INBOX");
      expect(Number(box.highestModseq)).toBeGreaterThan(0);
      const msgs = [];
      for await (const m of c.fetch("1:*", { uid: true, flags: true, modseq: true } as never)) msgs.push(m as { uid: number; modseq: bigint });
      expect(msgs.every((m) => Number(m.modseq) > 0)).toBe(true);
      expect(Math.max(...msgs.map((m) => Number(m.modseq)))).toBeLessThanOrEqual(Number(box.highestModseq));
    });
  });

  it("FETCH CHANGEDSINCE returns only what changed, including changes made in the web app", async () => {
    const before = await withImap(async (c) => Number((await c.mailboxOpen("INBOX")).highestModseq));
    await applyAction(mailboxId, [await msgId("Message 1")], { op: "flag", flag: "important" }, { userId });
    await withImap(async (c) => {
      const box = await c.mailboxOpen("INBOX");
      expect(Number(box.highestModseq)).toBeGreaterThan(before);
      const changed = [];
      for await (const m of c.fetch("1:*", { uid: true, flags: true }, { changedSince: BigInt(before) } as never)) changed.push(m as { seq: number; flags: Set<string> });
      expect(changed.map((m) => m.seq)).toEqual([1]);
      expect([...changed[0]!.flags]).toContain("\\Flagged");
    });
  });

  it("tag changes and deletions move HIGHESTMODSEQ forward", async () => {
    const h1 = await withImap(async (c) => Number((await c.mailboxOpen("INBOX")).highestModseq));
    const t = await createTag(mailboxId, { name: "Later", color: "#16a34a" });
    await applyAction(mailboxId, [await msgId("Message 2")], { op: "tag_add", tagId: t.id }, { userId });
    const h2 = await withImap(async (c) => Number((await c.mailboxOpen("INBOX")).highestModseq));
    expect(h2).toBeGreaterThan(h1);
    await applyAction(mailboxId, [await msgId("Message 3")], { op: "trash" }, { userId });
    const h3 = await withImap(async (c) => Number((await c.mailboxOpen("INBOX")).highestModseq));
    expect(h3).toBeGreaterThan(h2);
  });

  it("STORE UNCHANGEDSINCE refuses to overwrite a newer change, and SEARCH MODSEQ finds changes", async () => {
    const [sel, fetch] = await rawSession(["SELECT INBOX (CONDSTORE)", "FETCH 1:* (UID MODSEQ)"]);
    expect(sel).toMatch(/\[HIGHESTMODSEQ \d+\]/);
    const mods = [...fetch!.matchAll(/\* (\d+) FETCH \(UID (\d+) MODSEQ \((\d+)\)\)/g)].map((m) => ({ seq: Number(m[1]), modseq: Number(m[3]) }));
    expect(mods.length).toBe(2);
    const first = mods[0]!;
    const [, stale] = await rawSession(["SELECT INBOX", `STORE 1 (UNCHANGEDSINCE ${first.modseq - 1}) +FLAGS (\\Seen)`]);
    expect(stale).toMatch(/OK \[MODIFIED 1\]/);
    const [, ok] = await rawSession(["SELECT INBOX", `STORE 1 (UNCHANGEDSINCE ${first.modseq}) +FLAGS (\\Seen)`]);
    expect(ok).toMatch(/\* 1 FETCH \(FLAGS \([^)]*\\Seen[^)]*\) MODSEQ \(\d+\)\)/);
    const [, search] = await rawSession(["SELECT INBOX", `SEARCH MODSEQ ${first.modseq + 1}`]);
    expect(search).toMatch(/\* SEARCH 1( \d+)* \(MODSEQ \d+\)/); // message 1 changed after its old MODSEQ (2 was tagged earlier too)
    const [enabled] = await rawSession(["ENABLE CONDSTORE"]);
    expect(enabled).toContain("* ENABLED CONDSTORE");
  });
});
