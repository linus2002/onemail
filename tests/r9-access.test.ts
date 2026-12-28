import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createShared } from "@/server/admin/shared";
import { authenticateClient, ClientAuthError, clientCredentialStamp, createAppPassword, MFA_REQUIRED_MESSAGE, PASSWORD_EXPIRED_MESSAGE, revokeAppPassword } from "@/server/access/auth";
import { MAX_MIME_DEPTH, bodyStructure, joinParts, parseMime } from "@/server/access/mime";
import { perIpConcurrency, setPreAuthDeadlineMs } from "@/server/access/limits";
import { proxyTrust, secureChannel } from "@/server/access/trusted-proxies";
import { listBoxes, setSubscribed } from "@/server/access/imap-store";
import { createImapServer } from "@/server/access/imap";
import { createPop3Server } from "@/server/access/pop3";
import { createManageSieveServer } from "@/server/access/managesieve";
import { MAX_SIEVE_FOLDERS, MAX_SIEVE_SCRIPTS, putScript, setActive } from "@/server/mail/sieve";
import { clearEasAuthCache, deviceAction, handleEas, listDevices } from "@/server/access/eas/server";
import { child, decode, el, encode, textOf, type WNode } from "@/server/access/eas/wbxml";
import { createApiToken, tokenUser } from "@/server/api/tokens";
import { handleRequest, jmapAuth } from "@/server/access/jmap";
import { GET as eventSource } from "@/app/api/jmap/eventsource/route";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let annId: string, orgId: string, benId: string, supportMb: string;
const servers: net.Server[] = [];
const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as net.AddressInfo).port)));

async function setSecurity(patch: Record<string, unknown>) {
  await getDb().execute(sql`update organizations set policies = jsonb_set(coalesce(policies, '{}'::jsonb), '{security}', coalesce(policies->'security', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb) where id = ${orgId}`);
}

/** A line-based client: connect, then send lines and collect what comes back. */
function lineClient(port: number) {
  const sock = net.connect(port, "127.0.0.1");
  let buf = "";
  let closed = false;
  sock.on("data", (d) => (buf += d.toString("latin1")));
  sock.on("close", () => (closed = true));
  sock.on("error", () => (closed = true));
  const waitFor = (pred: (s: string) => boolean, ms = 5000) => new Promise<string>((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => { if (pred(buf)) { const out = buf; buf = ""; resolve(out); } else if (Date.now() - t0 > ms) reject(new Error(`timeout: ${buf}`)); else setTimeout(tick, 10); };
    tick();
  });
  return { sock, waitFor, send: (l: string) => sock.write(`${l}\r\n`), closed: () => closed, buf: () => buf };
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Acc", domain: "acc.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  annId = r.user.id; orgId = r.org.id;
  const ctx = await adminContext(annId);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  const inv = await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" });
  benId = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  await createShared(ctx, { displayName: "Support", localPart: "support", domainId, members: [{ userId: benId, access: "read" }] });
  supportMb = (await listAccessibleMailboxes(benId)).find((m) => m.permission === "read")!.id;
  await getDb().update(schema.users).set({ imapEnabled: true, popEnabled: true });
});
afterAll(async () => { for (const s of servers) await new Promise<void>((r) => s.close(() => r())); });

describe("mail-app sign-in follows the organization's account rules (H1)", () => {
  it("refuses the account password when two-factor is required, but app passwords keep working", async () => {
    const before = await clientCredentialStamp(benId, { appPasswordId: null });
    await setSecurity({ mfa: { enforce: "everyone" } });
    await expect(authenticateClient("ben@acc.test", PW, "imap", "127.0.0.1")).rejects.toThrow(MFA_REQUIRED_MESSAGE);
    // An open account-password session notices: its stamp changes.
    expect(await clientCredentialStamp(benId, { appPasswordId: null })).not.toBe(before);
    const app = await createAppPassword(benId, "Phone");
    const ok = await authenticateClient("ben@acc.test", app.password, "imap", "127.0.0.1");
    expect(ok.appPasswordId).toBe(app.id);
    // App-password sessions aren't affected by the policy change.
    const appStamp = await clientCredentialStamp(benId, { appPasswordId: app.id });
    await setSecurity({ mfa: { enforce: "off" } });
    expect(await clientCredentialStamp(benId, { appPasswordId: app.id })).toBe(appStamp);
    await revokeAppPassword(benId, app.id);
  });

  it("refuses an expired account password", async () => {
    await getDb().update(schema.users).set({ passwordChangedAt: new Date(Date.now() - 40 * 86400_000) }).where(eq(schema.users.id, benId));
    const ok = await authenticateClient("ben@acc.test", PW, "pop", "127.0.0.1");
    expect(ok.userId).toBe(benId);
    const stamp = await clientCredentialStamp(benId, { appPasswordId: null });
    await setSecurity({ password: { expiryDays: 30 } });
    const err = await authenticateClient("ben@acc.test", PW, "pop", "127.0.0.1").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClientAuthError);
    expect((err as Error).message).toBe(PASSWORD_EXPIRED_MESSAGE);
    expect(await clientCredentialStamp(benId, { appPasswordId: null })).not.toBe(stamp);
    await setSecurity({ password: { expiryDays: null } });
    await getDb().update(schema.users).set({ passwordChangedAt: new Date() }).where(eq(schema.users.id, benId));
  });
});

describe("MIME structure (M1)", () => {
  it("parses a message nested thousands deep quickly and stops at the depth cap", () => {
    const depth = 3000;
    let body = "Content-Type: text/plain\r\n\r\nhello\r\n";
    for (let i = depth; i > 0; i--) body = `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n${body}--b${i}--\r\n`;
    const raw = Buffer.from(`Subject: deep\r\n${body}`, "latin1");
    const t0 = Date.now();
    const tree = parseMime(raw);
    const bs = joinParts(bodyStructure(tree, true));
    expect(Date.now() - t0).toBeLessThan(3000);
    let levels = 0;
    for (let p = tree; p.children.length; p = p.children[0]!) levels++;
    expect(levels).toBeLessThanOrEqual(MAX_MIME_DEPTH);
    expect(bs.length).toBeGreaterThan(0);
  });

  it("still parses ordinary multipart messages the same way", () => {
    const raw = Buffer.from("Content-Type: multipart/mixed; boundary=\"x\"\r\n\r\npre\r\n--x\r\nContent-Type: text/plain\r\n\r\nA\r\n--x\r\nContent-Type: text/html\r\n\r\n<b>B</b>\r\n--x--\r\n", "latin1");
    const tree = parseMime(raw);
    expect(tree.children.map((c) => `${c.type}/${c.subtype}:${c.body.toString()}`)).toEqual(["text/plain:A", "text/html:<b>B</b>"]);
  });
});

describe("connection limits (M4)", () => {
  it("caps open connections per address", () => {
    const c = perIpConcurrency(2);
    expect(c.take("s1", "1.2.3.4")).toBe(true);
    expect(c.take("s2", "1.2.3.4")).toBe(true);
    expect(c.take("s3", "1.2.3.4")).toBe(false);
    expect(c.take("s4", "5.6.7.8")).toBe(true);
    c.release("s3"); // refused: changes nothing
    expect(c.count("1.2.3.4")).toBe(2);
    c.release("s1");
    expect(c.take("s5", "1.2.3.4")).toBe(true);
  });

  it("closes IMAP, POP3 and ManageSieve connections that don't sign in in time, however much they send", async () => {
    setPreAuthDeadlineMs(400);
    try {
      for (const server of [createImapServer({ allowPlaintext: true }), createPop3Server({ allowPlaintext: true }), createManageSieveServer({ allowPlaintext: true })]) {
        servers.push(server);
        const c = lineClient(await listen(server));
        await c.waitFor((s) => s.length > 0);
        // A byte every 100 ms would keep resetting an idle timer.
        const drip = setInterval(() => c.sock.write("a"), 100);
        const t0 = Date.now();
        while (!c.closed() && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 50));
        clearInterval(drip);
        expect(c.closed()).toBe(true);
        c.sock.destroy();
      }
    } finally { setPreAuthDeadlineMs(null); }
  });
});

describe("shared folders, POP3 and ManageSieve sessions (L1, L3, L4)", () => {
  it("only the owner changes a folder's subscription", async () => {
    const box = (await listBoxes(benId)).find((b) => b.mailboxId === supportMb && b.folderId)!;
    expect(await setSubscribed(benId, box, false)).toBe(false); // IMAP answers NO [NOPERM]
    const f = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, box.folderId!) });
    expect(f!.subscribed).toBe(true);
  });

  it("POP3 notices a revoked app password before applying deletions", async () => {
    const server = createPop3Server({ allowPlaintext: true });
    servers.push(server);
    const c = lineClient(await listen(server));
    await c.waitFor((s) => s.includes("\r\n"));
    const app = await createAppPassword(benId, "POP app");
    c.send("USER ben@acc.test"); await c.waitFor((s) => s.includes("\r\n"));
    c.send(`PASS ${app.password}`); expect(await c.waitFor((s) => s.includes("\r\n"))).toMatch(/^\+OK/);
    await revokeAppPassword(benId, app.id);
    c.send("QUIT");
    expect(await c.waitFor((s) => s.includes("\r\n"))).toMatch(/^-ERR Your sign-in is no longer valid/);
    c.sock.destroy();
  });

  it("ManageSieve re-checks the sign-in", async () => {
    const server = createManageSieveServer({ allowPlaintext: true });
    servers.push(server);
    const c = lineClient(await listen(server));
    await c.waitFor((s) => /OK "[^"]*ready"\r\n/.test(s));
    const app = await createAppPassword(benId, "Sieve app");
    c.send(`AUTHENTICATE "PLAIN" "${Buffer.from(`\0ben@acc.test\0${app.password}`).toString("base64")}"`);
    expect(await c.waitFor((s) => s.includes("\r\n"))).toMatch(/^OK/);
    await revokeAppPassword(benId, app.id);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60_000 });
    try {
      c.send("LISTSCRIPTS");
      expect(await c.waitFor((s) => s.includes("\r\n"))).toMatch(/^BYE "Your sign-in is no longer valid/);
    } finally { vi.useRealTimers(); c.sock.destroy(); }
  });

  it("caps scripts per mailbox and folders created by fileinto", async () => {
    const mb = (await listAccessibleMailboxes(benId)).find((m) => m.permission === "owner")!.id;
    for (let i = 0; i < MAX_SIEVE_SCRIPTS; i++) await putScript(mb, `s${i}`, "keep;");
    await expect(putScript(mb, "one-more", "keep;")).rejects.toThrow(/at most 20 scripts/);
    await putScript(mb, "s0", 'require "fileinto"; if header :contains "subject" "x" { fileinto "Brand new"; }'); // replacing is fine
    const { rows } = await getDb().execute(sql`select count(*)::int as n from folders where mailbox_id = ${mb}`);
    const missing = MAX_SIEVE_FOLDERS - Number((rows[0] as { n: number }).n);
    await getDb().execute(sql`insert into folders (mailbox_id, name, kind, position) select ${mb}, 'f' || g, 'custom', 1000 from generate_series(1, ${missing}) g`);
    await expect(setActive(mb, "s0")).rejects.toThrow(/already has 1000 folders/);
    await getDb().execute(sql`delete from folders where mailbox_id = ${mb} and name ~ '^f[0-9]+$'`);
  });
});

describe("JMAP (L5, L6)", () => {
  it("lets a read-only API token read over JMAP but not change anything", async () => {
    const { token } = await createApiToken(benId, { name: "reader", access: "read", expiresInDays: null });
    const auth = `Bearer ${token}`;
    await expect(tokenUser(auth, "127.0.0.1", { pattern: "jmap", method: "POST" })).resolves.toBeTruthy();
    await expect(tokenUser(auth, "127.0.0.1", { pattern: "mailboxes/:mb/messages", method: "POST" })).rejects.toThrow(/read-only/);
    const user = await jmapAuth(auth, "127.0.0.1", "POST");
    expect(user.readOnly).toBe(true);
    const own = (await listAccessibleMailboxes(benId)).find((m) => m.permission === "owner")!.id;
    const using = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];
    const r = await handleRequest(user, { using, methodCalls: [
      ["Mailbox/get", { accountId: own }, "a"],
      ["Mailbox/set", { accountId: own, create: { n: { name: "Nope" } } }, "b"],
      ["Email/import", { accountId: own, emails: {} }, "c"],
      ["EmailSubmission/set", { accountId: own, create: {} }, "d"],
      ["Email/copy", { accountId: own, fromAccountId: own, create: {} }, "e"],
    ] }) as { methodResponses: [string, Record<string, unknown>, string][] };
    const byId = Object.fromEntries(r.methodResponses.map(([n, a, id]) => [id, [n, a]]));
    expect(byId.a![0]).toBe("Mailbox/get");
    for (const id of ["b", "c", "d", "e"]) expect(byId[id]).toEqual(["error", expect.objectContaining({ type: "forbidden" })]);
  });

  it("limits how many event streams one person keeps open", async () => {
    const app = await createAppPassword(benId, "JMAP app");
    const authorization = `Basic ${Buffer.from(`ben@acc.test:${app.password}`).toString("base64")}`;
    const open: AbortController[] = [];
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const ac = new AbortController();
      open.push(ac);
      const res = await eventSource(new NextRequest("http://localhost/api/jmap/eventsource?types=*", { headers: { authorization }, signal: ac.signal }));
      statuses.push(res.status);
      if (res.status === 200) void res.body!.getReader().read().catch(() => undefined);
    }
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
    open[0]!.abort();
    await new Promise((r) => setTimeout(r, 50));
    const again = await eventSource(new NextRequest("http://localhost/api/jmap/eventsource?types=*", { headers: { authorization }, signal: open[10]!.signal }));
    expect(again.status).toBe(200);
    for (const ac of open) ac.abort();
  });
});

describe("ActiveSync policy and wipe (M2)", () => {
  const AUTH = `Basic ${Buffer.from(`ann@acc.test:${PW}`).toString("base64")}`;
  async function eas(cmd: string, doc: WNode | null, policyKey?: string, device = "WIPEME") {
    // 12.1: "provision first" is HTTP 449 (protocol 14 answers 200 with Status 142/144 instead: r10-access.test.ts).
    const h: Record<string, string> = { authorization: AUTH, "ms-asprotocolversion": "12.1", "content-type": "application/vnd.ms-sync.wbxml", ...(policyKey ? { "x-ms-policykey": policyKey } : {}) };
    const r = await handleEas({ method: "POST", query: `?Cmd=${cmd}&User=ann&DeviceId=${device}&DeviceType=iPhone`, headers: { get: (k: string) => h[k.toLowerCase()] ?? null }, body: doc ? encode(doc) : Buffer.alloc(0), ip: "127.0.0.1" });
    return { status: r.status, doc: r.body?.length ? decode(r.body) : null };
  }
  const provisionDoc = (key?: string, wipeAck = false) => el("Provision:Provision", [
    wipeAck ? el("Provision:RemoteWipe", [el("Provision:Status", 1)]) : null,
    el("Provision:Policies", [el("Provision:Policy", [el("Provision:PolicyType", "MS-EAS-Provisioning-WBXML"), key ? el("Provision:PolicyKey", key) : null, key ? el("Provision:Status", 1) : null])]),
  ]);
  const keyOf = (doc: WNode | null) => textOf(child(child(doc, "Provision:Policies"), "Provision:Policy"), "Provision:PolicyKey");
  const folderSync = el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]);
  beforeAll(() => clearEasAuthCache());

  it("requires the current policy key, given only after the policy was acknowledged", async () => {
    expect((await eas("FolderSync", folderSync)).status).toBe(449);
    const temp = keyOf((await eas("Provision", provisionDoc())).doc)!;
    expect((await eas("FolderSync", folderSync, temp)).status).toBe(449); // the temporary key isn't enough
    const wrong = await eas("Provision", provisionDoc("12345"));
    expect(textOf(child(child(wrong.doc, "Provision:Policies"), "Provision:Policy"), "Provision:Status")).toBe("5");
    const final = keyOf((await eas("Provision", provisionDoc(temp))).doc)!;
    expect(final).toMatch(/^\d+$/);
    const ok = await eas("FolderSync", folderSync, final);
    expect(ok.status).toBe(200);
    expect(textOf(ok.doc, "FolderHierarchy:Status")).toBe("1");
    expect((await eas("FolderSync", folderSync, "999")).status).toBe(449);
  });

  it("wipes a device: told on its next Provision, then refused", async () => {
    const temp = keyOf((await eas("Provision", provisionDoc(), undefined, "LOST")).doc)!;
    const final = keyOf((await eas("Provision", provisionDoc(temp), undefined, "LOST")).doc)!;
    expect((await eas("FolderSync", folderSync, final, "LOST")).status).toBe(200);
    await deviceAction(annId, "LOST", "wipe", annId);
    expect((await listDevices(annId)).find((d) => d.deviceId === "LOST")!.status).toBe("wipe_pending");
    expect((await eas("FolderSync", folderSync, final, "LOST")).status).toBe(449);
    const told = await eas("Provision", provisionDoc(), undefined, "LOST");
    expect(child(told.doc, "Provision:RemoteWipe")).toBeTruthy();
    expect(child(told.doc, "Provision:Policies")).toBeFalsy();
    const ack = await eas("Provision", provisionDoc(undefined, true), undefined, "LOST");
    expect(child(ack.doc, "Provision:RemoteWipe")).toBeTruthy();
    expect((await listDevices(annId)).find((d) => d.deviceId === "LOST")!.status).toBe("wiped");
    expect((await eas("Provision", provisionDoc(), undefined, "LOST")).status).toBe(403);
    expect((await eas("FolderSync", folderSync, final, "LOST")).status).toBe(403);
    // Removed, it may connect again as a new device.
    await deviceAction(annId, "LOST", "remove", annId);
    expect((await listDevices(annId)).some((d) => d.deviceId === "LOST")).toBe(false);
    expect((await eas("FolderSync", folderSync, undefined, "LOST")).status).toBe(449);
  });

  it("blocks a device", async () => {
    await deviceAction(annId, "WIPEME", "block", annId);
    expect((await eas("Provision", provisionDoc())).status).toBe(403);
    await expect(deviceAction(annId, "NOPE", "block", annId)).rejects.toThrow("Device not found");
  });
});

describe("dav behind a proxy (M3)", () => {
  it("believes X-Forwarded-For only from trusted proxies", () => {
    const listed = proxyTrust({ tls: false, trustedProxies: "10.0.0.0/8, 192.0.2.7" });
    expect(listed.trusted("10.1.2.3")).toBe(true);
    expect(listed.trusted("::ffff:192.0.2.7")).toBe(true);
    expect(listed.trusted("172.17.0.1")).toBe(false);
    expect(() => proxyTrust({ tls: false, trustedProxies: "not-an-ip" })).toThrow(/TRUSTED_PROXIES/);
    const https = proxyTrust({ tls: false, publicUrl: "https://dav.example.com/dav/" });
    expect(https.trusted("172.18.0.5")).toBe(true);
    expect(https.trusted("203.0.113.9")).toBe(false);
    expect(proxyTrust({ tls: false, publicUrl: "http://dav.example.com/" }).trusted("127.0.0.1")).toBe(false);
    expect(proxyTrust({ tls: true, trustedProxies: "10.0.0.0/8" }).trusted("10.0.0.1")).toBe(false);
    expect(proxyTrust({ tls: false, trustedProxies: "none", publicUrl: "https://x/" }).trusted("127.0.0.1")).toBe(false);
  });

  it("refuses passwords over plain HTTP in production unless through a trusted proxy", () => {
    expect(secureChannel({ production: true, tls: false, fromProxy: false })).toBe(false);
    expect(secureChannel({ production: true, tls: false, fromProxy: true })).toBe(true);
    expect(secureChannel({ production: true, tls: true, fromProxy: false })).toBe(true);
    expect(secureChannel({ production: false, tls: false, fromProxy: false })).toBe(true);
  });
});
