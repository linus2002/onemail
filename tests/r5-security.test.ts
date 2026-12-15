import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, login, register } from "@/server/auth/service";
import { requireMailbox } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation, updateUser } from "@/server/admin/admin";
import { assignRole, createRole } from "@/server/admin/roles";
import { createShared } from "@/server/admin/shared";
import { createScimToken } from "@/server/directory/scim";
import { createAppPassword } from "@/server/access/auth";
import { createApiToken } from "@/server/api/tokens";
import { addForwardingAddress } from "@/server/mail/forwarding";
import { dispatch } from "@/server/api/router";
import { getDb, getPool, schema } from "@/server/db";
import { SlidingWindow } from "@/server/platform/rate-limit";
import { isPrivateOrigin } from "@/server/env";

const PW = "a-very-strong-password";
const ids: Record<string, string> = {};
const cookies: Record<string, string> = {};
let orgId = "", domainId = "", sharedId = "", scimToken = "";

async function call(who: string, method: string, url: string, body?: unknown) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, {
    method, headers: { cookie: `rm_session=${cookies[who]}`, origin: "http://localhost:3000", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(req, url.split("?")[0]!.split("/"));
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
async function scim(method: string, path: string, body?: unknown) {
  const req = new NextRequest(`http://localhost/api/scim/v2/${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: `Bearer ${scimToken}`, "content-type": "application/scim+json", origin: "https://idp.example" },
  });
  const res = await dispatch(req, ["scim", "v2", ...path.split("/")]);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const member = async (userId: string) => (await getDb().query.orgMembers.findFirst({ where: eq(schema.orgMembers.userId, userId) }))!;
const userRow = async (userId: string) => (await getDb().query.users.findFirst({ where: eq(schema.users.id, userId) }))!;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "R5", domain: "r5.test", localPart: "ann", displayName: "Ann (super)", password: PW }, { ip: null, userAgent: null });
  orgId = r.org.id; ids.ann = r.user.id;
  const sup = await adminContext(ids.ann);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  for (const key of ["cy", "dee", "eve", "fay"]) {
    const inv = await createInvitation(sup, { displayName: key, localPart: key, domainId, role: "user" });
    ids[key] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  }
  const help = await createRole(sup, { name: "Help desk", permissions: ["users"] });
  await assignRole(sup, ids.cy!, help.id);
  for (const k of Object.keys(ids)) cookies[k] = (await createSession(ids[k]!, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
  sharedId = (await createShared(sup, { displayName: "Support", localPart: "support", domainId, members: [{ userId: ids.dee!, access: "delegate" }] })).id;
  scimToken = (await createScimToken(orgId, ids.ann, "Okta")).token;
});

describe("round 5 security fixes", () => {
  it("a custom role can't resend or revoke an invitation that gives admin access", async () => {
    const sup = await adminContext(ids.ann!);
    const boss = await createInvitation(sup, { displayName: "Boss", localPart: "boss", domainId, role: "admin" });
    const plain = await createInvitation(sup, { displayName: "Gus", localPart: "gus", domainId, role: "user" });
    const list = (await call("ann", "GET", "admin/invitations")).json as { id: string; address: string }[];
    const bossId = list.find((i) => i.address === "boss@r5.test")!.id, plainId = list.find((i) => i.address === "gus@r5.test")!.id;
    expect((await call("cy", "POST", `admin/invitations/${bossId}/resend`)).status).toBe(403);
    expect((await call("cy", "DELETE", `admin/invitations/${bossId}`)).status).toBe(403);
    expect((await call("cy", "POST", `admin/invitations/${plainId}/resend`)).status).toBe(200);
    expect((await call("ann", "POST", `admin/invitations/${bossId}/resend`)).status).toBe(200);
    expect(boss.url && plain.url).toBeTruthy();
  });

  it("anyone with admin access signs in with their own password, never the directory's", async () => {
    // Linked before the fix (or linked, then promoted): the directory isn't even consulted.
    await getDb().update(schema.users).set({ directoryManaged: true, directoryDn: "uid=fay,dc=r5" }).where(eq(schema.users.id, ids.fay!));
    await getDb().update(schema.orgMembers).set({ role: "admin" }).where(eq(schema.orgMembers.userId, ids.fay!));
    expect((await login("fay@r5.test", PW, { ip: "127.0.0.1", userAgent: "vitest" })).status).toBe("ok");
    await getDb().update(schema.orgMembers).set({ role: "user" }).where(eq(schema.orgMembers.userId, ids.fay!));
    // Promoting someone unlinks them.
    await updateUser(await adminContext(ids.ann!), ids.fay!, { role: "admin" });
    expect((await userRow(ids.fay!)).directoryManaged).toBe(false);
    await updateUser(await adminContext(ids.ann!), ids.fay!, { role: "user" });
  });

  it("SCIM can't reactivate an administrator, and a PUT without `active` leaves the status alone", async () => {
    const sup = await adminContext(ids.ann!);
    await updateUser(sup, ids.fay!, { role: "admin" });
    await updateUser(sup, ids.fay!, { status: "suspended" });
    expect((await scim("PATCH", `Users/${ids.fay}`, { Operations: [{ op: "replace", path: "active", value: true }] })).body).toMatchObject({ status: "400", scimType: "mutability" });
    expect((await member(ids.fay!)).status).toBe("suspended");
    await updateUser(sup, ids.fay!, { status: "active" });
    await updateUser(sup, ids.fay!, { role: "user" });
    await updateUser(sup, ids.eve!, { status: "suspended" });
    const put = await scim("PUT", `Users/${ids.eve}`, { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "eve@r5.test", displayName: "Eve Renamed" });
    expect(put.status).toBe(200);
    expect((await member(ids.eve!)).status).toBe("suspended");
    await updateUser(sup, ids.eve!, { status: "active" });
  });

  it("app passwords and API tokens need the password or a fresh sign-in", async () => {
    const s = await createSession(ids.eve!, { ip: "127.0.0.1", userAgent: "vitest" }, false);
    const sessionId = (await getDb().query.sessions.findFirst({ where: eq(schema.sessions.userId, ids.eve!), orderBy: (t, { desc }) => desc(t.createdAt) }))!.id;
    expect(s.token).toBeTruthy();
    expect((await createAppPassword(ids.eve!, "Phone", { sessionId })).password).toBeTruthy(); // just signed in
    await getPool().query("update sessions set created_at = now() - interval '1 hour' where id = $1", [sessionId]);
    await expect(createAppPassword(ids.eve!, "Laptop", { sessionId })).rejects.toThrow(/Password is incorrect/);
    expect((await createAppPassword(ids.eve!, "Laptop", { sessionId, password: PW })).password).toBeTruthy();
    await expect(createApiToken(ids.eve!, { name: "CRM", access: "read", expiresInDays: null }, { sessionId })).rejects.toThrow(/Password is incorrect/);
    expect((await createApiToken(ids.eve!, { name: "CRM", access: "read", expiresInDays: null }, { sessionId, password: PW })).token).toMatch(/^rm_/);
    // An account without a password (single sign-on) can only show it's them with a fresh sign-in.
    await getDb().update(schema.users).set({ passwordHash: "!sso" }).where(eq(schema.users.id, ids.eve!));
    await expect(createAppPassword(ids.eve!, "Tablet", { sessionId, password: "anything" })).rejects.toThrow(/sign in again/);
  });

  it("suspending a delegate stops the forwarding they set up in a shared mailbox", async () => {
    const ctx = await requireMailbox(ids.dee!, sharedId, "send");
    await addForwardingAddress(ctx, ids.dee!, "cy@r5.test");
    const before = await getDb().select().from(schema.forwardingAddresses).where(eq(schema.forwardingAddresses.mailboxId, sharedId));
    expect(before.map((f) => f.createdBy)).toEqual([ids.dee]);
    await updateUser(await adminContext(ids.ann!), ids.dee!, { status: "suspended" });
    expect(await getDb().select().from(schema.forwardingAddresses).where(eq(schema.forwardingAddresses.mailboxId, sharedId))).toEqual([]);
    await updateUser(await adminContext(ids.ann!), ids.dee!, { status: "active" });
  });

  it("editing a filter keeps who made it, unless the edit changes what it sends out", async () => {
    await getDb().insert(schema.mailboxAccess).values({ mailboxId: sharedId, userId: ids.ann!, permission: "delegate" }).onConflictDoNothing();
    const body = { name: "To boss", direction: "incoming", match: "always", conditions: [], actions: [{ type: "forward", to: "boss@far.example" }] };
    cookies.dee = (await createSession(ids.dee!, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
    const made = await call("ann", "POST", `mailboxes/${sharedId}/filters`, body);
    expect(made.status).toBe(200);
    const by = async () => (await getDb().query.filters.findFirst({ where: eq(schema.filters.id, made.json.id) }))!.createdBy;
    expect(await by()).toBe(ids.ann);
    expect((await call("dee", "PUT", `mailboxes/${sharedId}/filters/${made.json.id}`, { ...body, name: "Renamed" })).status).toBe(200);
    expect(await by()).toBe(ids.ann);
    expect((await call("dee", "PUT", `mailboxes/${sharedId}/filters/${made.json.id}`, { ...body, actions: [{ type: "forward", to: "dee-home@far.example" }] })).status).toBe(200);
    expect(await by()).toBe(ids.dee);
  });
});

describe("rate limit table", () => {
  it("never forgets a live key to make room: new keys share an overflow counter instead", () => {
    const w = new SlidingWindow(60_000, 3);
    expect(w.take("victim", 2, 1000)).toBe(true);
    expect(w.take("victim", 2, 1000)).toBe(true);
    expect(w.take("victim", 2, 1000)).toBe(false);
    for (let i = 0; i < 50; i++) w.take(`junk${i}`, 2, 1000);
    expect(w.size).toBeLessThanOrEqual(4); // 3 keys + the overflow counter
    expect(w.take("victim", 2, 1000)).toBe(false); // still limited
    expect(w.take("victim", 2, 70_000)).toBe(true); // once its window has passed
  });
});

describe("private addresses", () => {
  it("counts home and office networks as private, and real hostnames as public", () => {
    for (const o of ["http://localhost:3000", "http://192.168.1.20:3000", "http://10.0.0.5", "http://172.20.1.1", "http://mail.lan", "http://box.local:8080", "http://devbox", "http://[::ffff:127.0.0.1]:3000", "http://[fd00::1]"]) expect(isPrivateOrigin(o), o).toBe(true);
    for (const o of ["https://mail.example.com", "https://8.8.8.8", "http://172.32.0.1", "https://[2001:db8::1]"]) expect(isPrivateOrigin(o), o).toBe(false);
  });
});
