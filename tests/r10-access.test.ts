import "./helpers";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createShared } from "@/server/admin/shared";
import { authenticateClient, createAppPassword, MFA_REQUIRED_MESSAGE, revokeAppPassword } from "@/server/access/auth";
import { beginSignInAttempt, MAX_FAILURES_PER_ADDRESS_IP } from "@/server/auth/throttle";
import { preAuthDeadlineMs } from "@/server/access/limits";
import { davInsecure, proxyTrust } from "@/server/access/trusted-proxies";
import { listBoxes } from "@/server/access/imap-store";
import { createImapServer } from "@/server/access/imap";
import { createPop3Server } from "@/server/access/pop3";
import { createManageSieveServer } from "@/server/access/managesieve";
import { getScript, MAX_SIEVE_FOLDERS, putScript, setActive } from "@/server/mail/sieve";
import { clearEasAuthCache, deviceAction, handleEas, listDevices, MAX_PROVISIONS_PER_HOUR } from "@/server/access/eas/server";
import { child, decode, el, encode, textOf, type WNode } from "@/server/access/eas/wbxml";
import { subscribe, type StampedEvent } from "@/server/platform/realtime";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let annId: string, orgId: string, benId: string;
const servers: net.Server[] = [];
const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as net.AddressInfo).port)));

async function setSecurity(patch: Record<string, unknown>) {
  await getDb().execute(sql`update organizations set policies = jsonb_set(coalesce(policies, '{}'::jsonb), '{security}', coalesce(policies->'security', '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb) where id = ${orgId}`);
}

function lineClient(port: number) {
  const sock = net.connect(port, "127.0.0.1");
  let buf = "";
  sock.on("data", (d) => (buf += d.toString("latin1")));
  sock.on("error", () => undefined);
  const waitFor = (pred: (s: string) => boolean, ms = 5000) => new Promise<string>((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => { if (pred(buf)) { const out = buf; buf = ""; resolve(out); } else if (Date.now() - t0 > ms) reject(new Error(`timeout: ${buf}`)); else setTimeout(tick, 10); };
    tick();
  });
  return { sock, waitFor, send: (l: string) => sock.write(`${l}\r\n`), buf: () => buf };
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Acc", domain: "acc10.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  annId = r.user.id; orgId = r.org.id;
  const ctx = await adminContext(annId);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  const inv = await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId, role: "user" });
  benId = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  await createShared(ctx, { displayName: "Support", localPart: "support", domainId, members: [{ userId: benId, access: "read" }] });
  await getDb().update(schema.users).set({ imapEnabled: true, popEnabled: true });
});
afterAll(async () => { for (const s of servers) await new Promise<void>((r) => s.close(() => r())); });

// ---------------------------------------------------------------- ActiveSync provisioning (H1, L7, L8, L9)

describe("ActiveSync provisioning", () => {
  const AUTH = `Basic ${Buffer.from(`ann@acc10.test:${PW}`).toString("base64")}`;
  async function eas(cmd: string, doc: WNode | null, o: { key?: string; device?: string; version?: string; auth?: string } = {}) {
    const h: Record<string, string> = { authorization: o.auth ?? AUTH, "ms-asprotocolversion": o.version ?? "14.1", "content-type": "application/vnd.ms-sync.wbxml", ...(o.key ? { "x-ms-policykey": o.key } : {}) };
    const r = await handleEas({ method: "POST", query: `?Cmd=${cmd}&User=ann&DeviceId=${o.device ?? "PHONE1"}&DeviceType=iPhone`, headers: { get: (k: string) => h[k.toLowerCase()] ?? null }, body: doc ? encode(doc) : Buffer.alloc(0), ip: "127.0.0.1" });
    return { status: r.status, doc: r.body?.length ? decode(r.body) : null };
  }
  const provisionDoc = (key?: string) => el("Provision:Provision", [
    el("Provision:Policies", [el("Provision:Policy", [el("Provision:PolicyType", "MS-EAS-Provisioning-WBXML"), key ? el("Provision:PolicyKey", key) : null, key ? el("Provision:Status", 1) : null])]),
  ]);
  const keyOf = (doc: WNode | null) => textOf(child(child(doc, "Provision:Policies"), "Provision:Policy"), "Provision:PolicyKey");
  const folderSync = el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]);
  async function provisioned(device: string, auth?: string) {
    const temp = keyOf((await eas("Provision", provisionDoc(), { device, auth })).doc)!;
    return keyOf((await eas("Provision", provisionDoc(temp), { device, auth })).doc)!;
  }
  beforeAll(() => clearEasAuthCache());

  it("answers protocol 14 with the command's own Status (142, 144, 143), and 12.1 with HTTP 449", async () => {
    const none = await eas("FolderSync", folderSync);
    expect(none.status).toBe(200);
    expect(none.doc?.tag).toBe("FolderHierarchy:FolderSync");
    expect(textOf(none.doc, "FolderHierarchy:Status")).toBe("142");
    const sync = await eas("Sync", el("AirSync:Sync", []));
    expect(sync.status).toBe(200);
    expect(textOf(sync.doc, "AirSync:Status")).toBe("142");
    expect((await eas("FolderSync", folderSync, { version: "12.1" })).status).toBe(449);
    const final = await provisioned("PHONE1");
    const ok = await eas("FolderSync", folderSync, { key: final });
    expect(textOf(ok.doc, "FolderHierarchy:Status")).toBe("1");
    const wrong = await eas("Ping", el("Ping:Ping", []), { key: "999" });
    expect(wrong.status).toBe(200);
    expect(textOf(wrong.doc, "Ping:Status")).toBe("144");
    // The server forgot the device's key (an upgrade, a reset): the device is told the policy changed.
    await getDb().update(schema.easDevices).set({ policyKey: null }).where(eq(schema.easDevices.deviceId, "PHONE1"));
    expect(textOf((await eas("FolderSync", folderSync, { key: final })).doc, "FolderHierarchy:Status")).toBe("143");
  });

  it("tells a device to be wiped to provision (140), also with enforcement turned off", async () => {
    const final = await provisioned("PHONE2");
    await deviceAction(annId, "PHONE2", "wipe", annId);
    expect(textOf((await eas("FolderSync", folderSync, { key: final, device: "PHONE2" })).doc, "FolderHierarchy:Status")).toBe("140");
    process.env.EAS_REQUIRE_PROVISIONING = "false";
    try {
      expect(textOf((await eas("FolderSync", folderSync, { device: "PHONE2" })).doc, "FolderHierarchy:Status")).toBe("140");
      // Enforcement off: a device that never provisions syncs anyway.
      const free = await eas("FolderSync", folderSync, { device: "NOPOLICY" });
      expect(free.status).toBe(200);
      expect(textOf(free.doc, "FolderHierarchy:Status")).toBe("1");
    } finally { delete process.env.EAS_REQUIRE_PROVISIONING; }
    expect((await eas("FolderSync", folderSync, { version: "12.1", device: "NOPOLICY" })).status).toBe(449);
  });

  it("hands two phase-1 requests at once the same temporary key", async () => {
    const [a, b] = await Promise.all([eas("Provision", provisionDoc(), { device: "TWIN" }), eas("Provision", provisionDoc(), { device: "TWIN" })]);
    expect(keyOf(a.doc)).toBe(keyOf(b.doc));
    const again = keyOf((await eas("Provision", provisionDoc(), { device: "TWIN" })).doc);
    expect(again).toBe(keyOf(a.doc));
    const final = keyOf((await eas("Provision", provisionDoc(again), { device: "TWIN" })).doc)!;
    expect(textOf((await eas("FolderSync", folderSync, { key: final, device: "TWIN" })).doc, "FolderHierarchy:Status")).toBe("1");
  });

  it("stops rewriting the keys of a device stuck re-provisioning", async () => {
    let last = "";
    for (let i = 0; i < MAX_PROVISIONS_PER_HOUR / 2; i++) last = await provisioned("LOOPER");
    const before = await getDb().query.easDevices.findFirst({ where: eq(schema.easDevices.deviceId, "LOOPER") });
    expect(before!.policyKey).toBe(last);
    for (let i = 0; i < 3; i++) expect(await provisioned("LOOPER")).toBe(last);
    expect(textOf((await eas("FolderSync", folderSync, { key: last, device: "LOOPER" })).doc, "FolderHierarchy:Status")).toBe("1");
  });

  it("blocking revokes the device's app password; the account password is pointed out", async () => {
    const app = await createAppPassword(annId, "Work phone");
    const appAuth = `Basic ${Buffer.from(`ann@acc10.test:${app.password}`).toString("base64")}`;
    await provisioned("APPDEV", appAuth);
    const listed = await listDevices(annId);
    expect(listed.find((d) => d.deviceId === "APPDEV")).toMatchObject({ signedInWith: "app_password", appPasswordName: "Work phone" });
    expect(listed.find((d) => d.deviceId === "PHONE1")).toMatchObject({ signedInWith: "password", appPasswordName: null });
    const r = await deviceAction(annId, "APPDEV", "block", annId);
    expect(r).toEqual({ revokedAppPassword: true, accountPassword: false });
    expect(await getDb().query.appPasswords.findFirst({ where: eq(schema.appPasswords.id, app.id) })).toBeUndefined();
    expect(await deviceAction(annId, "PHONE1", "block", annId)).toEqual({ revokedAppPassword: false, accountPassword: true });
  });

  it("announces device actions to every process", async () => {
    await provisioned("EVENTS");
    const seen: StampedEvent[] = [];
    const unsub = await subscribe((ev) => { if (ev.type === "eas.device") seen.push(ev); });
    try {
      await deviceAction(annId, "EVENTS", "remove", annId);
      for (let i = 0; i < 50 && !seen.length; i++) await new Promise((r) => setTimeout(r, 20));
      expect(seen[0]).toMatchObject({ type: "eas.device", userId: annId, deviceId: "EVENTS", action: "remove" });
    } finally { unsub(); }
  });
});

// ---------------------------------------------------------------- sign-in throttling (M1)

describe("mail-app refusals after a correct password", () => {
  it("aren't counted as failed sign-ins", async () => {
    await setSecurity({ mfa: { enforce: "everyone" } });
    try {
      for (let i = 0; i < MAX_FAILURES_PER_ADDRESS_IP + 3; i++) {
        await expect(authenticateClient("ben@acc10.test", PW, "imap", "198.51.100.7")).rejects.toThrow(MFA_REQUIRED_MESSAGE);
      }
      const attempt = await beginSignInAttempt({ email: "ben@acc10.test", ip: "198.51.100.7", channel: "mail" });
      expect(attempt.allowed).toBe(true);
      await attempt.finish({ success: false, reason: "imap:bad_credentials" });
      const { rows } = await getDb().execute<{ n: number }>(sql`select count(*)::int as n from login_events where email = 'ben@acc10.test' and reason = 'imap:mfa_required'`);
      expect(rows[0]!.n).toBe(MAX_FAILURES_PER_ADDRESS_IP + 3); // still in the sign-in history
    } finally { await setSecurity({ mfa: { enforce: "off" } }); }
  });
});

// ---------------------------------------------------------------- Sieve folder cap (M3)

describe("Sieve folder cap", () => {
  it("refuses a script needing too many new folders before saving anything", async () => {
    const mb = (await listAccessibleMailboxes(benId)).find((m) => m.permission === "owner")!.id;
    await putScript(mb, "main", "keep;");
    await setActive(mb, "main");
    const count = async () => Number(((await getDb().execute<{ n: number }>(sql`select count(*)::int as n from folders where mailbox_id = ${mb}`)).rows[0]!).n);
    await getDb().execute(sql`insert into folders (mailbox_id, name, kind, position) select ${mb}, 'f' || g, 'custom', 1000 from generate_series(1, ${MAX_SIEVE_FOLDERS - 1 - (await count())}) g`);
    const before = await count();
    const script = 'require "fileinto"; if header :contains "subject" "a" { fileinto "New/One"; }';
    const err = (await putScript(mb, "main", script).then(() => null, (e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toMatch(/2 folders that don't exist/);
    expect((await getScript(mb, "main"))!.content).toBe("keep;");
    expect(await count()).toBe(before); // no partial folders
    // ManageSieve: a plain NO with the reason, not QUOTA/MAXSCRIPTS.
    const app = await createAppPassword(benId, "Sieve");
    const server = createManageSieveServer({ allowPlaintext: true });
    servers.push(server);
    const c = lineClient(await listen(server));
    await c.waitFor((s) => /OK "[^"]*ready"\r\n/.test(s));
    c.send(`AUTHENTICATE "PLAIN" "${Buffer.from(`\0ben@acc10.test\0${app.password}`).toString("base64")}"`);
    expect(await c.waitFor((s) => s.includes("\r\n"))).toMatch(/^OK/);
    c.send(`PUTSCRIPT "main" {${Buffer.byteLength(script)}+}\r\n${script}`);
    const reply = await c.waitFor((s) => s.includes("\r\n"));
    expect(reply).toMatch(/^NO "The script files mail into/);
    expect(reply).not.toMatch(/QUOTA/);
    c.sock.destroy();
    // One new folder still fits.
    await putScript(mb, "main", 'require "fileinto"; if header :contains "subject" "a" { fileinto "One"; }');
    expect(await count()).toBe(before + 1);
    await getDb().execute(sql`delete from folders where mailbox_id = ${mb} and name ~ '^f[0-9]+$'`);
  });
});

// ---------------------------------------------------------------- settings, proxies, POP3, IMAP (M2, L5, L11, L12)

describe("settings and sessions", () => {
  it("doesn't let a bad MAIL_PREAUTH_DEADLINE_MS close every connection", () => {
    for (const v of ["0", "abc", "100"]) {
      process.env.MAIL_PREAUTH_DEADLINE_MS = v;
      expect(preAuthDeadlineMs()).toBe(60_000);
    }
    process.env.MAIL_PREAUTH_DEADLINE_MS = "20000";
    expect(preAuthDeadlineMs()).toBe(20_000);
    delete process.env.MAIL_PREAUTH_DEADLINE_MS;
  });

  it("matches DAV_PUBLIC_URL's scheme in any case and reports a dav that refuses everything", () => {
    expect(proxyTrust({ tls: false, publicUrl: " HTTPS://dav.example.com/dav/" }).mode).toBe("private");
    expect(davInsecure({ production: true, tls: false, proxies: proxyTrust({ tls: false, publicUrl: "" }) })).toBe(true);
    expect(davInsecure({ production: true, tls: false, proxies: proxyTrust({ tls: false, publicUrl: "Https://x/" }) })).toBe(false);
    expect(davInsecure({ production: false, tls: false, proxies: proxyTrust({ tls: false }) })).toBe(false);
  });

  it("POP3 doesn't run pipelined commands once the session has ended", async () => {
    const server = createPop3Server({ allowPlaintext: true });
    servers.push(server);
    const c = lineClient(await listen(server));
    await c.waitFor((s) => s.includes("\r\n"));
    const app = await createAppPassword(benId, "POP pipe");
    c.send("USER ben@acc10.test"); await c.waitFor((s) => s.includes("\r\n"));
    c.send(`PASS ${app.password}`); expect(await c.waitFor((s) => s.includes("\r\n"))).toMatch(/^\+OK/);
    await revokeAppPassword(benId, app.id);
    c.sock.write("QUIT\r\nNOOP\r\nSTAT\r\n");
    const out = await c.waitFor((s) => s.includes("\r\n"));
    await new Promise((r) => setTimeout(r, 200));
    expect(out + c.buf()).toBe("-ERR Your sign-in is no longer valid; sign in again\r\n");
    c.sock.destroy();
  });

  it("IMAP answers NO [NOPERM] when a sharee changes a shared folder's subscription", async () => {
    const supportMb = (await listAccessibleMailboxes(benId)).find((m) => m.permission === "read")!.id;
    const box = (await listBoxes(benId)).find((b) => b.mailboxId === supportMb && b.folderId)!;
    const app = await createAppPassword(benId, "IMAP sub");
    const server = createImapServer({ allowPlaintext: true });
    servers.push(server);
    const c = lineClient(await listen(server));
    await c.waitFor((s) => s.includes("\r\n"));
    c.send(`a LOGIN ben@acc10.test "${app.password}"`);
    expect(await c.waitFor((s) => /^a /m.test(s))).toMatch(/^a OK/m);
    c.send(`b UNSUBSCRIBE "${box.path}"`);
    expect(await c.waitFor((s) => /^b /m.test(s))).toMatch(/^b NO \[NOPERM\]/m);
    const own = (await listBoxes(benId)).find((b) => b.kind === "inbox" && b.mailboxId !== supportMb)!;
    c.send(`c SUBSCRIBE "${own.path}"`);
    expect(await c.waitFor((s) => /^c /m.test(s))).toMatch(/^c OK/m);
    c.sock.destroy();
    const f = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.id, box.folderId!)) });
    expect(f!.subscribed).toBe(true);
  });
});
