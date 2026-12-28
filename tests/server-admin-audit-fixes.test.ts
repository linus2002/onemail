/** Regression tests for the December audit's admin / auth / API findings. */
import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { changePassword, createSession, register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation, deleteUser, updateUser } from "@/server/admin/admin";
import { adminResetMfa } from "@/server/auth/mfa";
import { assignRole } from "@/server/admin/roles";
import { createAppPassword, revokeAppPassword } from "@/server/access/auth";
import { clearDavAuthCache, handleDav } from "@/server/dav/server";
import { createScimToken } from "@/server/directory/scim";
import { tokenAllowedRoute } from "@/server/api/tokens";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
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

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Fx", domain: "fx.test", localPart: "ann", displayName: "Ann (super)", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ids.ann = r.user.id; orgId = r.org.id;
  const sup = await adminContext(ids.ann);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  for (const [key, role] of [["bo", "admin"], ["cy", "admin"], ["dee", "user"], ["eve", "user"]] as const) {
    const inv = await createInvitation(sup, { displayName: key, localPart: key, domainId, role });
    ids[key] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  }
  for (const k of Object.keys(ids)) tokens[k] = (await createSession(ids[k]!, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
});

describe("administrators can't take over other administrators", () => {
  it("only the super admin changes another admin's role or status, or deletes them", async () => {
    const bo = await adminContext(ids.bo!);
    await expect(updateUser(bo, ids.cy!, { role: "user" })).rejects.toThrow(/super administrator/);
    await expect(updateUser(bo, ids.cy!, { status: "suspended" })).rejects.toThrow(/super administrator/);
    await expect(deleteUser(bo, ids.cy!)).rejects.toThrow(/super administrator/);
    expect((await call("bo", "PATCH", `admin/users/${ids.cy}`, { role: "user" })).status).toBe(403);
    // Still an admin, so a plain admin still can't reset their two-factor.
    await expect(adminResetMfa(bo, ids.cy!)).rejects.toThrow(/super administrator/);
    // Admins still manage regular users, and the super admin manages admins.
    await updateUser(bo, ids.eve!, { status: "suspended" });
    await updateUser(bo, ids.eve!, { status: "active" });
    await updateUser(await adminContext(ids.ann!), ids.cy!, { status: "suspended" });
    await updateUser(await adminContext(ids.ann!), ids.cy!, { status: "active" });
  });
});

describe("organization signatures", () => {
  it("saves the self-edit setting (not shadowed by :id)", async () => {
    expect((await call("ann", "PUT", "admin/signatures/settings", { selfEdit: false })).status).toBe(200);
    expect((await call("ann", "GET", "admin/signatures")).json.selfEdit).toBe(false);
    expect((await call("ann", "PUT", "admin/signatures/settings", { selfEdit: true })).status).toBe(200);
  });

  it("a scoped admin role can't preview with an out-of-scope person's details", async () => {
    const sup = await adminContext(ids.ann!);
    const [grp] = await getDb().insert(schema.mailGroups).values({ orgId, domainId, name: "Empty", address: "empty@fx.test" }).returning();
    // Saved before scoped roles lost whole-organization areas such as Mail policies (roles.ts WHOLE_ORG_PERMISSIONS).
    const [role] = await getDb().insert(schema.adminRoles).values({ orgId, name: "Scoped desk", permissions: ["users", "policies"], scopeGroupIds: [grp!.id] }).returning();
    await assignRole(sup, ids.dee!, role!.id);
    const out = await call("dee", "POST", "admin/signatures/preview", { html: "<p>{{name}}</p>", userId: ids.eve });
    expect(out.status).toBe(403);
  });
});

describe("SCIM bodies", () => {
  it("accept application/json as well as application/scim+json", async () => {
    const { token } = await createScimToken(orgId, ids.ann!, "Okta");
    for (const [type, user] of [["application/json", "sj1"], ["application/scim+json", "sj2"]] as const) {
      const req = new NextRequest("http://localhost/api/scim/v2/Users", {
        method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": type },
        body: JSON.stringify({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: `${user}@fx.test`, name: { givenName: "S", familyName: "J" }, active: true }),
      });
      const res = await dispatch(req, ["scim", "v2", "Users"]);
      expect(res.status, type).toBe(201);
    }
  });
});

describe("DAV sign-in cache", () => {
  it("stops accepting a revoked app password at once", async () => {
    clearDavAuthCache();
    const app = await createAppPassword(ids.eve!, "Phone");
    const auth = `Basic ${Buffer.from(`eve@fx.test:${app.password}`).toString("base64")}`;
    const propfind = () => handleDav({ method: "PROPFIND", path: "/dav/", ip: "127.0.0.1", body: Buffer.from(""), headers: { authorization: auth, depth: "0" } });
    expect((await propfind()).status).toBe(207);
    await revokeAppPassword(ids.eve!, app.id);
    expect((await propfind()).status).toBe(401);
  });
});

describe("API tokens", () => {
  it("can't create shares, webhooks or a vacation reply, but can read them", () => {
    for (const p of ["mailboxes/:mb/messages/:id/share", "mailboxes/:mb/folders/:id/shares", "mailboxes/:mb/folder-shares/:id", "webhooks", "webhooks/:id", "mailboxes/:mb/vacation"]) {
      expect(tokenAllowedRoute(p, p === "webhooks" || p.endsWith("share") || p.endsWith("shares") ? "POST" : p.endsWith("vacation") ? "PUT" : "PATCH"), p).toBe(false);
    }
    expect(tokenAllowedRoute("mailboxes/:mb/vacation", "GET")).toBe(true);
    expect(tokenAllowedRoute("webhooks", "GET")).toBe(true);
    expect(tokenAllowedRoute("mailboxes/:mb/folder-shares/:id", "DELETE")).toBe(true);
    expect(tokenAllowedRoute("mailboxes/:mb/messages", "POST")).toBe(true);
  });
});

describe("current-password checks", () => {
  it("are limited like sign-in", async () => {
    let last: unknown;
    for (let i = 0; i < 9; i++) last = await changePassword(ids.bo!, "wrong-password", "another-strong-password", "x").catch((e) => e);
    expect(String(last)).toMatch(/Too many failed sign-in attempts/);
  });
});
