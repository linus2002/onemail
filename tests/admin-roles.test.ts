import "./helpers";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { assignRole, createRole, deleteRole, ruleFor } from "@/server/admin/roles";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
let domainId = "";

/** Call the real API (session cookie, same-origin check, permission guard, handler). */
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
  const r = await register({ orgName: "Ro", domain: "ro.test", localPart: "ann", displayName: "Ann (super)", password: PW }, { ip: null, userAgent: null });
  ids.ann = r.user.id;
  const sup = await adminContext(ids.ann);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  for (const [key, role] of [["bo", "admin"], ["cy", "user"], ["dee", "user"], ["eve", "user"]] as const) {
    const inv = await createInvitation(sup, { displayName: key, localPart: key, domainId, role });
    ids[key] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  }
  for (const k of Object.keys(ids)) tokens[k] = (await createSession(ids[k]!, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
});

describe("custom admin roles", () => {
  it("covers every admin route with a permission rule", () => {
    // Every module that registers admin/* routes (they all go through registerAdminRoutes' permission check).
    const dirs = ["src/server/admin", "src/server/directory"].map((d) => path.resolve(d));
    const routes = dirs.flatMap((dir) => readdirSync(dir).flatMap((f) => [...readFileSync(path.join(dir, f), "utf8").matchAll(/route\("(GET|POST|PUT|PATCH|DELETE)", "(admin\/[^"]+)"/g)].map((m) => [m[1]!, m[2]!] as const)));
    expect(routes.length).toBeGreaterThan(80);
    expect(routes.filter(([m, p]) => ruleFor(m, p) === "super")).toEqual([]);
  });

  it("only full admins manage roles, and only the super admin can grant eDiscovery", async () => {
    const admin = await adminContext(ids.bo!), sup = await adminContext(ids.ann!);
    const help = await createRole(admin, { name: "Help desk", description: "Users only", permissions: ["users"] });
    await expect(createRole(admin, { name: "Snoop", permissions: ["ediscovery"] })).rejects.toThrow(/super admin/);
    const comp = await createRole(sup, { name: "Compliance", permissions: ["audit", "ediscovery", "retention"] });
    await expect(createRole(sup, { name: "help desk", permissions: ["users"] })).rejects.toThrow(/already exists/);
    await assignRole(admin, ids.cy!, help.id);
    await expect(assignRole(admin, ids.dee!, comp.id)).rejects.toThrow(/super admin/);
    await assignRole(sup, ids.dee!, comp.id);
    await expect(assignRole(sup, ids.bo!, help.id)).rejects.toThrow(/already have full access/);
    expect((await call("cy", "POST", "admin/roles", { name: "Mine", permissions: ["users"] })).status).toBe(403);
    expect((await call("cy", "PUT", `admin/users/${ids.eve}/admin-role`, { roleId: comp.id })).status).toBe(403);
  });

  it("a Help desk role can manage regular users and nothing else", async () => {
    expect((await call("cy", "GET", "admin/users")).status).toBe(200);
    expect((await call("cy", "GET", "admin/domains")).status).toBe(200); // pickers
    const overview = await call("cy", "GET", "admin/overview");
    expect(overview.json).toMatchObject({ access: { full: false, permissions: ["users"], roleName: "Help desk" }, recent: [] });
    expect((await call("cy", "PATCH", `admin/users/${ids.eve}`, { status: "suspended" })).status).toBe(200);
    expect((await call("cy", "PATCH", `admin/users/${ids.eve}`, { status: "active" })).status).toBe(200);
    expect((await call("cy", "POST", "admin/invitations", { displayName: "New", localPart: "newbie", domainId, role: "user" })).status).toBe(200);
    // No escalation: admins, other role holders, roles and admin invitations are off limits.
    expect((await call("cy", "PATCH", `admin/users/${ids.bo}`, { status: "suspended" })).status).toBe(403);
    expect((await call("cy", "POST", `admin/users/${ids.dee}/password-reset`)).status).toBe(403);
    expect((await call("cy", "PATCH", `admin/users/${ids.eve}`, { role: "admin" })).status).toBe(403);
    expect((await call("cy", "POST", "admin/invitations", { displayName: "Boss", localPart: "boss", domainId, role: "admin" })).status).toBe(403);
    for (const url of ["admin/audit", "admin/security", "admin/retention", "admin/mail-policies", "admin/ediscovery/cases", "admin/reports?days=7"]) {
      expect((await call("cy", "GET", url)).status, url).toBe(403);
    }
    expect((await call("cy", "PATCH", "admin/org", { name: "Hacked" })).status).toBe(403);
  });

  it("a Compliance role gets the audit log and eDiscovery; built-in admins still don't get eDiscovery", async () => {
    expect((await call("dee", "GET", "admin/audit")).status).toBe(200);
    expect((await call("dee", "GET", "admin/ediscovery/cases")).status).toBe(200);
    expect((await call("dee", "GET", "admin/retention")).status).toBe(200);
    expect((await call("dee", "PATCH", `admin/users/${ids.eve}`, { status: "suspended" })).status).toBe(403);
    expect((await call("dee", "GET", "admin/overview")).json.recent.length).toBeGreaterThan(0);
    expect((await call("bo", "GET", "admin/ediscovery/cases")).status).toBe(403);
    expect((await call("ann", "GET", "admin/ediscovery/cases")).status).toBe(200);
  });

  it("people without a role have no console; changes apply immediately", async () => {
    // Eve was suspended earlier (which signs out every session), so sign in again.
    tokens.eve = (await createSession(ids.eve!, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
    expect((await call("eve", "GET", "admin/overview")).status).toBe(403);
    expect((await call("eve", "GET", "me")).json.adminAccess).toBe(false);
    expect((await call("cy", "GET", "me")).json.adminAccess).toBe(true);
    const help = (await getDb().query.adminRoles.findFirst({ where: eq(schema.adminRoles.name, "Help desk") }))!;
    await deleteRole(await adminContext(ids.ann!), help.id);
    expect((await call("cy", "GET", "admin/users")).status).toBe(403);
    // Promoting a role holder to admin replaces the custom role.
    // (dee's role includes eDiscovery, which an administrator doesn't have: only the super admin acts on them.)
    expect((await call("bo", "PATCH", `admin/users/${ids.dee}`, { role: "admin" })).status).toBe(403);
    expect((await call("ann", "PATCH", `admin/users/${ids.dee}`, { role: "admin" })).status).toBe(200);
    expect((await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, ids.dee!) }))?.customRoleId).toBeNull();
    const actions = (await getDb().select({ a: schema.auditLogs.action }).from(schema.auditLogs)).map((x) => x.a);
    expect(actions).toEqual(expect.arrayContaining(["admin.role.create", "admin.role.assign", "admin.role.delete"]));
  });
});
