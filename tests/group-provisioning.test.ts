import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { adminContext, type AdminCtx } from "@/server/admin/admin";
import { createGroup } from "@/server/admin/groups";
import { createScimToken } from "@/server/directory/scim";
import { saveDirectoryConfig, syncDirectory } from "@/server/directory/sync";
import { setDirectoryFactory, type DirectoryEntry, type DirectoryGroup } from "@/server/directory/ldap";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ctx: AdminCtx, orgId: string, token: string, domainId: string;

async function scim(method: string, path: string, body?: unknown) {
  const req = new NextRequest(`http://localhost/api/scim/v2/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: `Bearer ${token}`, "content-type": "application/scim+json" } });
  const res = await dispatch(req, ["scim", "v2", ...path.split("?")[0]!.split("/")]);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const membersOf = async (groupId: string) => (await getDb().select({ address: schema.mailboxes.address }).from(schema.mailGroupMembers)
  .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailGroupMembers.mailboxId)).where(eq(schema.mailGroupMembers.groupId, groupId))).map((r) => r.address).sort();

// Fake directory: users and groups.
const dir = { users: [] as DirectoryEntry[], groups: [] as DirectoryGroup[] };
const dn = (uid: string) => `uid=${uid},ou=staff,dc=gpv,dc=test`;
setDirectoryFactory({
  async open() { return { async users() { return dir.users; }, async groups() { return dir.groups.map((g) => ({ ...g })); }, async close() {} }; },
  async verifyPassword() { return false; },
});
afterAll(() => setDirectoryFactory(null));

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Gpv", domain: "gpv.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  orgId = r.org.id;
  ctx = await adminContext(r.user.id);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  token = (await createScimToken(orgId, r.user.id, "Okta")).token;
});

describe("SCIM groups", () => {
  let ben: string, cy: string, groupId: string;
  it("creates a group with an address from its name, and its members", async () => {
    ben = (await scim("POST", "Users", { userName: "ben@gpv.test", displayName: "Ben" })).body.id;
    cy = (await scim("POST", "Users", { userName: "cy@gpv.test", displayName: "Cy" })).body.id;
    const r = await scim("POST", "Groups", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "Sales Team", externalId: "okta-1", members: [{ value: ben }] });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ displayName: "Sales Team", externalId: "okta-1", members: [{ value: ben, display: "ben@gpv.test" }] });
    groupId = r.body.id;
    const g = await getDb().query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, groupId) });
    expect(g).toMatchObject({ address: "sales-team@gpv.test", provisionedBy: "scim" });
    expect(await membersOf(groupId)).toEqual(["ben@gpv.test"]);
    expect((await scim("POST", "Groups", { displayName: "Dupe", externalId: "okta-1" })).body).toMatchObject({ status: "409" });
    expect((await scim("POST", "Groups", { displayName: "Bad", members: [{ value: "00000000-0000-0000-0000-000000000000" }] })).status).toBe(400);
  });

  it("adds and removes members with PATCH (Okta and Entra ID forms), renames, and replaces with PUT", async () => {
    await scim("PATCH", `Groups/${groupId}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "add", path: "members", value: [{ value: cy }] }] });
    expect(await membersOf(groupId)).toEqual(["ben@gpv.test", "cy@gpv.test"]);
    await scim("PATCH", `Groups/${groupId}`, { Operations: [{ op: "Remove", path: `members[value eq "${ben}"]` }] });
    expect(await membersOf(groupId)).toEqual(["cy@gpv.test"]);
    const r = await scim("PATCH", `Groups/${groupId}`, { Operations: [{ op: "replace", value: { displayName: "Sales" } }] });
    expect(r.body.displayName).toBe("Sales");
    await scim("PUT", `Groups/${groupId}`, { displayName: "Sales", members: [{ value: ben }, { value: cy }] });
    expect(await membersOf(groupId)).toEqual(["ben@gpv.test", "cy@gpv.test"]);
    const list = await scim("GET", `Groups?filter=${encodeURIComponent('displayName eq "sales"')}`);
    expect(list.status).toBe(200);
  });

  it("never lists or changes groups made by administrators, and DELETE removes the SCIM group", async () => {
    const manual = await createGroup(ctx, { name: "Board", localPart: "board", domainId });
    expect((await scim("GET", `Groups/${manual.id}`)).status).toBe(404);
    expect((await scim("DELETE", `Groups/${manual.id}`)).status).toBe(404);
    const all = await dispatch(new NextRequest("http://localhost/api/scim/v2/Groups", { headers: { authorization: `Bearer ${token}` } }), ["scim", "v2", "Groups"]);
    expect((await all.json()).Resources.map((g: { id: string }) => g.id)).toEqual([groupId]);
    expect((await scim("DELETE", `Groups/${groupId}`)).status).toBe(204);
    expect(await getDb().query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, groupId) })).toBeUndefined();
    expect(await getDb().query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, manual.id) })).toBeTruthy();
  });
});

describe("directory (LDAP) groups", () => {
  it("syncs groups and members, keeps the directory's address when it's ours, and removes gone groups", async () => {
    dir.users = [
      { dn: dn("dee"), id: "g-dee", email: "dee@gpv.test", name: "Dee", disabled: false },
      { dn: dn("eli"), id: "g-eli", email: "eli@gpv.test", name: "Eli", disabled: false },
    ];
    dir.groups = [
      { dn: "cn=eng,ou=groups,dc=gpv,dc=test", id: "grp-eng", name: "Engineering", email: "eng@gpv.test", memberDns: [dn("dee"), dn("eli"), "uid=ghost,ou=staff,dc=gpv,dc=test"] },
      { dn: "cn=ops,ou=groups,dc=gpv,dc=test", id: "grp-ops", name: "Ops", email: "ops@elsewhere.example", memberDns: [dn("dee")] },
    ];
    await saveDirectoryConfig(orgId, ctx.userId, { preset: "openldap", url: "ldaps://ldap.gpv.test", bindDn: "cn=svc", bindPassword: "x", baseDn: "dc=gpv,dc=test", syncGroups: true });
    const preview = await syncDirectory(orgId, ctx.userId, { dryRun: true });
    expect(preview.groups?.created.map((g) => g.name).sort()).toEqual(["Engineering", "Ops"]);
    expect(await getDb().query.mailGroups.findFirst({ where: eq(schema.mailGroups.provisionedBy, "directory") })).toBeUndefined();

    const r = await syncDirectory(orgId, ctx.userId);
    expect(r.groups).toMatchObject({ directoryGroups: 2, removed: [] });
    const eng = (await getDb().query.mailGroups.findFirst({ where: and(eq(schema.mailGroups.provisionedBy, "directory"), eq(schema.mailGroups.externalId, "grp-eng")) }))!;
    const ops = (await getDb().query.mailGroups.findFirst({ where: and(eq(schema.mailGroups.provisionedBy, "directory"), eq(schema.mailGroups.externalId, "grp-ops")) }))!;
    expect(eng.address).toBe("eng@gpv.test");
    expect(ops.address).toBe("ops@gpv.test"); // the directory's address isn't on our domain
    expect(await membersOf(eng.id)).toEqual(["dee@gpv.test", "eli@gpv.test"]);

    dir.groups[0]!.memberDns = [dn("eli")];
    dir.groups[0]!.name = "Engineering Team";
    dir.groups.splice(1, 1);
    const again = await syncDirectory(orgId, ctx.userId);
    expect(again.groups?.changed.map((g) => g.email)).toEqual(["eng@gpv.test"]);
    expect(again.groups?.removed.map((g) => g.email)).toEqual(["ops@gpv.test"]);
    expect(await membersOf(eng.id)).toEqual(["eli@gpv.test"]);
    expect((await getDb().query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, eng.id) }))!.name).toBe("Engineering Team");
  });

  it("removes nothing when the directory suddenly returns no groups", async () => {
    dir.groups = [];
    const r = await syncDirectory(orgId, ctx.userId);
    expect(r.groups?.skipped).toMatch(/returned no groups/);
    expect(await getDb().query.mailGroups.findFirst({ where: eq(schema.mailGroups.externalId, "grp-eng") })).toBeTruthy();
  });
});
