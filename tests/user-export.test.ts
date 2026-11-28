import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation, updateUser } from "@/server/admin/admin";
import { assignRole, createRole } from "@/server/admin/roles";
import { createGroup, addAlias } from "@/server/admin/groups";
import { createPolicy, assignPolicy } from "@/server/admin/policies";
import { previewImport } from "@/server/admin/user-import";
import { parseCsvRows } from "@/server/apps/formats";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const tok: Record<string, string> = {};
let ctx: Awaited<ReturnType<typeof adminContext>>;

async function get(who: string, url: string) {
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${url}`, { headers: { cookie: `rm_session=${tok[who]}` } }), url.split("?")[0]!.split("/"));
  const bytes = new Uint8Array(await res.arrayBuffer());
  // Decode without dropping the BOM (Response.text() strips it), so the test sees the file exactly as downloaded.
  return { status: res.status, headers: res.headers, bytes, text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes) };
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Ex", domain: "ex.test", localPart: "ann", displayName: "Ann Admin", password: PW }, { ip: null, userAgent: null });
  ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const make = async (localPart: string, displayName: string) => (await acceptInvitation((await createInvitation(ctx, { displayName, localPart, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  const ben = await make("ben", "=HYPERLINK(\"http://evil\")"); // a name a spreadsheet would run
  const cy = await make("cy", "Cy Park");
  const audId = await make("aud", "Aud Itor");
  const benMb = (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, "ben@ex.test") }))!.id;
  await addAlias(ctx, ben, { localPart: "benny", domainId });
  await createGroup(ctx, { name: "Sales", localPart: "sales", domainId, access: "org" }, [benMb]);
  const strict = await createPolicy(ctx, { name: "Contractors" });
  await assignPolicy(ctx, strict.id, [benMb]);
  await updateUser(ctx, cy, { status: "suspended" });
  const help = await createRole(ctx, { name: "Help desk", permissions: ["users"] });
  const aud = await createRole(ctx, { name: "Auditor", permissions: ["audit"] });
  await assignRole(ctx, audId, aud.id);
  const helpId = await make("hd", "Help Desk");
  await assignRole(ctx, helpId, help.id);
  await getDb().update(schema.users).set({ recoveryEmail: "cy@home.example" }).where(eq(schema.users.id, cy));
  await createInvitation(ctx, { displayName: "Pending Person", localPart: "pending", domainId, role: "user", notifyEmail: "p@home.example" }, { sendEmail: false, quotaBytes: 3 * 1024 ** 3 });
  for (const [k, id] of [["ann", r.user.id], ["aud", audId], ["hd", helpId]] as const) tok[k] = (await createSession(id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
});

describe("user CSV export", () => {
  it("downloads every user with their details, safely", async () => {
    const r = await get("ann", "admin/users/export");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toMatch(/^attachment; filename="users-\d{4}-\d{2}-\d{2}\.csv"$/);
    expect([...r.bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM for Excel
    const [head, ...rows] = parseCsvRows(r.text.slice(1));
    expect(head!.slice(0, 6)).toEqual(["Name", "Email", "Role", "Admin role", "Quota (GB)", "Personal email"]);
    const col = (name: string) => head!.indexOf(name);
    const by = Object.fromEntries(rows.map((x) => [x[1], x]));
    expect(Object.keys(by).sort()).toEqual(["ann@ex.test", "aud@ex.test", "ben@ex.test", "cy@ex.test", "hd@ex.test"]);
    expect(by["ann@ex.test"]![col("Role")]).toBe("super admin");
    expect(by["ben@ex.test"]![col("Name")]).toBe(`'=HYPERLINK("http://evil")`); // formula neutralised
    expect(by["ben@ex.test"]![col("Aliases")]).toBe("benny@ex.test");
    expect(by["ben@ex.test"]![col("Mail policy")]).toBe("Contractors");
    expect(by["cy@ex.test"]![col("Status")]).toBe("suspended");
    expect(by["cy@ex.test"]![col("Personal email")]).toBe("cy@home.example");
    expect(by["cy@ex.test"]![col("Recovery email confirmed")]).toBe("no");
    expect(by["aud@ex.test"]![col("Admin role")]).toBe("Auditor");
    expect(by["aud@ex.test"]![col("Quota (GB)")]).toBe("5");
    expect(by["aud@ex.test"]![col("Created (UTC)")]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(r.text).not.toContain("pending@ex.test");
  });

  it("can include pending invitations, and the file imports back", async () => {
    const r = await get("ann", "admin/users/export?invitations=1");
    const rows = parseCsvRows(r.text.slice(1));
    const pending = rows.find((x) => x[1] === "pending@ex.test")!;
    expect(pending.slice(0, 7)).toEqual(["Pending Person", "pending@ex.test", "user", "", "3", "p@home.example", "invited"]);
    const p = await previewImport(ctx, { csv: r.text, mode: "invite" });
    expect(p.columns).toEqual(expect.arrayContaining(["email", "name", "role", "adminRole", "quota", "notify"]));
    expect(p.rows.every((x) => x.errors.some((e) => /already in use|pending invitation/.test(e)))).toBe(true); // everyone already exists here
  });

  it("needs the Users permission and is audit-logged", async () => {
    expect((await get("aud", "admin/users/export")).status).toBe(403);
    expect((await get("hd", "admin/users/export")).status).toBe(200);
    const logged = await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "admin.user.export"));
    expect(logged.length).toBe(3);
  });
});
