import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ImapFlow } from "imapflow";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { createImapServer } from "@/server/access/imap";
import { pruneVanished, vanishedSince } from "@/server/access/imap-store";
import { ingestRaw } from "@/server/mail/ingest";
import { applyAction } from "@/server/mail/mailbox-service";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let mailboxId = "", userId = "", inboxId = "", port = 0;
let server: ReturnType<typeof createImapServer>;
const raw = (n: number) => `From: x@far.example\r\nTo: ann@qr.test\r\nSubject: Message ${n}\r\nMessage-ID: <qr${n}@far>\r\nDate: Mon, 6 Jan 2025 10:00:00 +0000\r\n\r\nhello ${n}\r\n`;
const deliver = (n: number) => ingestRaw(Buffer.from(raw(n)), { mailFrom: "x@far.example", rcptTo: ["ann@qr.test"] }, { authenticator: async () => ({}) });
const msg = async (subject: string) => (await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)) }))!;

/** Raw protocol session: logs in, sends each command and collects everything up to its tagged reply. */
async function rawSession(commands: string[]): Promise<string[]> {
  const sock = net.connect(port, "127.0.0.1");
  let buf = "";
  sock.on("data", (d) => (buf += d.toString("utf8")));
  const until = (tag: string) => new Promise<string>((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => { const m = new RegExp(`(^|\\r\\n)${tag} (OK|NO|BAD)[^\\r\\n]*\\r\\n`).exec(buf); if (m) { const out = buf; buf = ""; resolve(out); } else if (Date.now() - t0 > 20000) reject(new Error(`timeout: ${buf}`)); else setTimeout(tick, 10); };
    tick();
  });
  // Wait for the greeting itself (a fixed pause is too short when the machine is busy).
  await new Promise<void>((resolve) => { const t = () => (buf.includes("\n") ? resolve() : setTimeout(t, 10)); t(); });
  buf = "";
  const out: string[] = [];
  const all = [`a0 LOGIN "ann@qr.test" "${PW}"`, ...commands];
  for (let i = 0; i < all.length; i++) { sock.write(`${all[i]!.startsWith("a0 ") ? "" : `t${i} `}${all[i]}\r\n`); out.push(await until(i === 0 ? "a0" : `t${i}`)); }
  sock.end();
  return out.slice(1);
}
const state = (sel: string) => ({ uidValidity: Number(/\[UIDVALIDITY (\d+)\]/.exec(sel)![1]), highest: Number(/\[HIGHESTMODSEQ (\d+)\]/.exec(sel)![1]) });

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Qr", domain: "qr.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  inboxId = (await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, mailboxId), eq(schema.folders.kind, "inbox")) }))!.id;
  for (const n of [1, 2, 3, 4, 5]) await deliver(n);
  server = createImapServer({ allowPlaintext: true, maxMessageBytes: 10 * 1024 * 1024 });
  port = await new Promise<number>((res) => server.listen(0, "127.0.0.1", () => res((server.address() as net.AddressInfo).port)));
});
afterAll(async () => { await new Promise<void>((r) => server?.close(() => r())); });

describe("QRESYNC", () => {
  it("is advertised and turned on with ENABLE; SELECT (QRESYNC …) needs it first", async () => {
    const [cap, enabled] = await rawSession(["CAPABILITY", "ENABLE CONDSTORE QRESYNC"]);
    expect(cap).toMatch(/\* CAPABILITY [^\r]* QRESYNC/);
    expect(enabled).toContain("* ENABLED CONDSTORE QRESYNC");
    const [early] = await rawSession(["SELECT INBOX (QRESYNC (1 1))"]);
    expect(early).toMatch(/t1 BAD ENABLE QRESYNC first/);
  });

  it("SELECT with QRESYNC reports what vanished and what changed since the client's mod-sequence", async () => {
    const [sel] = await rawSession(["SELECT INBOX"]);
    const { uidValidity, highest } = state(sel!);
    const uid1 = (await msg("Message 1")).imapUid!, uid2 = (await msg("Message 2")).imapUid!;
    // Changes made in the web app while the mail app was away: one moved to Trash, one flagged.
    await applyAction(mailboxId, [(await msg("Message 1")).id], { op: "trash" }, { userId });
    await applyAction(mailboxId, [(await msg("Message 2")).id], { op: "flag", flag: "important" }, { userId });
    const [, resync] = await rawSession(["ENABLE QRESYNC", `SELECT INBOX (QRESYNC (${uidValidity} ${highest} 1:*))`]);
    expect(resync).toContain(`* VANISHED (EARLIER) ${uid1}\r\n`);
    expect(resync).toMatch(new RegExp(`\\* 1 FETCH \\(UID ${uid2} FLAGS \\([^)]*\\\\Flagged[^)]*\\) MODSEQ \\(\\d+\\)\\)`));
    expect([...resync!.matchAll(/\* \d+ FETCH/g)]).toHaveLength(1); // unchanged messages aren't listed
    expect(resync).toMatch(/\* 4 EXISTS/);
    // known-uids limits the report to UIDs the client has.
    const [, limited] = await rawSession(["ENABLE QRESYNC", `SELECT INBOX (QRESYNC (${uidValidity} ${highest} ${uid2}:*))`]);
    expect(limited).not.toContain("VANISHED");
    // A different UIDVALIDITY means the client has to start over: nothing incremental is sent.
    const [, stale] = await rawSession(["ENABLE QRESYNC", `SELECT INBOX (QRESYNC (${uidValidity + 1} ${highest}))`]);
    expect(stale).not.toMatch(/VANISHED|FETCH/);
    // seq-match-data is accepted.
    const [, withMatch] = await rawSession(["ENABLE QRESYNC", `EXAMINE INBOX (QRESYNC (${uidValidity} ${highest} 1:* (1:2 ${uid1}:${uid2})))`]);
    expect(withMatch).toContain(`* VANISHED (EARLIER) ${uid1}\r\n`);
    expect(withMatch).toMatch(/OK \[READ-ONLY\] EXAMINE completed/);
  });

  it("UID FETCH (CHANGEDSINCE n VANISHED) adds the vanished UIDs in the requested set", async () => {
    const [sel] = await rawSession(["SELECT INBOX"]);
    const { highest } = state(sel!);
    const uid3 = (await msg("Message 3")).imapUid!;
    // Permanently deleting mail (not a move) is logged too.
    await getDb().delete(schema.messages).where(eq(schema.messages.id, (await msg("Message 3")).id));
    const [, , fetched] = await rawSession(["ENABLE QRESYNC", "SELECT INBOX", `UID FETCH 1:* (FLAGS) (CHANGEDSINCE ${highest} VANISHED)`]);
    expect(fetched).toContain(`* VANISHED (EARLIER) ${uid3}\r\n`);
    const [, , outside] = await rawSession(["ENABLE QRESYNC", "SELECT INBOX", `UID FETCH ${uid3 + 1}:* (FLAGS) (CHANGEDSINCE ${highest} VANISHED)`]);
    expect(outside).not.toContain("VANISHED");
    const [notUid] = await rawSession([`SELECT INBOX`, `FETCH 1:* (FLAGS) (CHANGEDSINCE ${highest} VANISHED)`]).then((r) => r.slice(1));
    expect(notUid).toMatch(/BAD VANISHED needs UID FETCH/);
  });

  it("with QRESYNC on, expunges are reported as VANISHED, and switching folders sends CLOSED", async () => {
    const uid4 = (await msg("Message 4")).imapUid!;
    const [, , , expunged, other] = await rawSession(["ENABLE QRESYNC", "SELECT INBOX", `UID STORE ${uid4} +FLAGS.SILENT (\\Deleted)`, "EXPUNGE", "SELECT Sent"]);
    expect(expunged).toContain(`* VANISHED ${uid4}\r\n`);
    expect(expunged).not.toMatch(/\* \d+ EXPUNGE/);
    expect(other).toContain("* OK [CLOSED]");
    // Without QRESYNC the classic EXPUNGE response is kept.
    await deliver(6);
    const uid6 = (await msg("Message 6")).imapUid!;
    const [, , classic] = await rawSession(["SELECT INBOX", `UID STORE ${uid6} +FLAGS.SILENT (\\Deleted)`, "EXPUNGE"]);
    expect(classic).toMatch(/\* \d+ EXPUNGE/);
  });

  it("falls back to every missing UID when the client is older than the log, and prunes old entries", async () => {
    const present = (await getDb().select({ uid: schema.messages.imapUid }).from(schema.messages).where(eq(schema.messages.folderId, inboxId))).map((r) => r.uid!);
    expect(present.length).toBeGreaterThan(0);
    await getDb().execute(sql`update imap_vanished set created_at = now() - interval '100 days' where folder_id = ${inboxId}`);
    await pruneVanished();
    const left = await getDb().select().from(schema.imapVanished).where(eq(schema.imapVanished.folderId, inboxId));
    expect(left).toHaveLength(0);
    const floor = (await getDb().query.folders.findFirst({ where: eq(schema.folders.id, inboxId) }))!.vanishedFloor;
    expect(floor).toBeGreaterThan(0);
    // Every UID below UIDNEXT that isn't in the folder (UIDs 1, 3, 4, 6 are gone; 2 and 5 remain).
    expect(await vanishedSince(inboxId, 1, null)).toBe("1,3:4,6");
    expect(await vanishedSince(inboxId, 1, [[3, 3], [6, 9]])).toBe("3,6");
    expect(await vanishedSince(inboxId, floor, null)).toBe("");
  });

  it("works with a real client library that turns QRESYNC on", async () => {
    const c = new ImapFlow({ host: "127.0.0.1", port, secure: false, doSTARTTLS: false, auth: { user: "ann@qr.test", pass: PW }, logger: false, disableAutoIdle: true, qresync: true } as ConstructorParameters<typeof ImapFlow>[0]);
    await c.connect();
    try {
      expect(c.enabled.has("QRESYNC")).toBe(true);
      const box = await c.mailboxOpen("INBOX");
      expect(box.exists).toBe(2);
      const uids = [];
      for await (const m of c.fetch("1:*", { uid: true, flags: true })) uids.push(m.uid);
      expect(uids).toHaveLength(2);
    } finally { await c.logout().catch(() => c.close()); }
  });
});
