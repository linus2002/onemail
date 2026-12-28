/**
 * Tenth audit, admin console and domains: acting on holders of a custom admin role that reaches beyond the actor,
 * mailboxes on unverified domains and claiming a domain (in use, at sign-up), whole-organization areas in scoped
 * roles, administrator invitations whose maker lost admin access, revoking invitations, settings saved one key at a
 * time, restoring custom-role holders, SCIM externalId, unencrypted directory connections, alerts to the super admin
 * (and their language), and whether a queued message may still be sent.
 */
import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation, deleteUser, updateUser } from "@/server/admin/admin";
import { assignRole, createRole, listRoles, updateRole } from "@/server/admin/roles";
import { addAlias, createGroup } from "@/server/admin/groups";
import { restoreDeletedUser } from "@/server/admin/backups";
import { adminResetLink } from "@/server/auth/recovery";
import { adminResetMfa } from "@/server/auth/mfa";
import { updateSecurity } from "@/server/admin/security";
import { updateSpamSettings } from "@/server/admin/policies";
import { claimTokenFor, claimUnverifiedDomain } from "@/server/admin/domain-dns";
import { createUser as scimCreateUser } from "@/server/directory/scim";
import { saveDirectoryConfig, testDirectory, directoryOverview } from "@/server/directory/sync";
import { setJournalSettings } from "@/server/mail/journal";
import { senderProblem, SEND_SENDER_NO_ACCESS } from "@/server/mail/sender-active";
import { updatePreferences } from "@/server/settings/preferences";
import { decryptSecret } from "@/server/security/crypto";
import { dispatch } from "@/server/api/router";
import { getDb, getPool, schema } from "@/server/db";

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
const notificationsOf = async (userId: string) => (await getDb().select({ title: schema.notifications.title, body: schema.notifications.body }).from(schema.notifications).where(eq(schema.notifications.userId, userId)));
const member = (userId: string) => getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) });
/** Runs fn with ALLOW_UNVERIFIED_DOMAIN_ACCOUNTS=false (the production default). */
async function strictDomains<T>(fn: () => Promise<T>): Promise<T> {
  const before = process.env.ALLOW_UNVERIFIED_DOMAIN_ACCOUNTS;
  process.env.ALLOW_UNVERIFIED_DOMAIN_ACCOUNTS = "false";
  try { return await fn(); } finally {
    if (before === undefined) delete process.env.ALLOW_UNVERIFIED_DOMAIN_ACCOUNTS; else process.env.ALLOW_UNVERIFIED_DOMAIN_ACCOUNTS = before;
  }
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Ten", domain: "ten.test", localPart: "sup", displayName: "Sue Per", password: PW }, client);
  ids.sup = r.user.id; orgId = r.org.id; domainId = r.domain.id;
  const sup = await adminContext(ids.sup);
  const join = async (key: string, role: "admin" | "user" = "user") => {
    const inv = await createInvitation(sup, { displayName: key, localPart: key, domainId, role });
    ids[key] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  };
  await join("adm", "admin");
  await join("adm2", "admin");
  await join("inv"); // eDiscovery role holder
  await join("desk"); // help-desk role holder
  await join("pat");
  const ediscovery = await createRole(sup, { name: "Investigators", permissions: ["ediscovery", "audit"] });
  const helpDesk = await createRole(sup, { name: "Help desk", permissions: ["users"] });
  await assignRole(sup, ids.inv!, ediscovery.id);
  await assignRole(sup, ids.desk!, helpDesk.id);
  for (const k of Object.keys(ids)) tokens[k] = (await createSession(ids[k]!, client, false)).token;
});

describe("acting on someone whose admin role reaches beyond the administrator (H1)", () => {
  it("a plain administrator can't take over an eDiscovery role holder's account", async () => {
    const adm = await adminContext(ids.adm!);
    const beyond = /super admin can manage someone whose admin role/;
    await expect(adminResetLink(adm, ids.inv!)).rejects.toThrow(beyond);
    await expect(adminResetMfa(adm, ids.inv!)).rejects.toThrow(beyond);
    await expect(updateUser(adm, ids.inv!, { status: "suspended" })).rejects.toThrow(beyond);
    await expect(deleteUser(adm, ids.inv!)).rejects.toThrow(beyond);
    for (const [method, url, body] of [
      ["POST", `admin/users/${ids.inv}/sign-out`, undefined], ["POST", `admin/users/${ids.inv}/password-reset`, undefined],
      ["POST", `admin/users/${ids.inv}/devices/abc`, { action: "wipe" }], ["POST", `admin/users/${ids.inv}/aliases`, { localPart: "inv2", domainId }],
      ["POST", `admin/users/${ids.inv}/require-password-change`, undefined], ["PATCH", `admin/users/${ids.inv}`, { displayName: "Renamed" }],
    ] as const) {
      const r = await call("adm", method, url, body);
      expect(r.status, `${method} ${url}`).toBe(403);
    }
    expect((await member(ids.inv!))!.status).toBe("active");
  });

  it("the super admin can; and a role within the administrator's own access is fine", async () => {
    const adm = await adminContext(ids.adm!), sup = await adminContext(ids.sup!);
    await expect(addAlias(adm, ids.desk!, { localPart: "help", domainId })).resolves.toEqual({ address: "help@ten.test" });
    expect((await call("adm", "POST", `admin/users/${ids.desk}/sign-out`)).status).toBe(200);
    const link = await adminResetLink(sup, ids.inv!);
    expect(link.url).toMatch(/reset-password/);
  });
});

describe("mailboxes on domains the organization hasn't verified (H2a)", () => {
  it("refuses invitations, groups, aliases and SCIM accounts on an unverified domain", async () => {
    const sup = await adminContext(ids.sup!);
    const [extra] = await getDb().insert(schema.domains).values({ orgId, name: "unverified-ten.test", verificationToken: "bishnoi-verify=x" }).returning();
    await strictDomains(async () => {
      await expect(createInvitation(sup, { displayName: "Z", localPart: "z", domainId: extra!.id, role: "user" })).rejects.toThrow(/Verify this domain/);
      await expect(createGroup(sup, { name: "Team", localPart: "team", domainId: extra!.id })).rejects.toThrow(/Verify this domain/);
      await expect(addAlias(sup, ids.pat!, { localPart: "pat", domainId: extra!.id })).rejects.toThrow(/Verify this domain/);
      await expect(scimCreateUser(orgId, { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "scim@unverified-ten.test", name: { givenName: "S", familyName: "C" } })).rejects.toThrow(/isn't verified yet/);
      // Once verified, it works.
      await getDb().update(schema.domains).set({ verifiedAt: new Date() }).where(eq(schema.domains.id, extra!.id));
      await expect(createInvitation(sup, { displayName: "Z", localPart: "z", domainId: extra!.id, role: "user" })).resolves.toMatchObject({ address: "z@unverified-ten.test" });
    });
  });

  it("a fresh sign-up still gets its owner's mailbox on its new, unverified domain", async () => {
    const r = await strictDomains(() => register({ orgName: "Fresh", domain: "fresh.test", localPart: "owner", displayName: "Owner", password: PW }, client));
    expect(r.mailbox.address).toBe("owner@fresh.test");
    expect(r.domain.verifiedAt).toBeNull();
  });
});

describe("claiming a domain another organization filled but never verified (H2b, L3, L4)", () => {
  it("moves the other organization's mailboxes, people, aliases and groups off it and tells its super admin", async () => {
    const squat = await register({ orgName: "Squatters", domain: "squat-ten.test", localPart: "boss", displayName: "Boss", password: PW }, client);
    const ssup = await adminContext(squat.user.id);
    const [wanted] = await getDb().insert(schema.domains).values({ orgId: squat.org.id, name: "wanted-ten.test", verificationToken: "bishnoi-verify=theirs" }).returning();
    const inv = await createInvitation(ssup, { displayName: "Mo", localPart: "mo", domainId: wanted!.id, role: "user" });
    const { user: mo } = await acceptInvitation(inv.url.split("/").pop()!, { password: PW });
    await addAlias(ssup, squat.user.id, { localPart: "boss", domainId: wanted!.id });
    await createGroup(ssup, { name: "All", localPart: "all", domainId: wanted!.id });
    const pending = await createInvitation(ssup, { displayName: "Pen", localPart: "pen", domainId: wanted!.id, role: "user" });
    const scoped = await createRole(ssup, { name: "Wanted desk", permissions: ["users"], scopeDomainIds: [wanted!.id] });

    const ctx = { orgId, userId: ids.sup! };
    const token = await claimTokenFor(orgId, "wanted-ten.test");
    expect(token).toMatch(/^bishnoi-verify=/);
    expect(await claimTokenFor(orgId, "wanted-ten.test")).toBe(token); // same value until it expires
    await expect(claimUnverifiedDomain(ctx, "wanted-ten.test", { txt: async () => [["bishnoi-verify=guess"]] })).rejects.toThrow(token);
    const d = await claimUnverifiedDomain(ctx, "wanted-ten.test", { txt: async () => [[token]] });
    expect(d).toMatchObject({ orgId, name: "wanted-ten.test" });
    expect(d.verifiedAt).toBeTruthy();

    const placeholder = "wanted-ten-test.squatters.invalid";
    const moUser = await getDb().query.users.findFirst({ where: eq(schema.users.id, mo.id) });
    expect(moUser!.email).toBe(`mo@${placeholder}`);
    expect(await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, `mo@${placeholder}`) })).toBeTruthy();
    expect(await getDb().query.mailboxAliases.findFirst({ where: eq(schema.mailboxAliases.address, `boss@${placeholder}`) })).toBeTruthy();
    expect(await getDb().query.mailGroups.findFirst({ where: eq(schema.mailGroups.address, `all@${placeholder}`) })).toBeTruthy();
    expect(await getDb().query.authTokens.findFirst({ where: eq(schema.authTokens.id, pending.id) })).toBeUndefined();
    const ph = await getDb().query.domains.findFirst({ where: eq(schema.domains.name, placeholder) });
    expect(ph!.orgId).toBe(squat.org.id);
    expect((await getDb().query.adminRoles.findFirst({ where: eq(schema.adminRoles.id, scoped.id) }))!.scopeDomainIds).toEqual([ph!.id]);
    expect((await notificationsOf(squat.user.id)).map((n) => n.title)).toContain("Another organization proved it owns wanted-ten.test and took it over");
    const audits = await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "admin.domain.claimed_elsewhere"));
    expect(audits.find((a) => a.orgId === squat.org.id)?.meta).toMatchObject({ mailboxes: 1, people: 1, groups: 1, invitationsRevoked: 1 });
  });
});

describe("claiming a domain at sign-up (H2c)", () => {
  it("tells the person which record to publish, then takes the domain over when they sign up again", async () => {
    const squat = await register({ orgName: "Early", domain: "early-ten.test", localPart: "e", displayName: "E", password: PW }, client);
    const input = { orgName: "Real owner", domain: "early-ten.test", localPart: "ceo", displayName: "Ceo", password: PW };
    let token = "";
    await register(input, client, { resolvers: { txt: async () => [] } }).catch((e: Error) => { token = /value (\S+), then sign up again/.exec(e.message)?.[1] ?? ""; });
    expect(token).toMatch(/^bishnoi-verify=/);
    // Someone else trying the same address with another password gets another value.
    let other = "";
    await register({ ...input, password: "another-strong-password" }, client, { resolvers: { txt: async () => [] } }).catch((e: Error) => { other = /value (\S+), then/.exec(e.message)?.[1] ?? ""; });
    expect(other).not.toBe(token);
    await expect(register({ ...input, password: "another-strong-password" }, client, { resolvers: { txt: async () => [[token]] } })).rejects.toThrow(/publish a TXT record/);
    const r = await register(input, client, { resolvers: { txt: async () => [[token]] } });
    expect(r.domain.verifiedAt).toBeTruthy();
    expect(r.mailbox.address).toBe("ceo@early-ten.test");
    expect((await getDb().query.users.findFirst({ where: eq(schema.users.id, squat.user.id) }))!.email).toBe("e@early-ten-test.early.invalid");
    // A verified domain is never offered.
    await expect(register({ ...input, orgName: "Third", localPart: "x" }, client, { resolvers: { txt: async () => [[token]] } })).rejects.toThrow(/already registered/);
  });
});

describe("scoped roles and whole-organization areas (M1, M2)", () => {
  it("refuses security, directory, domains, audit, policies and org with a scope", async () => {
    const sup = await adminContext(ids.sup!);
    for (const p of ["security", "directory", "domains", "audit", "policies", "org"] as const) {
      await expect(createRole(sup, { name: `Scoped ${p}`, permissions: ["users", p], scopeDomainIds: [domainId] })).rejects.toThrow(/only include Users and Reports/);
    }
  });

  it("a role saved before can still be renamed; the data step takes the areas out, audits it and flags the role", async () => {
    const sup = await adminContext(ids.sup!);
    const [old] = await getDb().insert(schema.adminRoles).values({ orgId, name: "Old scoped", permissions: ["users", "security", "audit"], readOnly: ["audit"], scopeDomainIds: [domainId] }).returning();
    await expect(updateRole(sup, old!.id, { name: "Old scoped (renamed)" })).resolves.toBeUndefined();
    await expect(updateRole(sup, old!.id, { permissions: ["users", "security"] })).rejects.toThrow(/only include Users and Reports/);
    // The migration's data step (drizzle/0113_r10_admin.sql), run again: it is safe to apply twice.
    const sqlText = readFileSync(path.resolve("drizzle/0113_r10_admin.sql"), "utf8");
    await getPool().query(sqlText);
    const row = await getDb().query.adminRoles.findFirst({ where: eq(schema.adminRoles.id, old!.id) });
    expect(row!.permissions).toEqual(["users"]);
    expect(row!.readOnly).toEqual([]);
    expect([...row!.removedPermissions].sort()).toEqual(["audit", "security"]);
    expect(await getDb().query.auditLogs.findFirst({ where: and(eq(schema.auditLogs.action, "admin.role.scope_adjusted"), eq(schema.auditLogs.targetId, old!.id)) })).toBeTruthy();
    const listed = (await listRoles(sup)).roles.find((r) => r.id === old!.id)!;
    expect(listed).toMatchObject({ adjusted: true });
    await updateRole(sup, old!.id, { permissions: ["users"] });
    expect((await listRoles(sup)).roles.find((r) => r.id === old!.id)).toMatchObject({ adjusted: false });
  });
});

describe("administrator invitations (M3, M4)", () => {
  it("is revoked when its maker is demoted, and makes only a user when its maker lost admin access meanwhile", async () => {
    const sup = await adminContext(ids.sup!), adm2 = await adminContext(ids.adm2!);
    const first = await createInvitation(adm2, { displayName: "A1", localPart: "a1", domainId, role: "admin" });
    const second = await createInvitation(adm2, { displayName: "A2", localPart: "a2", domainId, role: "admin" });
    // Lost admin access without going through updateUser (e.g. changed in the database): acceptance decides.
    await getDb().update(schema.orgMembers).set({ status: "suspended" }).where(eq(schema.orgMembers.userId, ids.adm2!));
    const { user } = await acceptInvitation(second.url.split("/").pop()!, { password: PW });
    expect((await member(user.id))!.role).toBe("user");
    await getDb().update(schema.orgMembers).set({ status: "active" }).where(eq(schema.orgMembers.userId, ids.adm2!));
    await updateUser(sup, ids.adm2!, { role: "user" });
    expect(await getDb().query.authTokens.findFirst({ where: eq(schema.authTokens.id, first.id) })).toBeUndefined();
  });

  it("any administrator can revoke an invitation, even one carrying an eDiscovery role; resending stays restricted", async () => {
    const sup = await adminContext(ids.sup!);
    const role = await createRole(sup, { name: "Investigators 2", permissions: ["ediscovery"] });
    const inv = await createInvitation(sup, { displayName: "Ivy", localPart: "ivy", domainId, role: "user" }, { customRoleId: role.id });
    expect((await call("adm", "POST", `admin/invitations/${inv.id}/resend`)).status).toBe(403);
    expect((await call("adm", "DELETE", `admin/invitations/${inv.id}`)).status).toBe(200);
  });
});

describe("organization settings saved one key at a time (L1, L2)", () => {
  it("a plain administrator's save keeps the stored allowed-IP list, whatever the page sent", async () => {
    const sup = await adminContext(ids.sup!), adm = await adminContext(ids.adm!);
    const base = (await call("sup", "GET", "admin/security")).json.settings;
    await updateSecurity(sup, { ...base, ipRestriction: { enabled: true, allowed: ["127.0.0.1", "10.0.0.0/8"] } }, "127.0.0.1");
    // A page opened before that change still sends the old list (off): the rest is saved, the list is kept.
    const saved = await updateSecurity(adm, { ...base, ipRestriction: { enabled: false, allowed: [] }, sessions: { ...base.sessions } }, "127.0.0.1");
    expect(saved.ipRestriction).toEqual({ enabled: true, allowed: ["127.0.0.1", "10.0.0.0/8"] });
    // Another area saved meanwhile is untouched.
    await updateSpamSettings(adm, { threshold: 6 });
    const org = await getDb().query.organizations.findFirst({ where: eq(schema.organizations.id, orgId) });
    expect((org!.policies as { security: { ipRestriction: { enabled: boolean } } }).security.ipRestriction.enabled).toBe(true);
    expect((org!.policies as { spam: { threshold: number } }).spam.threshold).toBe(6);
    await updateSecurity(sup, { ...base, ipRestriction: { enabled: false, allowed: [] } }, "127.0.0.1");
  });

  it("journaling: the change is audited by setJournalSettings itself (before the super admin is told)", async () => {
    await setJournalSettings({ orgId, userId: ids.sup!, permissions: new Set(["ediscovery"]) }, { address: "vault@archive.example", scope: "all" });
    expect(await getDb().query.auditLogs.findFirst({ where: and(eq(schema.auditLogs.orgId, orgId), eq(schema.auditLogs.action, "admin.journal.update")) })).toBeTruthy();
    await setJournalSettings({ orgId, userId: ids.sup!, permissions: new Set(["ediscovery"]) }, { address: null, scope: "all" });
  });
});

describe("restoring a deleted custom-role holder (L5)", () => {
  it("a full administrator can, unless the role reaches beyond them", async () => {
    const sup = await adminContext(ids.sup!), adm = await adminContext(ids.adm!);
    await deleteUser(adm, ids.desk!);
    await expect(restoreDeletedUser(adm, ids.desk!)).resolves.toEqual({ ok: true });
    await deleteUser(sup, ids.inv!);
    await expect(restoreDeletedUser(adm, ids.inv!)).rejects.toThrow(/Only the super admin/);
    await expect(restoreDeletedUser(sup, ids.inv!)).resolves.toEqual({ ok: true });
  });
});

describe("unencrypted directory connections in production (L7) and alerts about directory changes (L8, L13)", () => {
  it("refuses sync and test against a plain ldap:// connection saved earlier, and says so", async () => {
    await getDb().insert(schema.directoryConfigs).values({ orgId, url: "ldap://dc.ten.test", startTls: false, bindDn: "CN=s", bindPasswordEnc: "x", baseDn: "DC=ten", userFilter: "(objectClass=user)", attributes: {} } as typeof schema.directoryConfigs.$inferInsert);
    const before = process.env.NODE_ENV;
    (process.env as Record<string, string>).NODE_ENV = "production";
    try {
      await expect(testDirectory(orgId)).rejects.toThrow(/isn't encrypted/);
      expect((await directoryOverview(orgId)).plaintextBlocked).toBe(true);
      process.env.DIRECTORY_ALLOW_PLAINTEXT = "true";
      expect((await directoryOverview(orgId)).plaintextBlocked).toBe(false);
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = before;
      delete process.env.DIRECTORY_ALLOW_PLAINTEXT;
    }
    await getDb().delete(schema.directoryConfigs).where(eq(schema.directoryConfigs.orgId, orgId));
  });

  it("tells the super admin when automatic sync or linking is turned on, in their own language by email", async () => {
    await updatePreferences(ids.sup!, { region: { language: "de" } });
    const base = { preset: "ad", url: "ldaps://dc1.ten.test", bindDn: "CN=sync,DC=ten,DC=test", baseDn: "DC=ten,DC=test", enabled: false, linkExisting: false, bindPassword: "dir-secret" };
    await saveDirectoryConfig(orgId, ids.adm!, base);
    await getPool().query("delete from jobs where queue = 'account.email'");
    await saveDirectoryConfig(orgId, ids.adm!, { ...base, enabled: true, linkExisting: true, baseDn: "DC=other,DC=test" });
    const titles = (await notificationsOf(ids.sup!)).map((n) => n.title);
    expect(titles, JSON.stringify(titles)).toContain("Directory sync settings were changed: automatic sync turned on, linking existing accounts turned on, base DN");
    const { rows } = await getPool().query("select payload from jobs where queue = 'account.email'");
    const mails = rows.map((r: { payload: { rawEnc: string } }) => Buffer.from(decryptSecret(r.payload.rawEnc), "base64").toString("utf8").replace(/=\r?\n/g, ""));
    expect(mails.some((m: string) => m.includes("Verzeichnissynchronisierung") && m.includes("Basis-DN"))).toBe(true);
  });
});

describe("a queued message whose sender lost send access (L11)", () => {
  it("goes back to Drafts when the delegate can no longer send from the mailbox", async () => {
    const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, "pat@ten.test") });
    expect(await senderProblem(mb!.id, ids.pat!)).toBeNull();
    await getDb().insert(schema.mailboxAccess).values({ mailboxId: mb!.id, userId: ids.adm!, permission: "delegate" });
    expect(await senderProblem(mb!.id, ids.adm!)).toBeNull();
    await getDb().update(schema.mailboxAccess).set({ permission: "read" }).where(and(eq(schema.mailboxAccess.mailboxId, mb!.id), eq(schema.mailboxAccess.userId, ids.adm!)));
    expect(await senderProblem(mb!.id, ids.adm!)).toBe(SEND_SENDER_NO_ACCESS);
    await getDb().delete(schema.mailboxAccess).where(and(eq(schema.mailboxAccess.mailboxId, mb!.id), eq(schema.mailboxAccess.userId, ids.adm!)));
    expect(await senderProblem(mb!.id, ids.adm!)).toBe(SEND_SENDER_NO_ACCESS);
  });
});

afterAll(async () => {
  delete process.env.ALLOW_UNVERIFIED_DOMAIN_ACCOUNTS;
});
