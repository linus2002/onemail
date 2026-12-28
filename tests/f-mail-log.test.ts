import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { drainJobs, resetDb, verifyDomains } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { assignRole, createRole, ruleFor } from "@/server/admin/roles";
import { createGroup } from "@/server/admin/groups";
import { mailLogDetail, searchMailLog, mailLogQuery } from "@/server/admin/mail-log";
import { pruneMailLog, recordSmtpRefusal, inboundStatus } from "@/server/mail/mail-log";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const boxes: Record<string, string> = {};
let orgA = "", orgB = "", groupId = "";

// Remote servers: bad@ refuses for good, everyone else accepts.
setTransport({
  async send(_raw, env) {
    const bad = env.to.filter((a) => a.startsWith("bad@"));
    return { accepted: env.to.filter((a) => !bad.includes(a)), rejected: bad.map((address) => ({ address, response: "550 5.1.1 No such user here", permanent: true })) };
  },
});

async function call(who: string, method: string, url: string) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, { method, headers: { cookie: `rm_session=${tokens[who]}`, origin: "http://localhost:3000" } });
  const res = await dispatch(req, url.split("?")[0]!.split("/"));
  return { status: res.status, text: await res.text() };
}
const q = (v: Record<string, unknown> = {}) => mailLogQuery.parse(v);
const raw = (from: string, to: string, subject: string, body = "hello") =>
  Buffer.from(`From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${Math.random().toString(36).slice(2)}@far.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\n${body}\r\n`);
const compose = (from: string, over: Partial<ComposeInput>): ComposeInput => ({
  from, to: "", cc: "", bcc: "", subject: "", html: "<p>secret body text</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});

beforeAll(async () => {
  await resetDb();
  const a = await register({ orgName: "Logs", domain: "logs.test", localPart: "ann", displayName: "Ann", password: PW }, client);
  ids.ann = a.user.id; orgA = a.org.id;
  const b = await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: PW }, client);
  ids.zed = b.user.id; orgB = b.org.id;
  await verifyDomains();
  const sup = await adminContext(ids.ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgA) }))!.id;
  for (const k of ["bo", "cy", "dee"]) {
    const inv = await createInvitation(sup, { displayName: k, localPart: k, domainId, role: "user" });
    ids[k] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  }
  for (const k of Object.keys(ids)) {
    tokens[k] = (await createSession(ids[k]!, client, false)).token;
    boxes[k] = (await listAccessibleMailboxes(ids[k]!))[0]!.id;
  }
  // A members-only group with bo in it; a role for dee that sees only that group's people.
  groupId = (await createGroup(sup, { name: "Team", localPart: "team", domainId, access: "members" }, [boxes.bo!])).id;
  const role = await createRole(sup, { name: "Team reports", permissions: ["reports"], scopeGroupIds: [groupId] });
  await assignRole(sup, ids.dee!, role.id);

  // Incoming: from outside to ann and bo, with the connection and sender checks.
  const auth = async () => ({ spf: "pass", dkim: "pass", dmarc: "pass", dmarcPolicy: "reject" });
  await ingestRaw(raw("carol@far.example", "ann@logs.test", "Invoice 42", "the secret incoming body"), { mailFrom: "bounce@far.example", rcptTo: ["ann@logs.test"], remoteIp: "203.0.113.9", heloHost: "mx.far.example" }, { authenticator: auth });
  await ingestRaw(raw("carol@far.example", "bo@logs.test", "Hello Bo"), { mailFrom: "carol@far.example", rcptTo: ["bo@logs.test"], remoteIp: "203.0.113.9" }, { authenticator: auth });
  // Refused by policy after DATA: an outsider posting to the members-only group.
  await ingestRaw(raw("stranger@far.example", "team@logs.test", "Let me in"), { mailFrom: "stranger@far.example", rcptTo: ["team@logs.test"], remoteIp: "198.51.100.7" }, { authenticator: async () => ({}) });
  // Refused at RCPT: unknown recipient on the hosted domain, and one on nobody's domain (not logged).
  await recordSmtpRefusal({ recipients: ["nobody@logs.test", "x@unhosted.example"], code: 550, reason: "5.1.1 Recipient address rejected: user unknown", stage: "rcpt", mailFrom: "spam@far.example", remoteIp: "192.0.2.1", helo: "spammer" });

  // Outgoing: ann to an accepting and a refusing remote server and to bo (internal); bo to someone outside.
  const annCtx = await requireMailbox(ids.ann!, boxes.ann!, "send");
  await sendMessage(annCtx, compose("ann@logs.test", { to: "ok@remote.example, bad@remote.example, bo@logs.test", subject: "Quarterly numbers" }), { undoSeconds: 0 });
  const boCtx = await requireMailbox(ids.bo!, boxes.bo!, "send");
  await sendMessage(boCtx, compose("bo@logs.test", { to: "partner@remote.example", subject: "From Bo" }), { undoSeconds: 0 });
  await drainJobs();
});

describe("admin mail log", () => {
  it("needs the Reports permission", async () => {
    expect(ruleFor("GET", "admin/mail-log")).toEqual(["reports"]);
    expect(ruleFor("GET", "admin/mail-log/:key")).toEqual(["reports"]);
    expect(ruleFor("GET", "admin/mail-log/export")).toEqual(["reports"]);
    expect((await call("cy", "GET", "admin/mail-log")).status).toBe(403);
    expect((await call("ann", "GET", "admin/mail-log")).status).toBe(200);
  });

  it("lists incoming, outgoing, internal and refused mail of the organization", async () => {
    const { rows } = await searchMailLog(await adminContext(ids.ann!), q({ limit: 200 }));
    const find = (to: string, subject?: string) => rows.find((r) => r.to.toLowerCase() === to && (subject === undefined || r.subject === subject));
    expect(find("ann@logs.test", "Invoice 42")).toMatchObject({ direction: "incoming", status: "delivered", from: "carol@far.example" });
    expect(find("ok@remote.example")).toMatchObject({ direction: "outgoing", status: "delivered", subject: "Quarterly numbers", from: "ann@logs.test" });
    expect(find("bad@remote.example")).toMatchObject({ direction: "outgoing", status: "bounced" });
    expect(find("bo@logs.test", "Quarterly numbers")).toMatchObject({ direction: "internal", status: "delivered" });
    expect(find("team@logs.test")).toMatchObject({ direction: "incoming", status: "rejected" });
    expect(find("nobody@logs.test")).toMatchObject({ direction: "incoming", status: "rejected", from: "spam@far.example" });
    expect(rows.some((r) => r.to === "x@unhosted.example")).toBe(false);
    // Internal mail isn't listed twice (the recipient's copy is local delivery, not incoming mail).
    expect(rows.filter((r) => r.subject === "Quarterly numbers" && r.to.toLowerCase() === "bo@logs.test")).toHaveLength(1);
    // Newest first.
    expect([...rows].sort((x, y) => y.time.localeCompare(x.time)).map((r) => r.time)).toEqual(rows.map((r) => r.time));
  });

  it("keeps each organization's mail to itself", async () => {
    const { rows } = await searchMailLog(await adminContext(ids.zed!), q({ limit: 200 }));
    expect(rows).toEqual([]);
    const own = await searchMailLog(await adminContext(ids.ann!), q({ limit: 200 }));
    for (const r of own.rows) await expect(mailLogDetail(await adminContext(ids.zed!), r.key)).rejects.toThrow(/not found/i);
    expect(orgB).not.toBe(orgA);
  });

  it("filters by sender, recipient, subject, direction, status and dates", async () => {
    const ctx = await adminContext(ids.ann!);
    const s = async (v: Record<string, unknown>) => (await searchMailLog(ctx, q({ limit: 200, ...v }))).rows;
    expect((await s({ sender: "CAROL@far" })).map((r) => r.subject).sort()).toEqual(["Hello Bo", "Invoice 42"]);
    expect((await s({ sender: "bounce@far" })).map((r) => r.subject)).toEqual(["Invoice 42"]); // the envelope sender too
    expect((await s({ recipient: "remote.example" })).map((r) => r.to).sort()).toEqual(["bad@remote.example", "ok@remote.example", "partner@remote.example"]);
    expect((await s({ subject: "quarterly" })).length).toBe(3);
    expect((await s({ direction: "internal" })).map((r) => r.to.toLowerCase())).toEqual(["bo@logs.test"]);
    expect((await s({ status: "bounced" })).map((r) => r.to)).toEqual(["bad@remote.example"]);
    expect((await s({ status: "rejected" })).map((r) => r.to.toLowerCase()).sort()).toEqual(["nobody@logs.test", "team@logs.test"]);
    expect((await s({ direction: "outgoing", status: "rejected" }))).toEqual([]);
    expect(await s({ from: new Date(Date.now() + 3600_000).toISOString() })).toEqual([]);
    expect((await s({ to: new Date(Date.now() - 3600_000).toISOString() }))).toEqual([]);
    // Wildcards are literal.
    expect(await s({ sender: "%" })).toEqual([]);
    expect(() => q({ status: "nope" })).toThrow();
  });

  it("pages with a cursor without losing or repeating rows", async () => {
    const ctx = await adminContext(ids.ann!);
    const all = (await searchMailLog(ctx, q({ limit: 200 }))).rows.map((r) => r.key);
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 50; i++) {
      const page = await searchMailLog(ctx, q({ limit: 2, cursor }));
      seen.push(...page.rows.map((r) => r.key));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(all);
  });

  it("traces incoming mail: connection, sender checks, spam score and where it went; never the body", async () => {
    const ctx = await adminContext(ids.ann!);
    const row = (await searchMailLog(ctx, q({ subject: "Invoice 42" }))).rows[0]!;
    const d = await mailLogDetail(ctx, row.key);
    expect(d).toMatchObject({ envelopeFrom: "bounce@far.example", mailbox: "ann@logs.test" });
    expect(d.events.find((e) => e.kind === "connect")).toMatchObject({ ip: "203.0.113.9", helo: "mx.far.example", mailFrom: "bounce@far.example" });
    expect(d.events.find((e) => e.kind === "auth")).toMatchObject({ spf: "pass", dkim: "pass", dmarc: "pass", dmarcPolicy: "reject" });
    expect(d.events.find((e) => e.kind === "spam_check")).toBeTruthy();
    expect(d.events.find((e) => e.kind === "outcome")).toMatchObject({ outcome: "delivered", mailbox: "ann@logs.test", folder: "inbox" });
    expect(JSON.stringify(d)).not.toMatch(/secret incoming body/);
    expect(JSON.stringify(d)).not.toMatch(/rawKey/);

    const refused = (await searchMailLog(ctx, q({ recipient: "team@logs.test" }))).rows[0]!;
    const r = await mailLogDetail(ctx, refused.key);
    expect(r.events.find((e) => e.kind === "outcome")).toMatchObject({ outcome: "rejected", reason: expect.stringMatching(/not allowed to send messages to this group/) });

    const rcpt = (await searchMailLog(ctx, q({ recipient: "nobody@" }))).rows[0]!;
    const n = await mailLogDetail(ctx, rcpt.key);
    expect(n.events.find((e) => e.kind === "smtp_refused")).toMatchObject({ code: 550, stage: "rcpt", temporary: false });
  });

  it("traces outgoing mail with each attempt and the receiving server's answer", async () => {
    const ctx = await adminContext(ids.ann!);
    const bad = (await searchMailLog(ctx, q({ recipient: "bad@remote.example" }))).rows[0]!;
    const d = await mailLogDetail(ctx, bad.key);
    expect(d.events[0]).toMatchObject({ kind: "submitted", mailbox: "ann@logs.test" });
    expect(d.events.find((e) => e.kind === "attempt")).toMatchObject({ outcome: "bounced", response: "550 5.1.1 No such user here", attempt: 1 });
    const ok = (await searchMailLog(ctx, q({ recipient: "ok@remote.example" }))).rows[0]!;
    expect((await mailLogDetail(ctx, ok.key)).events.find((e) => e.kind === "attempt")).toMatchObject({ outcome: "sent" });
    const internal = (await searchMailLog(ctx, q({ direction: "internal" }))).rows[0]!;
    expect((await mailLogDetail(ctx, internal.key)).events.map((e) => e.kind)).toEqual(["submitted", "local_delivered"]);
    expect(JSON.stringify(await mailLogDetail(ctx, ok.key))).not.toMatch(/secret body text/);
    await expect(mailLogDetail(ctx, "d00000000-0000-0000-0000-000000000000")).rejects.toThrow(/not found/i);
    await expect(mailLogDetail(ctx, "nonsense")).rejects.toThrow(/not found/i);
  });

  it("shows a scoped role only its own people's mail", async () => {
    const ctx = await adminContext(ids.dee!);
    const { rows } = await searchMailLog(ctx, q({ limit: 200 }));
    // bo is in the role's group: mail to bo (incoming and internal) and bo's own sent mail. Nothing of ann's, no refusals.
    expect(rows.map((r) => `${r.direction}:${r.to.toLowerCase()}:${r.subject}`).sort()).toEqual([
      "incoming:bo@logs.test:Hello Bo", "outgoing:partner@remote.example:From Bo",
    ].sort());
    const annRow = (await searchMailLog(await adminContext(ids.ann!), q({ subject: "Invoice 42" }))).rows[0]!;
    await expect(mailLogDetail(ctx, annRow.key)).rejects.toThrow(/not found/i);
    expect((await call("dee", "GET", "admin/mail-log")).status).toBe(200);
  });

  it("exports the search as CSV and notes it in the audit log", async () => {
    const res = await call("ann", "GET", "admin/mail-log/export?direction=outgoing");
    expect(res.status).toBe(200);
    const lines = res.text.replace(/^\uFEFF/, "").trim().split("\r\n");
    expect(lines[0]).toBe("Time (UTC),Direction,Status,From,To,Subject");
    expect(lines.slice(1).every((l) => l.includes(",outgoing,"))).toBe(true);
    expect(lines.length).toBe(4);
    const a = await getDb().query.auditLogs.findFirst({ where: eq(schema.auditLogs.action, "admin.mail_log.export") });
    expect(a?.meta).toMatchObject({ rows: 3, direction: "outgoing" });
    expect((await call("ann", "GET", "admin/mail-log?status=bogus")).status).toBe(400);
  });

  it("deletes log rows past the retention window", async () => {
    await getDb().insert(schema.mailLogEvents).values({ orgId: orgA, traceId: crypto.randomUUID(), event: "received", status: "delivered", recipient: "ann@logs.test", subject: "Ancient", createdAt: new Date(Date.now() - 45 * 86400_000) });
    const before = (await getDb().execute(sql`select count(*)::int as n from mail_log_events`)).rows[0] as { n: number };
    expect(await pruneMailLog()).toBe(1);
    const after = (await getDb().execute(sql`select count(*)::int as n from mail_log_events`)).rows[0] as { n: number };
    expect(after.n).toBe(before.n - 1);
    // Searches never reach past the retention either.
    expect((await searchMailLog(await adminContext(ids.ann!), q({ from: new Date(Date.now() - 365 * 86400_000).toISOString() }))).since > new Date(Date.now() - 31 * 86400_000).toISOString()).toBe(true);
  });

  it("maps ingest outcomes to log statuses", () => {
    expect(inboundStatus({ status: "duplicate" })).toBe("delivered");
    expect(inboundStatus({ status: "over_quota" })).toBe("bounced");
    expect(inboundStatus({ status: "quarantined", reason: "held for the group's moderators" })).toBe("queued");
    expect(inboundStatus({ status: "quarantined" })).toBe("quarantined");
    expect(inboundStatus({ status: "spam" })).toBe("spam");
  });
});
