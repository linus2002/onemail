import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createGroup } from "@/server/admin/groups";
import { assignRole, createRole } from "@/server/admin/roles";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
let mainDomain = "", eastDomain = "", salesGroup = "";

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
  const r = await register({ orgName: "Sr", domain: "sr.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: null, userAgent: null });
  ids.ann = r.user.id;
  const sup = await adminContext(ids.ann);
  mainDomain = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  eastDomain = (await getDb().insert(schema.domains).values({ orgId: r.org.id, name: "east.sr.test", verifiedAt: new Date(), verificationToken: "test-token" }).returning())[0]!.id;
  const join = async (key: string, domainId: string) => {
    const inv = await createInvitation(sup, { displayName: key, localPart: key, domainId, role: "user" });
    ids[key] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  };
  await join("helper", mainDomain);
  await join("east1", eastDomain);
  await join("east2", eastDomain);
  await join("west", mainDomain);
  await join("seller", mainDomain);
  const sellerMb = (await listAccessibleMailboxes(ids.seller!))[0]!.id;
  salesGroup = (await createGroup(sup, { name: "Sales", localPart: "sales", domainId: mainDomain }, [sellerMb])).id;
  const role = await createRole(sup, { name: "East help desk", permissions: ["users", "reports"], readOnly: ["reports"], scopeDomainIds: [eastDomain], scopeGroupIds: [salesGroup] });
  await assignRole(sup, ids.helper!, role.id);
  for (const k of Object.keys(ids)) tokens[k] = (await createSession(ids[k]!, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
});

describe("scoped and read-only admin roles", () => {
  it("lists only the people in scope (domain or group)", async () => {
    const r = await call("helper", "GET", "admin/users");
    expect(r.status).toBe(200);
    expect(r.json.map((u: { email: string }) => u.email).sort()).toEqual(["east1@east.sr.test", "east2@east.sr.test", "seller@sr.test"]);
    const all = await call("ann", "GET", "admin/users");
    expect(all.json.length).toBe(6);
  });

  it("acts only on people in scope", async () => {
    expect((await call("helper", "PATCH", `admin/users/${ids.east1}`, { status: "suspended" })).status).toBe(200);
    expect((await call("helper", "PATCH", `admin/users/${ids.seller}`, { quotaBytes: 2 * 1024 ** 3 })).status).toBe(200);
    const out = await call("helper", "PATCH", `admin/users/${ids.west}`, { status: "suspended" });
    expect(out.status).toBe(403);
    expect(out.json.error.message).toMatch(/outside your admin role's scope/);
    expect((await call("helper", "POST", `admin/users/${ids.west}/sign-out`)).status).toBe(403);
  });

  it("invites only on its own domains, and can't import or export everyone", async () => {
    expect((await call("helper", "POST", "admin/invitations", { displayName: "New East", localPart: "neweast", domainId: eastDomain, role: "user" })).status).toBe(200);
    expect((await call("helper", "POST", "admin/invitations", { displayName: "New Main", localPart: "newmain", domainId: mainDomain, role: "user" })).status).toBe(403);
    const inv = await call("helper", "GET", "admin/invitations");
    expect(inv.json.map((i: { address: string }) => i.address)).toEqual(["neweast@east.sr.test"]);
    expect((await call("helper", "GET", "admin/users/export")).status).toBe(403);
    expect((await call("helper", "POST", "admin/users/import/preview", { csv: "email\nx@east.sr.test", mode: "invite" })).status).toBe(403);
  });

  it("read-only areas can be viewed but not changed", async () => {
    expect((await call("helper", "GET", "admin/reports?days=7")).status).toBe(200);
    const change = await call("helper", "PUT", "admin/reports/schedule", { frequency: "weekly", recipients: ["ann@sr.test"] });
    expect(change.status).toBe(403);
    expect(change.json.error.message).toMatch(/only view this area/);
  });

  it("refuses read-only areas the role doesn't have, and scope ids from other organizations", async () => {
    const sup = await adminContext(ids.ann!);
    await expect(createRole(sup, { name: "Bad", permissions: ["users"], readOnly: ["audit"] })).rejects.toThrow(/among the role's areas/);
    await expect(createRole(sup, { name: "Bad2", permissions: ["users"], scopeDomainIds: ["00000000-0000-0000-0000-000000000000"] })).rejects.toThrow(/this organization's/);
  });
});
