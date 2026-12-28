import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { beginTotpSetup, completeMfa, confirmTotpSetup, createSession, login, register, resolveSession } from "@/server/auth/service";
import { passkeyRegistrationOptions, regenerateRecoveryCodes, removeTotp } from "@/server/auth/mfa";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { totp, hashToken } from "@/server/security/crypto";
import { getDb, getPool, schema } from "@/server/db";
import { assertUploadRoom, pruneUnattachedUploads } from "@/server/mail/pending-uploads";
import { appendChunk, createPstImport } from "@/server/mail/pst-import";
import { createFeed, feedResponse } from "@/server/apps/calendar-feed";
import { createShare, viewShare } from "@/server/mail/share";
import { ingestRaw } from "@/server/mail/ingest";
import { listMessages, listQuerySchema } from "@/server/mail/mailbox-service";
import { withoutOperators } from "@/server/mail/search-query";
import { takeShared } from "@/server/platform/shared-rate-limit";
import { autodiscoverAddress } from "@/server/access/autoconfig";

const PW = "a-very-strong-password-1!";
const client = { ip: "198.51.100.10", userAgent: "vitest" };
let ann: MailboxContext, annId: string;
let ssoId: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Ten", domain: "ten.test", localPart: "ann", displayName: "Ann", password: PW }, client);
  annId = r.user.id;
  ann = await requireMailbox(annId, (await listAccessibleMailboxes(annId))[0]!.id, "send");
  const s = await register({ orgName: "Sso", domain: "sso10.test", localPart: "sam", displayName: "Sam", password: PW }, client);
  ssoId = s.user.id;
  await getDb().update(schema.users).set({ passwordHash: "!sso" }).where(eq(schema.users.id, ssoId)); // as created by single sign-on
});

describe("M1: two-factor changes on accounts without a password need a recent sign-in", () => {
  it("refuses an old session and allows a fresh one", async () => {
    const { session } = await createSession(ssoId, client, false);
    await getPool().query("update sessions set created_at = now() - interval '1 hour' where id = $1", [session.id]);
    await expect(passkeyRegistrationOptions(ssoId, session.id, undefined)).rejects.toThrow(/sign in again/);
    await expect(removeTotp(ssoId, undefined, session.id)).rejects.toThrow(/sign in again/);
    await expect(removeTotp(ssoId, undefined)).rejects.toThrow(/sign in again/); // no session given: no proof either
    const fresh = await createSession(ssoId, client, false);
    expect((await passkeyRegistrationOptions(ssoId, fresh.session.id, undefined)).challenge).toBeTruthy();
    // With two-factor on, new recovery codes need the same.
    await getDb().update(schema.users).set({ totpEnabledAt: new Date() }).where(eq(schema.users.id, ssoId));
    await expect(regenerateRecoveryCodes(ssoId, undefined, session.id)).rejects.toThrow(/sign in again/);
    expect(await regenerateRecoveryCodes(ssoId, undefined, fresh.session.id)).toHaveLength(10);
    await getDb().update(schema.users).set({ totpEnabledAt: null, recoveryCodesHash: null }).where(eq(schema.users.id, ssoId));
  });

  it("still asks accounts with a password for it, even right after signing in", async () => {
    const { session } = await createSession(annId, client, false);
    await expect(passkeyRegistrationOptions(annId, session.id, undefined)).rejects.toThrow(/Password is incorrect/);
    expect((await passkeyRegistrationOptions(annId, session.id, PW)).challenge).toBeTruthy();
  });
});

describe("L1: completing two-factor issues a new session token", () => {
  it("a pending sign-in lasts 10 minutes; the finished one gets a new token and the full lifetime", async () => {
    const { secret } = await beginTotpSetup(annId);
    await confirmTotpSetup(annId, totp(secret));
    const p = await login("ann@ten.test", PW, client);
    expect(p.status).toBe("mfa_required");
    const pending = await getDb().query.sessions.findFirst({ where: eq(schema.sessions.tokenHash, hashToken(p.token)) });
    expect(pending!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(10 * 60_000 + 1000);
    const token = await completeMfa(p.token, totp(secret));
    expect(token).not.toBe(p.token);
    expect(await resolveSession(p.token)).toBeNull();
    const s = await resolveSession(token);
    expect(s?.sessionId).toBe(pending!.id);
    const done = await getDb().query.sessions.findFirst({ where: eq(schema.sessions.id, pending!.id) });
    expect(done!.expiresAt.getTime() - Date.now()).toBeGreaterThan(29 * 24 * 3600_000);
    await getDb().update(schema.users).set({ totpEnabledAt: null, totpSecretEnc: null, recoveryCodesHash: null }).where(eq(schema.users.id, annId));
  });
});

describe("M2: uploads not in a message", () => {
  it("are limited by the mailbox's free space and deleted after a day", async () => {
    const add = (size: number, age = "0 hours") => getPool().query(
      `insert into attachments (mailbox_id, filename, content_type, size_bytes, blob_key, created_at) values ($1, 'f', 'text/plain', $2, 'k', now() - $3::interval) returning id`, [ann.mailboxId, size, age]);
    await getPool().query("update mailboxes set quota_bytes = used_bytes + 1000000 where id = $1", [ann.mailboxId]);
    await add(900_000);
    await expect(assertUploadRoom(ann.mailboxId, 200_000)).rejects.toThrow(/There isn't room/);
    await assertUploadRoom(ann.mailboxId, 50_000);
    const old = (await add(10, "2 days")).rows[0].id as string;
    const kept = (await add(10, "3 days")).rows[0].id as string;
    await getPool().query(`insert into mail_merges (mailbox_id, name, from_address, subject, html, attachment_ids) values ($1, 'm', 'ann@ten.test', 's', 'h', $2::jsonb)`, [ann.mailboxId, JSON.stringify([kept])]);
    expect(await pruneUnattachedUploads()).toBeGreaterThanOrEqual(1);
    const left = (await getPool().query("select id from attachments where mailbox_id = $1 and message_id is null", [ann.mailboxId])).rows.map((r) => r.id);
    expect(left).not.toContain(old);
    expect(left).toContain(kept); // an unfinished mail merge still needs it
    expect(left).toHaveLength(2);
    await getPool().query("delete from attachments where mailbox_id = $1 and message_id is null", [ann.mailboxId]);
    await getPool().query("update mailboxes set quota_bytes = 10737418240 where id = $1", [ann.mailboxId]);
  });
});

describe("M3: PST imports", () => {
  it("must fit in the mailbox's free space, and a chunk is appended once however often it is sent", async () => {
    await getPool().query("update mailboxes set quota_bytes = used_bytes + 100000 where id = $1", [ann.mailboxId]);
    await expect(createPstImport(ann, annId, { fileName: "big.pst", sizeBytes: 200_000, folderId: null })).rejects.toThrow(/larger than the free space/);
    const imp = await createPstImport(ann, annId, { fileName: "small.pst", sizeBytes: 4000, folderId: null });
    const chunk = Buffer.alloc(1000, 1);
    const results = await Promise.all([1, 2, 3, 4].map(() => appendChunk(ann, imp.id, 0, chunk)));
    expect(results.map((r) => r.receivedBytes).sort()).toEqual([1000, 1000, 1000, 1000]);
    const row = await getDb().query.mailImports.findFirst({ where: eq(schema.mailImports.id, imp.id) });
    expect(row!.receivedBytes).toBe(1000);
    await getPool().query("update mailboxes set quota_bytes = 10737418240 where id = $1", [ann.mailboxId]);
  });

  it("follows PST_IMPORT_MAX_BYTES", async () => {
    process.env.PST_IMPORT_MAX_BYTES = "1000";
    try {
      await expect(createPstImport(ann, annId, { fileName: "x.pst", sizeBytes: 5000, folderId: null })).rejects.toThrow(/larger than this server allows/);
    } finally {
      delete process.env.PST_IMPORT_MAX_BYTES;
    }
  });
});

describe("M4: calendar subscription links", () => {
  it("stop working while the owner is suspended", async () => {
    const [cal] = await getDb().insert(schema.calendars).values({ userId: annId, name: "Work" }).returning();
    const { url } = await createFeed(annId, cal!.id, "busy");
    const file = url.split("/").pop()!;
    expect((await feedResponse(file)).status).toBe(200);
    await getDb().update(schema.orgMembers).set({ status: "suspended" }).where(eq(schema.orgMembers.userId, annId));
    expect((await feedResponse(file)).status).toBe(404);
    await getDb().update(schema.orgMembers).set({ status: "active" }).where(eq(schema.orgMembers.userId, annId));
    await getDb().update(schema.users).set({ status: "suspended" }).where(eq(schema.users.id, annId));
    expect((await feedResponse(file)).status).toBe(404);
    await getDb().update(schema.users).set({ status: "active" }).where(eq(schema.users.id, annId));
    expect((await feedResponse(file)).status).toBe(200);
  });
});

describe("L2: message links", () => {
  it("stop working when the mailbox is disabled or the person who shared it is suspended", async () => {
    const raw = ["From: x@far.example", "To: ann@ten.test", "Subject: Shared one", "Message-ID: <r10s@far>", "", "Hello."].join("\r\n");
    await ingestRaw(Buffer.from(raw), { mailFrom: "x@far.example", rcptTo: ["ann@ten.test"] }, { authenticator: async () => ({}) });
    const msg = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ann.mailboxId), eq(schema.messages.subject, "Shared one")) });
    const { url } = await createShare(ann, annId, msg!.id, { access: "org" });
    const token = url.split("/share/")[1]!;
    expect(await viewShare(token, { userId: annId })).toContain("Hello.");
    await getDb().update(schema.mailboxes).set({ disabledAt: new Date() }).where(eq(schema.mailboxes.id, ann.mailboxId));
    await expect(viewShare(token, { userId: annId })).rejects.toThrow(/not found/i);
    await getDb().update(schema.mailboxes).set({ disabledAt: null }).where(eq(schema.mailboxes.id, ann.mailboxId));
    await getDb().update(schema.users).set({ status: "suspended" }).where(eq(schema.users.id, annId));
    await expect(viewShare(token, null)).rejects.toThrow(/not found/i);
    await getDb().update(schema.users).set({ status: "active" }).where(eq(schema.users.id, annId));
    expect(await viewShare(token, { userId: annId })).toContain("Hello.");
  });
});

describe("L4 / L6: listing and searching", () => {
  it("answers a damaged cursor with invalid_input, and refuses more than 10 search terms", async () => {
    const q = (extra: Record<string, unknown>) => listQuerySchema.parse({ view: "all", ...extra });
    await expect(listMessages(ann.mailboxId, q({ cursor: "not-a-cursor" }))).rejects.toMatchObject({ code: "invalid_input" });
    const bad = Buffer.from(JSON.stringify(["2026-01-01T00:00:00Z", "x' or 1=1"])).toString("base64url");
    await expect(listMessages(ann.mailboxId, q({ cursor: bad }))).rejects.toMatchObject({ code: "invalid_input" });
    const badDate = Buffer.from(JSON.stringify(["yesterday", "00000000-0000-4000-8000-000000000000"])).toString("base64url");
    await expect(listMessages(ann.mailboxId, q({ cursor: badDate }))).rejects.toMatchObject({ code: "invalid_input" });
    await expect(listMessages(ann.mailboxId, q({ q: "a b c d e f g h i j k" }))).rejects.toThrow(/at most 10 search terms/);
    expect((await listMessages(ann.mailboxId, q({ q: "hello from:x" }))).items).toBeDefined();
  });
});

describe("L5: shared folder searches", () => {
  it("leave out the owner's tags", () => {
    expect(withoutOperators('invoice tag:secret -label:"Board pay" from:x', ["tag", "label"])).toBe("invoice from:x");
    expect(withoutOperators("tag:x", ["tag", "label"])).toBe("");
  });
});

describe("L7: shared rate limits", () => {
  it("are counted in the database", async () => {
    const key = `k-${Date.now()}`;
    const results: boolean[] = [];
    for (let i = 0; i < 5; i++) results.push(await takeShared("test", key, 3, 60_000));
    expect(results).toEqual([true, true, true, false, false]);
    const { rows } = await getPool().query("select sum(hits)::int as n from rate_limit_counters where bucket = 'test'");
    expect(rows[0].n).toBe(5);
  });
});

describe("L9: Autodiscover", () => {
  it("answers only plain addresses", () => {
    expect(autodiscoverAddress("<EMailAddress>ann@ten.test</EMailAddress>")).toBe("ann@ten.test");
    expect(autodiscoverAddress("<EMailAddress>a>b@ten.test</EMailAddress>")).toBeNull();
    expect(autodiscoverAddress("<EMailAddress>a&amp;b@ten.test</EMailAddress>")).toBeNull();
  });
});
