import "./helpers";
import net from "node:net";
import { createHash, generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { assignRole, createRole } from "@/server/admin/roles";
import { addAccounts, authorizeAccount, createMigration, getMigration, listOAuthApps, saveOAuthApp, startAccounts, testConnection } from "@/server/admin/migration";
import { defaultOptions, planFolders, setSliceMs } from "@/server/migration/engine";
import { imapSource, setSourceFactory, SourceAuthError, type MailSource, type SourceConfig, type SourceFolder } from "@/server/migration/source";
import { openTokens, sealTokens, setOAuthFetch, setProviderImap } from "@/server/migration/oauth";
import { addAccount, backoffMinutes, listAccounts, startProviderImport } from "@/server/mail/external-sync";
import { createPop3Server } from "@/server/access/pop3";
import { updateClientSettings } from "@/server/access/auth";
import { ingestRaw } from "@/server/mail/ingest";
import { dispatch } from "@/server/api/router";
import { claimJobs, runJob } from "@/server/platform/jobs";
import { handlers } from "@/server/jobs/handlers";
import { getDb, getPool, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let annUser = "", benUser = "", cyUser = "", annMb = "", benMb = "", orgId = "";
const sessions: Record<string, string> = {};
const servers: net.Server[] = [];

// ---------------------------------------------------------------- mocked provider token endpoints
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA_JSON = JSON.stringify({ type: "service_account", client_email: "migrator@proj.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }), token_uri: "http://169.254.169.254/evil" });
const idToken = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
type TokenCall = { url: string; form: Record<string, string> };
const tokenCalls: TokenCall[] = [];
let issued = 0;
/** code → who signed in. */
const CODES: Record<string, Record<string, unknown>> = {
  "code-ben": { email: "ben@old.example" }, "code-other": { email: "someone@else.example" }, "code-cy-ms": { preferred_username: "Cy@Outlook.example" },
};
setOAuthFetch(async (input, init) => {
  const url = String(input);
  const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
  tokenCalls.push({ url, form });
  const ok = (body: Record<string, unknown>) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const bad = (error: string) => new Response(JSON.stringify({ error, error_description: `details about ${form.refresh_token ?? ""}` }), { status: 400 });
  if (!/^https:\/\/(oauth2\.googleapis\.com\/token|login\.microsoftonline\.com\/[^/]+\/oauth2\/v2\.0\/token)$/.test(url)) return new Response("no", { status: 404 });
  switch (form.grant_type) {
    case "authorization_code": {
      const who = CODES[form.code ?? ""];
      if (!who || !form.code_verifier) return bad("invalid_grant");
      return ok({ access_token: `at-${++issued}`, refresh_token: `rt-${issued}`, expires_in: 3600, id_token: idToken(who) });
    }
    case "refresh_token":
      if (form.refresh_token === "revoked") return bad("invalid_grant");
      return ok({ access_token: `at-${++issued}`, refresh_token: `rt-${issued}`, expires_in: 3600 });
    case "client_credentials": return ok({ access_token: "ms-app-token", expires_in: 3600 });
    case "urn:ietf:params:oauth:grant-type:jwt-bearer": {
      const [h, p, s] = form.assertion!.split(".");
      if (!verifySignature("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s!, "base64url"))) return bad("invalid_grant");
      const claims = JSON.parse(Buffer.from(p!, "base64url").toString()) as { sub: string };
      return ok({ access_token: `sa-token-${claims.sub}`, expires_in: 3600 });
    }
    default: return bad("unsupported_grant_type");
  }
});

// ---------------------------------------------------------------- fake provider mailboxes (by host)
type Msg = { uid: number; raw: string; flags: string[] };
type Box = SourceFolder & { uidValidity: string; msgs: Msg[] };
const mailboxes: Record<string, { token: (cfg: SourceConfig) => boolean; folders: Box[] }> = {};
const connects: SourceConfig[] = [];
const eml = (subject: string, id: string) => `From: Old <old@old.example>\r\nTo: ben@old.example\r\nSubject: ${subject}\r\nMessage-ID: <${id}@old>\r\nDate: Mon, 6 Jan 2025 10:00:00 +0000\r\n\r\nbody of ${subject}\r\n`;
const folder = (path: string, specialUse: string | undefined, msgs: Msg[], selectable = true): Box => ({ path, name: path.split("/").pop()!, delimiter: "/", specialUse, selectable, uidValidity: "1", msgs });
function fake(cfg: SourceConfig): MailSource {
  const box = mailboxes[`${cfg.host}|${cfg.username}`];
  if (!box || !box.token(cfg)) throw new SourceAuthError("The server didn't accept the sign-in for this mailbox");
  let open: Box | undefined;
  return {
    async listFolders() { return box.folders.map(({ uidValidity: _u, msgs: _m, ...f }) => f); },
    async openFolder(path, after) { open = box.folders.find((f) => f.path === path)!; return { uidValidity: open.uidValidity, uids: open.msgs.map((m) => m.uid).filter((u) => u > after) }; },
    async sizes(uids) { return new Map(uids.map((u) => [u, 100])); },
    async *fetch(uids) { for (const m of open!.msgs.filter((x) => uids.includes(x.uid))) yield { uid: m.uid, source: Buffer.from(m.raw), flags: new Set(m.flags), internalDate: new Date("2025-01-06T10:00:00Z") }; },
    async close() {},
  };
}

/** The real API: session cookie, permission guard, handler. */
async function call(who: string, method: string, url: string) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, { method, headers: { cookie: `rm_session=${sessions[who]}`, origin: "http://localhost:3000" } });
  return dispatch(req, url.split("?")[0]!.split("/"));
}
const callback = async (who: string, authorizeUrl: string, code: string) => {
  const state = new URL(authorizeUrl).searchParams.get("state")!;
  const res = await call(who, "GET", `oauth/migration/callback?state=${encodeURIComponent(state)}&code=${code}`);
  expect(res.status).toBe(303);
  return new URL(res.headers.get("location")!);
};
const messagesIn = async (mailboxId: string) => (await getDb().select({ subject: schema.messages.subject, folder: schema.folders.name, kind: schema.folders.kind })
  .from(schema.messages).innerJoin(schema.folders, eq(schema.folders.id, schema.messages.folderId)).where(eq(schema.messages.mailboxId, mailboxId)));

beforeAll(async () => {
  await resetDb();
  process.env.MIGRATION_ALLOW_PRIVATE_HOSTS = "true";
  setSourceFactory(async (cfg) => { connects.push(cfg); return fake(cfg); });
  const r = await register({ orgName: "Mig", domain: "fm.test", localPart: "ann", displayName: "Ann Admin", password: PW }, client);
  annUser = r.user.id; orgId = r.org.id;
  annMb = (await listAccessibleMailboxes(annUser))[0]!.id;
  const ctx = await adminContext(annUser);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  const inv = async (localPart: string) => (await acceptInvitation((await createInvitation(ctx, { displayName: localPart, localPart, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  benUser = await inv("ben"); cyUser = await inv("cy");
  benMb = (await listAccessibleMailboxes(benUser))[0]!.id;
  for (const [k, id] of [["ann", annUser], ["ben", benUser], ["cy", cyUser]] as const) sessions[k] = (await createSession(id, client, false)).token;
});
afterAll(async () => {
  setSourceFactory(null); setOAuthFetch(null); setSliceMs(4 * 60_000);
  setProviderImap("google", null); setProviderImap("microsoft", null);
  delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS; delete process.env.MIGRATION_ALLOW_PLAINTEXT;
  for (const s of servers) await new Promise<void>((res) => s.close(() => res()));
});

describe("folder mapping for providers", () => {
  const f = (path: string, specialUse?: string, selectable = true): SourceFolder => ({ path, name: path.split("/").pop()!, delimiter: "/", specialUse, selectable });
  it("maps Gmail labels to folders and its special folders by name, skipping All Mail and other views", () => {
    const plans = planFolders([f("INBOX"), f("[Gmail]", undefined, false), f("[Gmail]/All Mail"), f("[Gmail]/Sent Mail"), f("[Gmail]/Drafts"), f("[Gmail]/Spam"), f("[Gmail]/Trash"), f("[Gmail]/Starred"), f("[Gmail]/Important"), f("Clients/Acme"), f("Receipts")],
      { ...defaultOptions(), skipSpamTrash: false, includeDrafts: true }, "google");
    const by = Object.fromEntries(plans.map((p) => [p.path, p]));
    expect(by["[Gmail]/Sent Mail"]).toMatchObject({ kind: "sent", direction: "outbound" });
    expect(by["[Gmail]/Drafts"]).toMatchObject({ kind: "drafts", direction: "outbound" });
    expect(by["[Gmail]/Spam"]).toMatchObject({ kind: "spam" });
    expect(by["[Gmail]/Trash"]).toMatchObject({ kind: "trash" });
    expect(by["Clients/Acme"]).toMatchObject({ kind: "custom", segments: ["Clients", "Acme"] });
    for (const p of ["[Gmail]", "[Gmail]/All Mail", "[Gmail]/Starred", "[Gmail]/Important"]) expect(by[p]).toHaveProperty("skip");
    // Without the option, drafts stay behind; for any other IMAP server "[Gmail]/Sent Mail" is just a folder.
    expect(planFolders([f("[Gmail]/Drafts")], defaultOptions(), "google")[0]).toHaveProperty("skip");
    expect(planFolders([f("[Gmail]/Sent Mail")], defaultOptions(), "imap")[0]).toMatchObject({ kind: "custom" });
  });
  it("maps Exchange folders by name and leaves out folders that hold no mail", () => {
    const plans = planFolders([f("INBOX"), f("Sent Items"), f("Deleted Items"), f("Junk Email"), f("Archive"), f("Calendar"), f("Contacts"), f("Sync Issues"), f("Projects")], defaultOptions(), "microsoft");
    const by = Object.fromEntries(plans.map((p) => [p.path, p]));
    expect(by["Sent Items"]).toMatchObject({ kind: "sent" });
    expect(by["Archive"]).toMatchObject({ kind: "archive" });
    expect(by["Projects"]).toMatchObject({ kind: "custom" });
    for (const p of ["Deleted Items", "Junk Email", "Calendar", "Contacts", "Sync Issues"]) expect(by[p]).toHaveProperty("skip");
  });
});

describe("sign-in apps", () => {
  it("only full admins change them; secrets are never returned; changes are audited", async () => {
    const ctx = await adminContext(annUser);
    await expect(saveOAuthApp(ctx, "google", { serviceAccountJson: "{not json" })).rejects.toThrow(/JSON file/);
    await expect(saveOAuthApp(ctx, "google", { serviceAccountJson: JSON.stringify({ type: "user" }) })).rejects.toThrow(/service_account/);
    await saveOAuthApp(ctx, "google", { clientId: "goog-client.apps", clientSecret: "goog-secret-value", serviceAccountJson: SA_JSON, allowUserImport: false });
    await saveOAuthApp(ctx, "microsoft", { clientId: "ms-client", clientSecret: "ms-secret-value", tenantId: "", allowUserImport: true });
    const list = await listOAuthApps(ctx);
    const text = JSON.stringify(list);
    for (const secret of ["goog-secret-value", "ms-secret-value", "PRIVATE KEY"]) expect(text).not.toContain(secret);
    expect(list.redirectUri).toBe("http://localhost:3000/api/oauth/migration/callback");
    expect(list.apps.find((a) => a.provider === "google")).toMatchObject({ hasSecret: true, consentReady: true, serviceReady: true, serviceAccountEmail: "migrator@proj.iam.gserviceaccount.com" });
    // Microsoft application access needs a real tenant, not "common".
    expect(list.apps.find((a) => a.provider === "microsoft")).toMatchObject({ consentReady: true, serviceReady: false, allowUserImport: true });
    const rows = await getDb().select().from(schema.migrationOauthApps).where(eq(schema.migrationOauthApps.orgId, orgId));
    expect(JSON.stringify(rows)).not.toContain("goog-secret-value");
    const logs = await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "admin.migration.oauth_app_save"));
    expect(logs).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toMatch(/secret-value|PRIVATE KEY/);

    // A custom role with the Migration permission runs migrations but can't change sign-in apps.
    const role = await createRole(ctx, { name: "Movers", permissions: ["migration"] });
    await assignRole(ctx, cyUser, role.id);
    const mover = await adminContext(cyUser);
    expect((await listOAuthApps(mover)).canEdit).toBe(false);
    await expect(saveOAuthApp(mover, "google", { allowUserImport: true })).rejects.toThrow(/Only administrators/);
    const res = await call("cy", "GET", "admin/migrations/oauth-apps");
    expect(res.status).toBe(200);
  });
});

describe("Google Workspace migration with per-account consent", () => {
  let migrationId = "", accountId = "";
  it("needs the app, adds accounts without passwords, and starts only accounts that signed in", async () => {
    const ctx = await adminContext(annUser);
    await getDb().delete(schema.migrationOauthApps).where(and(eq(schema.migrationOauthApps.orgId, orgId), eq(schema.migrationOauthApps.provider, "microsoft")));
    await expect(createMigration(ctx, { name: "From M365", provider: "microsoft" })).rejects.toThrow(/sign-in app/);
    migrationId = (await createMigration(ctx, { name: "From Gmail", provider: "google", authMode: "consent", options: { includeDrafts: true, skipSpamTrash: true } })).id;
    const m = await getMigration(ctx, migrationId);
    expect(m).toMatchObject({ provider: "google", authMode: "consent", host: "imap.gmail.com", port: 993, secure: true });
    expect((await addAccounts(ctx, migrationId, [{ mailboxId: benMb, username: "Ben@Old.example" }])).added).toBe(1);
    accountId = (await getMigration(ctx, migrationId)).accounts[0]!.id;
    expect((await getMigration(ctx, migrationId)).accounts[0]).toMatchObject({ username: "ben@old.example", signedIn: false });
    expect(await startAccounts(ctx, migrationId)).toEqual({ started: 0, needSignIn: 1 });
    // A custom role can't sign in for an account in an administrator's mailbox.
    await addAccounts(ctx, migrationId, [{ mailboxId: annMb, username: "ann@old.example" }]);
    const annAcct = (await getMigration(ctx, migrationId)).accounts.find((a) => a.mailboxId === annMb)!;
    await expect(authorizeAccount(await adminContext(cyUser), migrationId, annAcct.id)).rejects.toThrow(/admin access/);
  });

  it("signs in through the provider: PKCE, a single-use state bound to the person, and the listed account only", async () => {
    const ctx = await adminContext(annUser);
    const { url } = await authorizeAccount(ctx, migrationId, accountId);
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: "goog-client.apps", redirect_uri: "http://localhost:3000/api/oauth/migration/callback", response_type: "code", code_challenge_method: "S256", access_type: "offline", login_hint: "ben@old.example" });
    expect(u.searchParams.get("scope")).toContain("https://mail.google.com/");

    // Someone else's session can't complete it (and the state is then used up).
    expect((await callback("ben", url, "code-ben")).searchParams.get("oauth_error")).toBe("session");
    expect((await callback("ann", url, "code-ben")).searchParams.get("oauth_error")).toBe("expired");
    // Signing in as another account is refused.
    const second = await authorizeAccount(ctx, migrationId, accountId);
    const wrong = await callback("ann", second.url, "code-other");
    expect(wrong.pathname).toBe("/admin");
    expect(Object.fromEntries(wrong.searchParams)).toMatchObject({ section: "migration", id: migrationId, oauth_error: "wrong_account" });
    // The right account.
    const third = await authorizeAccount(ctx, migrationId, accountId);
    const before = tokenCalls.length;
    const done = await callback("ann", third.url, "code-ben");
    expect(Object.fromEntries(done.searchParams)).toMatchObject({ section: "migration", id: migrationId, oauth: "ok" });
    const exchange = tokenCalls.slice(before).find((c) => c.form.grant_type === "authorization_code")!;
    expect(createHash("sha256").update(exchange.form.code_verifier!).digest("base64url")).toBe(new URL(third.url).searchParams.get("code_challenge"));
    expect(exchange.form.redirect_uri).toBe("http://localhost:3000/api/oauth/migration/callback");
    const row = (await getDb().query.migrationAccounts.findFirst({ where: eq(schema.migrationAccounts.id, accountId) }))!;
    expect(row.oauthEnc).toBeTruthy();
    expect(row.oauthEnc).not.toContain("rt-"); // encrypted at rest
    expect(openTokens(row.oauthEnc)!.refreshToken).toMatch(/^rt-/);
    expect((await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "admin.migration.account_sign_in")))).toHaveLength(1);
    expect(await getDb().select().from(schema.migrationOauthStates)).toHaveLength(0);
  });

  it("copies mail over XOAUTH2 with Gmail labels as folders, renews tokens during the run, resumes, and doesn't duplicate on re-runs", async () => {
    const ctx = await adminContext(annUser);
    const inbox = Array.from({ length: 30 }, (_, i) => ({ uid: i + 1, raw: eml(`Hello ${i + 1}`, `in-${i + 1}`), flags: i % 2 ? ["\\Seen"] : [] }));
    let token = "";
    mailboxes["imap.gmail.com|ben@old.example"] = {
      token: (cfg) => cfg.accessToken === token && cfg.password === "",
      folders: [
        folder("INBOX", undefined, inbox), folder("[Gmail]", undefined, [], false),
        folder("[Gmail]/All Mail", "\\All", [...inbox, { uid: 99, raw: eml("Archived", "arch"), flags: [] }]),
        folder("[Gmail]/Sent Mail", "\\Sent", [{ uid: 1, raw: eml("I wrote", "sent-1"), flags: ["\\Seen"] }]),
        folder("[Gmail]/Drafts", "\\Drafts", [{ uid: 1, raw: eml("Unfinished", "draft-1"), flags: [] }]),
        folder("Work", undefined, [{ uid: 5, raw: eml("Hello 1", "in-1"), flags: [] }]),
      ],
    };
    // The saved token is about to run out: the job renews it first (and keeps the rotated refresh token).
    await getDb().update(schema.migrationAccounts).set({ oauthEnc: sealTokens({ accessToken: "at-old", refreshToken: "rt-keep", expiresAt: Date.now() + 60_000 }) }).where(eq(schema.migrationAccounts.id, accountId));
    tokenCalls.length = 0;
    token = `at-${issued + 1}`;
    setSliceMs(0); // a slice copies one chunk, then the account is queued again: progress must carry over
    expect(await startAccounts(ctx, migrationId, [accountId])).toMatchObject({ started: 1 });
    const [first] = await claimJobs(["migration.account"], "test", 1);
    await runJob(first!, handlers["migration.account"]!);
    const mid = (await getMigration(ctx, migrationId)).accounts.find((a) => a.id === accountId)!;
    expect(mid.status).toBe("queued");
    expect(mid.messagesImported).toBe(25);
    await drainJobs(40);
    setSliceMs(4 * 60_000);
    const refreshes = tokenCalls.filter((c) => c.form.grant_type === "refresh_token");
    expect(refreshes).toHaveLength(1);
    expect(refreshes[0]!.form.refresh_token).toBe("rt-keep");
    expect(connects.filter((c) => c.host === "imap.gmail.com").every((c) => c.accessToken === token)).toBe(true);
    expect(openTokens((await getDb().query.migrationAccounts.findFirst({ where: eq(schema.migrationAccounts.id, accountId) }))!.oauthEnc)!.refreshToken).toBe(`rt-${issued}`);

    const acct = (await getMigration(ctx, migrationId)).accounts.find((a) => a.id === accountId)!;
    expect(acct).toMatchObject({ status: "done", messagesImported: 33 });
    const mine = await messagesIn(benMb);
    expect(mine.filter((m) => m.kind === "inbox")).toHaveLength(30);
    expect(mine.filter((m) => m.kind === "sent").map((m) => m.subject)).toEqual(["I wrote"]);
    expect(mine.filter((m) => m.kind === "drafts").map((m) => m.subject)).toEqual(["Unfinished"]);
    expect(mine.filter((m) => m.folder === "Work").map((m) => m.subject)).toEqual(["Hello 1"]);
    expect(mine.some((m) => m.subject === "Archived")).toBe(false); // All Mail is never read

    // Run again from scratch (progress lost): Message-ID de-duplication copies nothing twice.
    await getDb().update(schema.migrationAccounts).set({ folderState: {} }).where(eq(schema.migrationAccounts.id, accountId));
    await startAccounts(ctx, migrationId, [accountId]);
    await drainJobs();
    expect(await messagesIn(benMb)).toHaveLength(mine.length);
  });

  it("a revoked sign-in fails the account with a clear message instead of retrying", async () => {
    const ctx = await adminContext(annUser);
    await getDb().update(schema.migrationAccounts).set({ oauthEnc: sealTokens({ accessToken: "x", refreshToken: "revoked", expiresAt: 0 }) }).where(eq(schema.migrationAccounts.id, accountId));
    await startAccounts(ctx, migrationId, [accountId]);
    await drainJobs();
    const a = (await getMigration(ctx, migrationId)).accounts.find((x) => x.id === accountId)!;
    expect(a).toMatchObject({ status: "failed", lastError: "The sign-in has expired or was revoked. Sign in again." });
  });
});

describe("application access", () => {
  it("Google: a service account with domain-wide delegation signs in as each mailbox", async () => {
    const ctx = await adminContext(annUser);
    const id = (await createMigration(ctx, { name: "Workspace bulk", provider: "google", authMode: "service" })).id;
    await addAccounts(ctx, id, [{ mailboxId: benMb, username: "bulk@old.example" }]);
    mailboxes["imap.gmail.com|bulk@old.example"] = { token: (cfg) => cfg.accessToken === "sa-token-bulk@old.example", folders: [folder("INBOX", undefined, [{ uid: 1, raw: eml("Bulk", "bulk-1"), flags: [] }])] };
    tokenCalls.length = 0;
    const r = await testConnection(ctx, id, { username: "bulk@old.example" });
    expect(r).toMatchObject({ ok: true, folders: [{ path: "INBOX", copy: true }] });
    const call1 = tokenCalls.find((c) => c.form.grant_type === "urn:ietf:params:oauth:grant-type:jwt-bearer")!;
    expect(call1.url).toBe("https://oauth2.googleapis.com/token"); // never the key file's token_uri
    const claims = JSON.parse(Buffer.from(call1.form.assertion!.split(".")[1]!, "base64url").toString());
    expect(claims).toMatchObject({ iss: "migrator@proj.iam.gserviceaccount.com", sub: "bulk@old.example", scope: "https://mail.google.com/", aud: "https://oauth2.googleapis.com/token" });
    expect(await startAccounts(ctx, id)).toEqual({ started: 1, needSignIn: 0 });
    await drainJobs();
    expect((await messagesIn(benMb)).some((m) => m.subject === "Bulk")).toBe(true);
  });

  it("Microsoft: application access needs the tenant, then uses client credentials", async () => {
    const ctx = await adminContext(annUser);
    await saveOAuthApp(ctx, "microsoft", { clientId: "ms-client", clientSecret: "ms-secret-value", tenantId: "", allowUserImport: true });
    await expect(createMigration(ctx, { name: "Tenant", provider: "microsoft", authMode: "service" })).rejects.toThrow(/tenant ID/);
    await saveOAuthApp(ctx, "microsoft", { tenantId: "contoso.onmicrosoft.com" });
    const id = (await createMigration(ctx, { name: "Tenant", provider: "microsoft", authMode: "service" })).id;
    mailboxes["outlook.office365.com|amy@contoso.example"] = { token: (cfg) => cfg.accessToken === "ms-app-token", folders: [folder("INBOX", undefined, []), folder("Calendar", undefined, [])] };
    tokenCalls.length = 0;
    const r = await testConnection(ctx, id, { username: "amy@contoso.example" });
    expect(r.folders).toEqual([{ path: "INBOX", copy: true, note: "Inbox" }, { path: "Calendar", copy: false, note: "Not a mail folder" }]);
    expect(tokenCalls[0]).toMatchObject({ url: "https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token", form: { grant_type: "client_credentials", scope: "https://outlook.office365.com/.default", client_id: "ms-client" } });
    await saveOAuthApp(ctx, "microsoft", { tenantId: "" }); // back to "common" for people's own imports below
  });

  it("speaks XOAUTH2 to a real IMAP connection", async () => {
    let seen = "";
    const srv = net.createServer((sock) => {
      sock.write("* OK fake IMAP ready\r\n");
      let buf = "";
      sock.on("data", (d) => {
        buf += d.toString("latin1");
        let i: number;
        while ((i = buf.indexOf("\r\n")) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 2);
          const [tag, cmd, , arg] = line.split(" ");
          if (/^CAPABILITY$/i.test(cmd ?? "")) sock.write(`* CAPABILITY IMAP4rev1 AUTH=XOAUTH2 SASL-IR\r\n${tag} OK done\r\n`);
          else if (/^AUTHENTICATE$/i.test(cmd ?? "")) { seen = Buffer.from(arg ?? "", "base64").toString(); sock.write(seen.includes("Bearer good-token") ? `${tag} OK authenticated\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`); }
          else if (/^LOGOUT$/i.test(cmd ?? "")) { sock.write(`* BYE\r\n${tag} OK bye\r\n`); sock.end(); }
          else if (/^LOGIN$/i.test(cmd ?? "")) sock.write(`${tag} NO passwords not accepted\r\n`);
          else sock.write(`${tag} OK done\r\n`);
        }
      });
    });
    const port = await new Promise<number>((res) => srv.listen(0, "127.0.0.1", () => res((srv.address() as net.AddressInfo).port)));
    servers.push(srv);
    process.env.MIGRATION_ALLOW_PLAINTEXT = "true";
    const src = await imapSource({ host: "127.0.0.1", port, secure: false, username: "ben@old.example", password: "", accessToken: "good-token" });
    expect(seen).toBe("user=ben@old.example\x01auth=Bearer good-token\x01\x01");
    await src.close();
    await expect(imapSource({ host: "127.0.0.1", port, secure: false, username: "ben@old.example", password: "", accessToken: "bad-token" })).rejects.toThrow(SourceAuthError);
    delete process.env.MIGRATION_ALLOW_PLAINTEXT;
  });
});

describe("people importing their own mailbox", () => {
  it("Import from Outlook.com: a one-time import over the organization's app, Exchange folders mapped", async () => {
    const ctx = await requireMailbox(benUser, benMb, "admin");
    expect((await listAccounts(benMb)).providers).toEqual(["microsoft"]); // Google's app doesn't allow people's own imports
    await expect(startProviderImport(ctx, benUser, { provider: "google" })).rejects.toThrow(/doesn't allow importing/);
    await expect(startProviderImport(ctx, benUser, { provider: "microsoft", mode: "once", initialSync: "new" })).rejects.toThrow(/one-time import/);
    const { url } = await startProviderImport(ctx, benUser, { provider: "microsoft", mode: "once", initialSync: "all", folderScope: "all", deliverTo: "inbox" });
    expect(url).toMatch(/^https:\/\/login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/authorize\?/);
    expect(new URL(url).searchParams.get("scope")).toContain("IMAP.AccessAsUser.All");
    mailboxes["outlook.office365.com|cy@outlook.example"] = {
      token: (cfg) => /^at-\d+$/.test(cfg.accessToken ?? ""),
      folders: [folder("INBOX", undefined, [{ uid: 1, raw: eml("From Outlook", "ol-1"), flags: [] }]), folder("Sent Items", undefined, [{ uid: 1, raw: eml("Outlook sent", "ol-2"), flags: ["\\Seen"] }]), folder("Calendar", undefined, [{ uid: 1, raw: eml("Not mail", "ol-3"), flags: [] }]), folder("Projects", undefined, [{ uid: 1, raw: eml("Project mail", "ol-4"), flags: [] }])],
    };
    const back = await callback("ben", url, "code-cy-ms");
    expect(back.pathname).toBe("/mail");
    expect(Object.fromEntries(back.searchParams)).toMatchObject({ settings: "external", oauth: "ok" });
    const [acct] = (await listAccounts(benMb)).accounts;
    expect(acct).toMatchObject({ email: "cy@outlook.example", authKind: "oauth", oauthProvider: "microsoft", mode: "once", host: "outlook.office365.com" });
    await drainJobs();
    const after = (await listAccounts(benMb)).accounts[0]!;
    expect(after).toMatchObject({ status: "done", messagesImported: 3, lastError: null });
    const mine = await messagesIn(benMb);
    expect(mine.find((m) => m.subject === "Outlook sent")?.folder).toBe("Sent Items");
    expect(mine.find((m) => m.subject === "Project mail")?.folder).toBe("Projects");
    expect(mine.some((m) => m.subject === "Not mail")).toBe(false);
    // Finished: no further runs are scheduled.
    const { rows } = await getPool().query(`select count(*)::int n from jobs where queue = 'external.sync' and status = 'pending'`);
    expect(rows[0].n).toBe(0);
    const audit = await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "user.external_account_add"));
    expect(audit.at(-1)!.meta).toMatchObject({ provider: "microsoft", mode: "once" });
  });

  it("turning off people's imports pauses the account at its next run", async () => {
    const ctx = await adminContext(annUser);
    const id = (await listAccounts(benMb)).accounts[0]!.id;
    await getDb().update(schema.externalAccounts).set({ status: "active" }).where(eq(schema.externalAccounts.id, id));
    await saveOAuthApp(ctx, "microsoft", { allowUserImport: false });
    await (await import("@/server/mail/external-sync")).syncNow(benMb, id);
    await drainJobs();
    expect((await listAccounts(benMb)).accounts[0]).toMatchObject({ status: "paused", lastError: "Your organization turned off importing from this provider" });
    expect((await listAccounts(benMb)).providers).toEqual([]);
  });
});

describe("POP3 accounts", () => {
  let popPort = 0, remoteMb = "";
  let n = 0;
  const remoteMail = (subject: string) => ingestRaw(Buffer.from(`From: Far <x@far.example>\r\nTo: me@pop.test\r\nSubject: ${subject}\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <p-${++n}@far>\r\n\r\nhi\r\n`),
    { mailFrom: "x@far.example", rcptTo: ["me@pop.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
  /** Mail still in the POP3 account (its Inbox; the server moves deleted mail to Trash). */
  const remoteCount = async () => (await getDb().select({ id: schema.messages.id }).from(schema.messages).innerJoin(schema.folders, eq(schema.folders.id, schema.messages.folderId))
    .where(and(eq(schema.messages.mailboxId, remoteMb), eq(schema.folders.kind, "inbox")))).length;
  const account = (extra: Record<string, unknown> = {}) => ({ protocol: "pop3", email: "me@pop.test", host: "127.0.0.1", port: popPort, secure: false, username: "me@pop.test", password: PW, initialSync: "all", ...extra });

  beforeAll(async () => {
    const remote = await register({ orgName: "Pop", domain: "pop.test", localPart: "me", displayName: "Pop me", password: PW }, client);
    remoteMb = (await listAccessibleMailboxes(remote.user.id))[0]!.id;
    await updateClientSettings(remote.user.id, { popEnabled: true, popDeleteAction: "trash" });
    const s = createPop3Server({ allowPlaintext: true });
    popPort = await new Promise<number>((res) => s.listen(0, "127.0.0.1", () => res((s.address() as net.AddressInfo).port)));
    servers.push(s);
    await getDb().delete(schema.externalAccounts).where(eq(schema.externalAccounts.mailboxId, benMb));
  });

  it("refuses internal addresses unless allowed", async () => {
    const ctx = await requireMailbox(benUser, benMb, "admin");
    delete process.env.MIGRATION_ALLOW_PRIVATE_HOSTS;
    try { await expect(addAccount(ctx, benUser, account())).rejects.toThrow(/private or internal network/); } finally { process.env.MIGRATION_ALLOW_PRIVATE_HOSTS = "true"; }
  });

  it("one-time import into a chosen folder, deleting from the server when no copy is to be left", async () => {
    const ctx = await requireMailbox(benUser, benMb, "admin");
    await remoteMail("Pop one"); await remoteMail("Pop two");
    const target = (await getDb().insert(schema.folders).values({ mailboxId: benMb, name: "From POP", kind: "custom", position: 1000 }).returning())[0]!;
    await expect(addAccount(ctx, benUser, account({ deliverTo: annMb }))).rejects.toThrow(/Choose your Inbox/);
    const a = await addAccount(ctx, benUser, account({ deliverTo: target.id, mode: "once", leaveOnServer: false }));
    expect(a).toMatchObject({ targetFolderName: "From POP", mode: "once", leaveOnServer: false });
    await drainJobs();
    const mine = (await messagesIn(benMb)).filter((m) => m.folder === "From POP").map((m) => m.subject).sort();
    expect(mine).toEqual(["Pop one", "Pop two"]);
    expect(await remoteCount()).toBe(0); // deleted on the server after copying
    expect((await listAccounts(benMb)).accounts.find((x) => x.id === a.id)).toMatchObject({ status: "done" });
    await getDb().delete(schema.externalAccounts).where(eq(schema.externalAccounts.id, a.id));
  });

  it("leaves mail on the server by default, and backs off after repeated failures with a visible error", async () => {
    const ctx = await requireMailbox(benUser, benMb, "admin");
    await remoteMail("Pop three");
    const a = await addAccount(ctx, benUser, account({ deliverTo: "inbox" }));
    expect(a).toMatchObject({ leaveOnServer: true, mode: "periodic" });
    await drainJobs(1);
    expect(await remoteCount()).toBe(1);
    // The server goes away: each failed run waits twice as long, and says so.
    await getDb().update(schema.externalAccounts).set({ port: 1 }).where(eq(schema.externalAccounts.id, a.id));
    const runOnce = async () => {
      await getPool().query(`update jobs set run_at = now() where status = 'pending' and queue = 'external.sync'`);
      for (const j of await claimJobs(["external.sync"], "test", 5)) await runJob(j, handlers[j.queue]!);
      const row = (await getDb().query.externalAccounts.findFirst({ where: eq(schema.externalAccounts.id, a.id) }))!;
      const { rows } = await getPool().query(`select run_at from jobs where queue = 'external.sync' and status = 'pending' and dedupe_key = $1`, [`ext:${a.id}`]);
      return { row, waitMin: Math.round((new Date(rows[0].run_at).getTime() - Date.now()) / 60_000) };
    };
    const first = await runOnce();
    expect(first.row).toMatchObject({ failCount: 1, status: "active" });
    expect(first.row.lastError).toMatch(/Trying again in 10 minutes\.$/);
    expect(first.waitMin).toBe(10);
    const second = await runOnce();
    expect(second.row.failCount).toBe(2);
    expect(second.row.lastError).toMatch(/Trying again in 20 minutes\.$/);
    expect(second.waitMin).toBe(20);
    expect(backoffMinutes(10, 20)).toBe(24 * 60);
    // Back again: the count starts over.
    await getDb().update(schema.externalAccounts).set({ port: popPort }).where(eq(schema.externalAccounts.id, a.id));
    const ok = await runOnce();
    expect(ok.row).toMatchObject({ failCount: 0, lastError: null });
  });
});
