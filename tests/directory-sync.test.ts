import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { changePassword, createSession, login, register, resolveSession } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation, updateUser } from "@/server/admin/admin";
import { adminResetLink } from "@/server/auth/recovery";
import { authenticateClient } from "@/server/access/auth";
import { directoryJob, directoryOverview, saveDirectoryConfig, syncDirectory } from "@/server/directory/sync";
import { escapeFilter, ldaptsFactory, parseLdapUrl, setDirectoryFactory, type DirectoryEntry } from "@/server/directory/ldap";
import { ruleFor } from "@/server/admin/roles";
import { getDb, getPool, schema } from "@/server/db";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };
let ctx: Awaited<ReturnType<typeof adminContext>>;
let benId = "";

// ---------------------------------------------------------------- fake directory
const dir = { reachable: true, entries: [] as DirectoryEntry[], passwords: new Map<string, string>(), lastConfig: null as unknown };
const person = (uid: string, email: string, name: string, extra: Partial<DirectoryEntry> = {}): DirectoryEntry => ({ dn: `uid=${uid},ou=staff,dc=dt,dc=test`, id: `guid-${uid}`, email, name, disabled: false, ...extra });
setDirectoryFactory({
  async open(cfg) {
    dir.lastConfig = cfg;
    if (!dir.reachable) throw new Error("Couldn't reach the directory: ECONNREFUSED");
    return { async users() { return dir.entries.map((e) => ({ ...e })); }, async close() {} };
  },
  async verifyPassword(_cfg, dn, password) {
    if (!dir.reachable) throw new Error("ECONNREFUSED");
    return Boolean(password) && dir.passwords.get(dn) === password;
  },
});
afterAll(() => setDirectoryFactory(null));

const status = async (email: string) => (await getDb().query.users.findFirst({ where: eq(schema.users.email, email) }))!;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Dt", domain: "dt.test", localPart: "ann", displayName: "Ann Super", password: PW }, client);
  ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  benId = (await acceptInvitation((await createInvitation(ctx, { displayName: "Ben Local", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  dir.entries = [
    person("ann", "ann@dt.test", "Ann From Directory"),
    person("ben", "ben@dt.test", "Ben Ito"),
    person("cy", "cy@dt.test", "Cy Park"),
    person("dee", "dee@dt.test", "Dee Fox"),
    person("ext", "x@partner.example", "Outsider"),
    person("noemail", "", "No Mail"),
  ];
  dir.passwords.set(person("cy", "", "").dn, "cy-directory-pw");
  dir.passwords.set(person("ben", "", "").dn, "ben-directory-pw");
});

describe("LDAP helpers", () => {
  it("parses server addresses and escapes filter values", () => {
    expect(parseLdapUrl("ldaps://dc1.example.com")).toEqual({ secure: true, host: "dc1.example.com", port: 636 });
    expect(parseLdapUrl("ldap://10.0.0.5:3389")).toEqual({ secure: false, host: "10.0.0.5", port: 3389 });
    expect(() => parseLdapUrl("http://x")).toThrow(/ldap:\/\//);
    expect(escapeFilter("CN=a*b(c)\\d")).toBe("CN=a\\2ab\\28c\\29\\5cd");
  });
  it("never treats an empty password as a successful sign-in", async () => {
    const cfg = { url: "ldap://127.0.0.1:1", startTls: false, bindDn: "x", bindPassword: "y", baseDn: "dc=x", userFilter: "(a=b)", attributes: { id: "entryUUID", email: "mail", name: "cn", firstName: "givenName", lastName: "sn" }, groupDn: null };
    expect(await ldaptsFactory.verifyPassword(cfg, "uid=cy,dc=x", "")).toBe(false); // refused before any network call
  });
});

describe("directory sync", () => {
  it("validates settings and never returns the bind password", async () => {
    await expect(saveDirectoryConfig(ctx.orgId, ctx.userId, { url: "ldaps://dc.dt.test", bindDn: "cn=sync", baseDn: "dc=dt,dc=test" })).rejects.toThrow(/password/);
    await expect(saveDirectoryConfig(ctx.orgId, ctx.userId, { url: "dc.dt.test", bindDn: "cn=sync", bindPassword: "s", baseDn: "dc=dt" })).rejects.toThrow(/ldap:\/\//);
    await expect(saveDirectoryConfig(ctx.orgId, ctx.userId, { url: "ldaps://dc.dt.test", bindDn: "cn=sync", bindPassword: "s", baseDn: "dc=dt", userFilter: "(objectClass=person" })).rejects.toThrow(/valid LDAP filter/);
    const saved = await saveDirectoryConfig(ctx.orgId, ctx.userId, { preset: "openldap", url: "ldaps://dc.dt.test", bindDn: "cn=sync,dc=dt,dc=test", bindPassword: "service-secret", baseDn: "dc=dt,dc=test" });
    expect(saved).toMatchObject({ userFilter: "(&(objectClass=inetOrgPerson)(mail=*))", attributes: { id: "entryUUID" }, enabled: false });
    expect(JSON.stringify(await directoryOverview(ctx.orgId))).not.toContain("service-secret");
    expect(ruleFor("PUT", "admin/directory")).toEqual(["directory"]);
  });

  it("previews without changing anything", async () => {
    const r = await syncDirectory(ctx.orgId, ctx.userId, { dryRun: true });
    expect(r.counts).toMatchObject({ created: 2, linked: 1 });
    expect(r.created.map((x) => x.email).sort()).toEqual(["cy@dt.test", "dee@dt.test"]);
    expect(r.skipped.find((x) => x.email === "ann@dt.test")!.reason).toMatch(/super admin keeps a Relaymail password/);
    expect(r.skipped.find((x) => x.email === "x@partner.example")!.reason).toMatch(/domains/);
    expect(r.skipped.some((x) => /No email/.test(x.reason ?? ""))).toBe(true);
    expect(await getDb().query.users.findFirst({ where: eq(schema.users.email, "cy@dt.test") })).toBeUndefined();
  });

  it("creates and links accounts that then sign in with the directory password", async () => {
    const r = await syncDirectory(ctx.orgId, ctx.userId);
    expect(r.counts).toMatchObject({ created: 2, linked: 1 });
    expect(await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, "cy@dt.test") })).toBeTruthy();
    expect(await status("ben@dt.test")).toMatchObject({ directoryManaged: true, displayName: "Ben Ito", directoryId: "guid-ben" });
    expect((await status("ann@dt.test")).directoryManaged).toBe(false);
    // Web sign-in.
    expect((await login("cy@dt.test", "cy-directory-pw", client)).status).toBe("ok");
    await expect(login("cy@dt.test", "wrong", client)).rejects.toThrow(/Incorrect/);
    await expect(login("ben@dt.test", PW, client)).rejects.toThrow(/Incorrect/); // the old Relaymail password no longer applies
    expect((await login("ben@dt.test", "ben-directory-pw", client)).status).toBe("ok");
    // Mail apps.
    expect((await authenticateClient("cy@dt.test", "cy-directory-pw", "imap", "127.0.0.1")).email).toBe("cy@dt.test");
    // When the directory is down, sign-in fails clearly (and isn't counted as a wrong password).
    dir.reachable = false;
    await expect(login("cy@dt.test", "cy-directory-pw", client)).rejects.toThrow(/can't be reached/);
    dir.reachable = true;
  });

  it("leaves passwords to the directory", async () => {
    const cy = await status("cy@dt.test");
    await expect(changePassword(cy.id, "cy-directory-pw", "a-new-strong-password", "00000000-0000-0000-0000-000000000000")).rejects.toThrow(/managed by your organization's directory/);
    await expect(adminResetLink(ctx, cy.id)).rejects.toThrow(/managed by your directory/);
    await getDb().update(schema.users).set({ mustChangePassword: true }).where(eq(schema.users.id, cy.id));
    const s = await createSession(cy.id, client, false);
    expect((await resolveSession(s.token))?.requiredActions ?? []).not.toContain("password_change");
  });

  it("follows renames, disables, removals and returns; never suspends admins", async () => {
    dir.entries = dir.entries.map((e) => (e.id === "guid-cy" ? { ...e, name: "Cy Park-Lee", dn: "uid=cy,ou=moved,dc=dt,dc=test", disabled: true } : e));
    let r = await syncDirectory(ctx.orgId, ctx.userId);
    expect(r.updated[0]).toMatchObject({ email: "cy@dt.test", name: "Cy Park-Lee" });
    expect(r.suspended.map((x) => x.email)).toEqual(["cy@dt.test"]);
    expect(await status("cy@dt.test")).toMatchObject({ status: "suspended", directorySuspended: true, directoryDn: "uid=cy,ou=moved,dc=dt,dc=test" });
    dir.entries = dir.entries.map((e) => (e.id === "guid-cy" ? { ...e, disabled: false } : e));
    r = await syncDirectory(ctx.orgId, ctx.userId);
    expect(r.restored.map((x) => x.email)).toEqual(["cy@dt.test"]);
    expect((await status("cy@dt.test")).status).toBe("active");
    // An admin's own suspension is never undone by a sync.
    await updateUser(ctx, (await status("dee@dt.test")).id, { status: "suspended" });
    await syncDirectory(ctx.orgId, ctx.userId);
    expect((await status("dee@dt.test")).status).toBe("suspended");
    await updateUser(ctx, (await status("dee@dt.test")).id, { status: "active" });
    // Admins aren't suspended automatically: making Ben an admin unlinks him from the directory, so a sync leaves him alone.
    await updateUser(ctx, benId, { role: "admin" });
    expect(await status("ben@dt.test")).toMatchObject({ directoryManaged: false, directorySuspended: false });
    dir.entries = dir.entries.filter((e) => e.id !== "guid-ben");
    r = await syncDirectory(ctx.orgId, ctx.userId);
    expect(r.suspended.map((x) => x.email)).not.toContain("ben@dt.test");
    expect((await status("ben@dt.test")).status).toBe("active");
  });

  it("stops before mass suspensions unless confirmed", async () => {
    const all = dir.entries;
    dir.entries = [];
    let r = await syncDirectory(ctx.orgId, ctx.userId);
    expect(r.removalSkipped).toMatch(/returned no users/);
    expect((await status("cy@dt.test")).status).toBe("active");
    // Add many synced people, then have most of them disappear.
    dir.entries = [...all, ...Array.from({ length: 10 }, (_, i) => person(`p${i}`, `p${i}@dt.test`, `Person ${i}`))];
    await syncDirectory(ctx.orgId, ctx.userId);
    dir.entries = all.slice(0, 1);
    r = await syncDirectory(ctx.orgId, ctx.userId);
    expect(r.removalSkipped).toMatch(/would suspend 12 of 12/); // the one entry left is the (unsynced) super admin; Ben, an admin, is no longer synced
    expect((await status("p0@dt.test")).status).toBe("active");
    r = await syncDirectory(ctx.orgId, ctx.userId, { force: true });
    expect(r.counts.suspended).toBe(12); // Ben is an admin, so he isn't synced at all
    expect((await status("p0@dt.test")).status).toBe("suspended");
  });

  it("runs on a schedule only while turned on", async () => {
    await saveDirectoryConfig(ctx.orgId, ctx.userId, { preset: "openldap", url: "ldaps://dc.dt.test", bindDn: "cn=sync,dc=dt,dc=test", baseDn: "dc=dt,dc=test", enabled: true, intervalHours: 3 });
    const { rows } = await getPool().query(`select 1 from jobs where queue = 'directory.sync' and status = 'pending'`);
    expect(rows.length).toBe(1);
    const next = await directoryJob({ orgId: ctx.orgId }, { attempt: 1, jobId: "x" });
    expect(next && next.requeueAt.getTime()).toBeGreaterThan(Date.now() + 2.9 * 3600_000);
    await saveDirectoryConfig(ctx.orgId, ctx.userId, { preset: "openldap", url: "ldaps://dc.dt.test", bindDn: "cn=sync,dc=dt,dc=test", baseDn: "dc=dt,dc=test", enabled: false });
    expect(await directoryJob({ orgId: ctx.orgId }, { attempt: 1, jobId: "x" })).toBeUndefined();
    const actions = (await getDb().select({ a: schema.auditLogs.action }).from(schema.auditLogs)).map((x) => x.a);
    expect(actions).toEqual(expect.arrayContaining(["admin.directory.update", "admin.directory.sync"]));
  });

  it("never links an administrator's account, so whoever edits the directory can't take it over", async () => {
    const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, ctx.orgId) }))!.id;
    const eve = (await acceptInvitation((await createInvitation(ctx, { displayName: "Eve Admin", localPart: "eve", domainId, role: "admin" })).url.split("/").pop()!, { password: PW })).user.id;
    dir.entries = [...dir.entries, person("eve", "eve@dt.test", "Eve From Directory")];
    dir.passwords.set(person("eve", "", "").dn, "attacker-chosen");
    const r = await syncDirectory(ctx.orgId, ctx.userId, { force: true });
    expect(r.skipped.find((x) => x.email === "eve@dt.test")!.reason).toMatch(/Administrators keep their Relaymail password/);
    expect((await status("eve@dt.test")).directoryManaged).toBe(false);
    await expect(login("eve@dt.test", "attacker-chosen", client)).rejects.toThrow(/Incorrect/);
    expect((await login("eve@dt.test", PW, client)).status).toBe("ok");
    expect(eve).toBeTruthy();
  });
});
