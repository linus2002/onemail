/**
 * Ninth audit, admin console and organization security: journaling address, invitations with admin roles,
 * directory settings, the allowed-IP list, audit entries of people's own security changes, migration targets and
 * errors, scoped roles, restoring administrators, SCIM on administrators, the reduced people list, claiming a domain
 * someone else never verified, scheduled mail of a suspended person, and creating the first organization.
 */
import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { createSession, register, revokeOtherSessions } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation, deleteUser, updateUser } from "@/server/admin/admin";
import { assignRole, createRole, updateRole } from "@/server/admin/roles";
import { restoreDeletedUser } from "@/server/admin/backups";
import { addAccounts, CONNECT_FAILED, testConnection } from "@/server/admin/migration";
import { setSourceFactory } from "@/server/migration/source";
import { saveDirectoryConfig } from "@/server/directory/sync";
import { patchUser } from "@/server/directory/scim";
import { claimTokenFor, claimUnverifiedDomain } from "@/server/admin/domain-dns";
import { createFirstOrganization, firstOrgInputFromEnv } from "@/server/admin/first-org";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { SEND_SENDER_INACTIVE } from "@/server/mail/sender-active";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
let orgId = "", domainId = "";

async function call(who: string, method: string, url: string, body?: unknown) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, {
    method, headers: { cookie: `rm_session=${tokens[who]}`, origin: "http://localhost:3000", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(req, url.split("?")[0]!.split("/"));
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const notificationsOf = async (userId: string) => (await getDb().select({ title: schema.notifications.title, kind: schema.notifications.kind }).from(schema.notifications).where(eq(schema.notifications.userId, userId)));
const mailboxOf = async (userId: string) => (await listAccessibleMailboxes(userId))[0]!.id;

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Nine", domain: "nine.test", localPart: "sup", displayName: "Sue Per", password: PW }, client);
  ids.sup = r.user.id; orgId = r.org.id;
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  const sup = await adminContext(ids.sup);
  const join = async (key: string, role: "admin" | "user" = "user") => {
    const inv = await createInvitation(sup, { displayName: key, localPart: key, domainId, role });
    ids[key] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  };
  await join("adm", "admin");
  await join("adm2", "admin");
  await join("pat");
  await join("rep");
  await join("mig");
  await join("sched");
  await assignRole(sup, ids.rep!, (await createRole(sup, { name: "Reports only", permissions: ["reports"] })).id);
  await assignRole(sup, ids.mig!, (await createRole(sup, { name: "Movers", permissions: ["migration"] })).id);
  for (const k of Object.keys(ids)) tokens[k] = (await createSession(ids[k]!, client, false)).token;
});
afterAll(() => setSourceFactory(null));

describe("journaling address (H1)", () => {
  it("an administrator without eDiscovery can't choose the archive address", async () => {
    const r = await call("adm", "PUT", "admin/retention/journal", { address: "me@gmail.example", scope: "all" });
    expect(r.status).toBe(403);
    expect((await call("adm", "GET", "admin/retention/journal")).json).toMatchObject({ address: null, canChangeAddress: false });
  });

  it("the super admin can, and is told; others may change the scope or turn it off, and the super admin hears of it", async () => {
    const r = await call("sup", "PUT", "admin/retention/journal", { address: "vault@archive.example", scope: "all" });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ address: "vault@archive.example", canChangeAddress: true });
    expect((await notificationsOf(ids.sup!)).map((n) => n.title)).toContain("Journaling now sends a copy of the organization's mail to vault@archive.example");
    expect((await call("adm", "PUT", "admin/retention/journal", { address: "vault@archive.example", scope: "external" })).status).toBe(200);
    expect((await call("adm", "PUT", "admin/retention/journal", { address: "other@archive.example", scope: "external" })).status).toBe(403);
    expect((await call("adm", "PUT", "admin/retention/journal", { address: null, scope: "all" })).status).toBe(200);
    expect((await notificationsOf(ids.sup!)).map((n) => n.title)).toContain("Journaling was turned off (it sent copies to vault@archive.example)");
  });
});

describe("invitations with a custom admin role (H2, L6)", () => {
  it("an administrator can't resend an invitation for an eDiscovery role", async () => {
    const sup = await adminContext(ids.sup!);
    const role = await createRole(sup, { name: "Investigators", permissions: ["ediscovery"] });
    const inv = await createInvitation(sup, { displayName: "Ivy", localPart: "ivy", domainId, role: "user" }, { customRoleId: role.id });
    const resend = await call("adm", "POST", `admin/invitations/${inv.id}/resend`);
    expect(resend.status).toBe(403);
    expect(resend.json.url).toBeUndefined();
    // Revoking it is allowed (it only takes access away): tests/r10-admin.test.ts.
    const ok = await call("sup", "POST", `admin/invitations/${inv.id}/resend`);
    expect(ok.status).toBe(200);
    expect(ok.json.url).toMatch(/\/invite\//);
  });

  it("a role that gained eDiscovery after an administrator's invitation isn't given at acceptance", async () => {
    const sup = await adminContext(ids.sup!), adm = await adminContext(ids.adm!);
    const role = await createRole(sup, { name: "Help desk", permissions: ["users"] });
    const inv = await createInvitation(adm, { displayName: "Hal", localPart: "hal", domainId, role: "user" }, { customRoleId: role.id });
    await updateRole(sup, role.id, { permissions: ["users", "ediscovery"] });
    const { user } = await acceptInvitation(inv.url.split("/").pop()!, { password: PW });
    const m = await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, user.id) });
    expect(m!.customRoleId).toBeNull();
    // Still given when the inviter could give it.
    const role2 = await createRole(sup, { name: "Desk two", permissions: ["users"] });
    const inv2 = await createInvitation(adm, { displayName: "Hil", localPart: "hil", domainId, role: "user" }, { customRoleId: role2.id });
    const { user: u2 } = await acceptInvitation(inv2.url.split("/").pop()!, { password: PW });
    expect((await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, u2.id) }))!.customRoleId).toBe(role2.id);
  });
});

describe("directory settings (H3)", () => {
  const base = { preset: "ad", url: "ldaps://dc1.nine.test", bindDn: "CN=sync,DC=nine,DC=test", baseDn: "DC=nine,DC=test", enabled: false };
  it("asks for the service password again when the server, the account or StartTLS changes", async () => {
    await saveDirectoryConfig(orgId, ids.adm!, { ...base, bindPassword: "dir-secret" });
    expect((await notificationsOf(ids.sup!)).map((n) => n.title)).toContain("Directory sync now uses the server ldaps://dc1.nine.test");
    await expect(saveDirectoryConfig(orgId, ids.adm!, { ...base, url: "ldaps://evil.example" })).rejects.toThrow(/password again/);
    await expect(saveDirectoryConfig(orgId, ids.adm!, { ...base, bindDn: "CN=other,DC=nine,DC=test" })).rejects.toThrow(/password again/);
    await expect(saveDirectoryConfig(orgId, ids.adm!, { ...base, url: "ldap://dc1.nine.test", startTls: true })).rejects.toThrow(/password again/);
    // Same server and account: the saved password is kept.
    await expect(saveDirectoryConfig(orgId, ids.adm!, { ...base, intervalHours: 12 })).resolves.toMatchObject({ url: base.url });
    await expect(saveDirectoryConfig(orgId, ids.adm!, { ...base, url: "ldaps://dc2.nine.test", bindPassword: "dir-secret" })).resolves.toMatchObject({ url: "ldaps://dc2.nine.test" });
  });

  it("refuses plain ldap:// without StartTLS in production", async () => {
    const prev = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = "production";
    try {
      await expect(saveDirectoryConfig(orgId, ids.adm!, { ...base, url: "ldap://dc1.nine.test", bindPassword: "x" })).rejects.toThrow(/ldaps:\/\/ or turn on StartTLS/);
    } finally { (process.env as Record<string, string | undefined>).NODE_ENV = prev; }
  });
});

describe("allowed IP addresses (M1)", () => {
  it("only the super admin changes them; other settings still save", async () => {
    const cur = (await call("adm", "GET", "admin/security")).json;
    expect(cur.canChangeIp).toBe(false);
    // Whatever another administrator's page sends for the list, the stored one stays (tests/r10-admin.test.ts L2).
    const locked = await call("adm", "PUT", "admin/security", { ...cur.settings, ipRestriction: { enabled: true, allowed: ["127.0.0.1", "203.0.113.0/24"] } });
    expect(locked.status).toBe(200);
    expect(locked.json.ipRestriction).toEqual(cur.settings.ipRestriction);
    const other = await call("adm", "PUT", "admin/security", { ...cur.settings, password: { ...cur.settings.password, minLength: 12 } });
    expect(other.status).toBe(200);
  });
});

describe("people's own security changes are in the organization's audit log (M2)", () => {
  it("records the organization", async () => {
    const keep = (await createSession(ids.pat!, client, false)).session.id;
    await createSession(ids.pat!, client, false);
    await revokeOtherSessions(ids.pat!, keep);
    const row = await getDb().query.auditLogs.findFirst({ where: and(eq(schema.auditLogs.action, "user.sessions_sign_out_others"), eq(schema.auditLogs.actorUserId, ids.pat!)) });
    expect(row?.orgId).toBe(orgId);
  });
});

describe("migration (M3)", () => {
  it("a custom role can't import into an administrator's mailbox, and connection errors are generic", async () => {
    const [mig] = await getDb().insert(schema.migrations).values({ orgId, name: "Old server", host: "imap.old.example", port: 993, secure: true, options: {}, createdBy: ids.sup! }).returning();
    const ctx = await adminContext(ids.mig!);
    await expect(addAccounts(ctx, mig!.id, [{ username: "x", password: "y", mailboxId: await mailboxOf(ids.sup!) }])).rejects.toThrow(/admin access/);
    await expect(addAccounts(ctx, mig!.id, [{ username: "p", password: "y", mailboxId: await mailboxOf(ids.pat!) }])).resolves.toMatchObject({ added: 1 });
    setSourceFactory(async () => { throw new Error("Could not connect (ECONNREFUSED 10.0.0.5:22)"); });
    const r = await testConnection(ctx, mig!.id, { username: "p", password: "y" });
    expect(r).toMatchObject({ ok: false, error: CONNECT_FAILED });
  });
});

describe("scoped roles (M4)", () => {
  it("can't include areas that act on the whole organization", async () => {
    const sup = await adminContext(ids.sup!);
    await expect(createRole(sup, { name: "Scoped groups", permissions: ["users", "groups"], scopeDomainIds: [domainId] })).rejects.toThrow(/whole organization/);
    const role = await createRole(sup, { name: "Scoped desk", permissions: ["users"], scopeDomainIds: [domainId] });
    await expect(updateRole(sup, role.id, { permissions: ["users", "ediscovery"] })).rejects.toThrow(/whole organization/);
    const open = await createRole(sup, { name: "Org groups", permissions: ["groups"] });
    await expect(updateRole(sup, open.id, { scopeDomainIds: [domainId] })).rejects.toThrow(/whole organization/);
  });
});

describe("restoring a deleted administrator (L1)", () => {
  it("only the super admin can", async () => {
    const sup = await adminContext(ids.sup!), adm = await adminContext(ids.adm!);
    await deleteUser(sup, ids.adm2!);
    await expect(restoreDeletedUser(adm, ids.adm2!)).rejects.toThrow(/Only the super admin/);
    await expect(restoreDeletedUser(sup, ids.adm2!)).resolves.toEqual({ ok: true });
  });
});

describe("SCIM on administrators (L2)", () => {
  it("leaves an administrator's name and directory id alone (a first directory id is stored, never replaced)", async () => {
    await patchUser(orgId, ids.sup!, { Operations: [{ op: "replace", path: "displayName", value: "Mallory" }, { op: "replace", path: "externalId", value: "first" }] });
    await patchUser(orgId, ids.sup!, { Operations: [{ op: "replace", path: "externalId", value: "evil" }] });
    const u = await getDb().query.users.findFirst({ where: eq(schema.users.id, ids.sup!) });
    expect(u!.displayName).toBe("Sue Per");
    expect(u!.scimExternalId).toBe("first");
    await patchUser(orgId, ids.pat!, { Operations: [{ op: "replace", path: "displayName", value: "Pat Renamed" }] });
    expect((await getDb().query.users.findFirst({ where: eq(schema.users.id, ids.pat!) }))!.displayName).toBe("Pat Renamed");
  });
});

describe("people list for roles without Users (L3)", () => {
  it("has only what pickers need", async () => {
    const r = await call("rep", "GET", "admin/users");
    expect(r.status).toBe(200);
    const row = r.json.find((u: { id: string }) => u.id === ids.pat);
    expect(row).toMatchObject({ email: "pat@nine.test", status: "active" });
    expect(row.mobilePhone).toBeUndefined();
    expect(row.mfa).toBeUndefined();
    expect(row.recovery).toBeUndefined();
    expect(row.forwarding).toBeUndefined();
    expect((await call("adm", "GET", "admin/users")).json.find((u: { id: string }) => u.id === ids.pat)).toHaveProperty("mfa");
  });
});

describe("claiming a domain another organization never verified (L4)", () => {
  it("takes over an unused, unverified claim once the TXT record is published; never a verified one", async () => {
    const other = await register({ orgName: "Squat", domain: "squat-home.test", localPart: "sq", displayName: "Sq", password: PW }, client);
    await getDb().insert(schema.domains).values({ orgId: other.org.id, name: "wanted.test", verificationToken: "bishnoi-verify=theirs" });
    const ctx = { orgId, userId: ids.sup! };
    const token = await claimTokenFor(orgId, "wanted.test");
    await expect(claimUnverifiedDomain(ctx, "wanted.test", { txt: async () => [] })).rejects.toThrow(token);
    const d = await claimUnverifiedDomain(ctx, "wanted.test", { txt: async () => [[token]] });
    expect(d.orgId).toBe(orgId);
    expect(d.verifiedAt).toBeTruthy();
    // A verified domain is never taken (taking over one that is in use: tests/r10-admin.test.ts).
    await getDb().update(schema.domains).set({ verifiedAt: new Date() }).where(eq(schema.domains.name, "squat-home.test"));
    await expect(claimUnverifiedDomain(ctx, "squat-home.test", { txt: async () => [[await claimTokenFor(orgId, "squat-home.test")]] })).rejects.toThrow(/already registered/);
  });
});

describe("scheduled mail of someone suspended", () => {
  it("goes back to Drafts instead of out", async () => {
    const mailboxId = await mailboxOf(ids.sched!);
    const mctx = await requireMailbox(ids.sched!, mailboxId, "send");
    const input: ComposeInput = { from: mctx.address, to: "friend@outside.example", cc: "", bcc: "", subject: "Later", html: "<p>later</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false } as ComposeInput;
    const { messageId } = await sendMessage(mctx, input, { undoSeconds: 0, scheduledAt: new Date(Date.now() + 3600_000) });
    await updateUser(await adminContext(ids.sup!), ids.sched!, { status: "suspended" });
    await drainJobs();
    const msg = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, messageId) });
    const folder = await getDb().query.folders.findFirst({ where: eq(schema.folders.id, msg!.folderId) });
    expect(folder!.kind).toBe("drafts");
    expect(await getDb().query.deliveries.findFirst({ where: eq(schema.deliveries.messageId, messageId) })).toBeUndefined();
    const n = await getDb().query.notifications.findFirst({ where: and(eq(schema.notifications.userId, ids.sched!), eq(schema.notifications.kind, "mail.send_failed")) });
    expect(n!.body).toContain(SEND_SENDER_INACTIVE);
  });
});

describe("creating the first organization", () => {
  it("reads the password from ADMIN_PASSWORD_FILE", () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), "rm-pw-")), "pw");
    writeFileSync(f, "from-a-file-password\n");
    expect(firstOrgInputFromEnv({ ORG_NAME: "X", ORG_DOMAIN: "x.test", ADMIN_PASSWORD_FILE: f }).password).toBe("from-a-file-password");
    expect(firstOrgInputFromEnv({ ADMIN_PASSWORD: "direct-password", ADMIN_PASSWORD_FILE: f }).password).toBe("direct-password");
  });

  it("makes only one organization when two runs race", async () => {
    await resetDb();
    const make = (d: string) => createFirstOrganization({ orgName: `Org ${d}`, domain: `${d}.test`, localPart: "admin", displayName: "Admin", password: PW });
    const results = await Promise.allSettled([make("one"), make("two")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await getDb().select().from(schema.organizations)).length).toBe(1);
  }, 120_000);
});
