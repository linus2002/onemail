import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { login, register, resolveSession } from "@/server/auth/service";
import { createScimToken, revokeScimToken } from "@/server/directory/scim";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let orgId: string, adminId: string, token: string, tokenId: string;

async function call(method: string, path: string, body?: unknown, auth: string | null = `Bearer ${token}`) {
  const req = new NextRequest(`http://localhost/api/scim/v2/${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { ...(auth ? { authorization: auth } : {}), "content-type": "application/scim+json", origin: "https://idp.example" },
  });
  const res = await dispatch(req, ["scim", "v2", ...path.split("?")[0]!.split("/")]);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, type: res.headers.get("content-type") };
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Sc", domain: "sc.test", localPart: "ann", displayName: "Ann Admin", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  orgId = r.org.id; adminId = r.user.id;
  const t = await createScimToken(orgId, adminId, "Okta");
  token = t.token; tokenId = t.id;
  expect(t.baseUrl).toMatch(/\/api\/scim\/v2$/);
});

describe("SCIM provisioning", () => {
  it("refuses requests without a valid token", async () => {
    expect((await call("GET", "Users", undefined, null)).status).toBe(401);
    expect((await call("GET", "Users", undefined, "Bearer scim_nope")).status).toBe(401);
    const ok = await call("GET", "ServiceProviderConfig");
    expect(ok.status).toBe(200);
    expect(ok.type).toContain("application/scim+json");
    expect(ok.body.patch.supported).toBe(true);
  });

  let benId: string;
  it("creates a person with a mailbox, and refuses duplicates and outside domains", async () => {
    const r = await call("POST", "Users", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "Ben@sc.test", name: { givenName: "Ben", familyName: "Ng" }, externalId: "00u1", active: true });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ userName: "ben@sc.test", displayName: "Ben Ng", active: true, externalId: "00u1" });
    benId = r.body.id;
    const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, "ben@sc.test") });
    expect(mb?.displayName).toBe("Ben Ng");
    expect((await call("POST", "Users", { userName: "ben@sc.test" })).body).toMatchObject({ status: "409", scimType: "uniqueness" });
    expect((await call("POST", "Users", { userName: "eve@elsewhere.test" })).status).toBe(400);
    // No Relaymail password: they sign in with single sign-on.
    await expect(login("ben@sc.test", "anything", { ip: null, userAgent: null })).rejects.toThrow(/Incorrect/);
  });

  it("finds people by userName and externalId (match existing users), with paging", async () => {
    const f = await call("GET", `Users?filter=${encodeURIComponent('userName eq "ANN@sc.test"')}`);
    // dispatch reads the query from the URL
    expect(f.status).toBe(200);
    const byFilter = await dispatch(new NextRequest(`http://localhost/api/scim/v2/Users?filter=${encodeURIComponent('userName eq "ann@sc.test"')}`, { headers: { authorization: `Bearer ${token}` } }), ["scim", "v2", "Users"]);
    const list = await byFilter.json();
    expect(list).toMatchObject({ totalResults: 1, Resources: [{ userName: "ann@sc.test" }] });
    const byExt = await (await dispatch(new NextRequest(`http://localhost/api/scim/v2/Users?filter=${encodeURIComponent('externalId eq "00u1"')}`, { headers: { authorization: `Bearer ${token}` } }), ["scim", "v2", "Users"])).json();
    expect(byExt.Resources.map((u: { id: string }) => u.id)).toEqual([benId]);
    const bad = await dispatch(new NextRequest(`http://localhost/api/scim/v2/Users?filter=${encodeURIComponent("title co \"x\"")}`, { headers: { authorization: `Bearer ${token}` } }), ["scim", "v2", "Users"]);
    expect(bad.status).toBe(400);
  });

  it("updates names with PATCH (Entra ID style) and PUT, but never the address", async () => {
    let r = await call("PATCH", `Users/${benId}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "name.familyName", value: "Nguyen" }] });
    expect(r.body.displayName).toBe("Ben Nguyen");
    r = await call("PATCH", `Users/${benId}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", value: { displayName: "Benjamin Nguyen", title: "Sales" } }] });
    expect(r.body.displayName).toBe("Benjamin Nguyen");
    expect((await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, "ben@sc.test") }))?.displayName).toBe("Benjamin Nguyen");
    r = await call("PUT", `Users/${benId}`, { userName: "ben@sc.test", displayName: "Ben N.", active: true });
    expect(r.body.displayName).toBe("Ben N.");
    expect((await call("PUT", `Users/${benId}`, { userName: "benjamin@sc.test", active: true })).body).toMatchObject({ status: "400", scimType: "mutability" });
  });

  it("deactivating suspends and signs out; reactivating restores; DELETE suspends", async () => {
    await getDb().update(schema.users).set({ passwordHash: (await getDb().query.users.findFirst({ where: eq(schema.users.id, adminId) }))!.passwordHash }).where(eq(schema.users.id, benId));
    const s = await login("ben@sc.test", PW, { ip: null, userAgent: null });
    let r = await call("PATCH", `Users/${benId}`, { Operations: [{ op: "replace", path: "active", value: "False" }] });
    expect(r.body.active).toBe(false);
    expect(await resolveSession(s.token)).toBeNull();
    r = await call("PATCH", `Users/${benId}`, { Operations: [{ op: "replace", path: "active", value: true }] });
    expect(r.body.active).toBe(true);
    expect((await call("DELETE", `Users/${benId}`)).status).toBe(204);
    expect((await call("GET", `Users/${benId}`)).body.active).toBe(false);
    expect(await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, "ben@sc.test") })).toBeTruthy(); // nothing deleted
  });

  it("can't deactivate an administrator", async () => {
    // Back to active while Ben is still a plain user: SCIM can't reactivate an administrator either.
    await call("PATCH", `Users/${benId}`, { Operations: [{ op: "replace", path: "active", value: true }] });
    await getDb().update(schema.orgMembers).set({ role: "admin" }).where(eq(schema.orgMembers.userId, benId));
    expect((await call("PATCH", `Users/${benId}`, { Operations: [{ op: "replace", path: "active", value: false }] })).body).toMatchObject({ status: "400", scimType: "mutability" });
    expect((await call("DELETE", `Users/${benId}`)).body).toMatchObject({ status: "400", scimType: "mutability" });
    expect((await call("GET", `Users/${benId}`)).body.active).toBe(true);
    await getDb().update(schema.orgMembers).set({ role: "user" }).where(eq(schema.orgMembers.userId, benId));
  });

  it("stops working when the person who made the token no longer manages the directory", async () => {
    const t = await createScimToken(orgId, benId, "Made by a user who isn't an admin");
    expect((await call("GET", "Users", undefined, `Bearer ${t.token}`)).status).toBe(401);
  });

  it("protects the super admin, other organizations' people, and stops working once the token is revoked", async () => {
    expect((await call("PATCH", `Users/${adminId}`, { Operations: [{ op: "replace", path: "active", value: false }] })).body).toMatchObject({ status: "400", scimType: "mutability" });
    const other = await register({ orgName: "Other", domain: "other-sc.test", localPart: "olga", displayName: "Olga", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
    expect((await call("GET", `Users/${other.user.id}`)).status).toBe(404);
    expect((await call("DELETE", `Users/${other.user.id}`)).status).toBe(404);
    await revokeScimToken(orgId, adminId, tokenId);
    expect((await call("GET", "Users")).status).toBe(401);
  });
});
