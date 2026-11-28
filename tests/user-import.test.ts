import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { createSession, login, register, resolveSession } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { assignRole, createRole } from "@/server/admin/roles";
import { previewImport, runImport } from "@/server/admin/user-import";
import { recoveryStatus } from "@/server/auth/recovery";
import { setTransport } from "@/server/mail/delivery";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ctx: Awaited<ReturnType<typeof adminContext>>;
let helpToken = "";
const sent: { to: string[] }[] = [];

async function call(token: string, method: string, url: string, body?: unknown) {
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${url}`, { method, headers: { cookie: `rm_session=${token}`, origin: "http://localhost:3000", "content-type": "application/json" }, body: JSON.stringify(body) }), url.split("/"));
  return { status: res.status, json: await res.json() };
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { sent.push(env); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Im", domain: "im.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: null, userAgent: null });
  ctx = await adminContext(r.user.id);
  await createRole(ctx, { name: "Help desk", permissions: ["users"] });
  await createRole(ctx, { name: "Auditor", permissions: ["audit"] });
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const inv = await createInvitation(ctx, { displayName: "Hal", localPart: "hal", domainId, role: "user" });
  const hal = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  const help = (await getDb().query.adminRoles.findFirst({ where: eq(schema.adminRoles.name, "Help desk") }))!;
  await assignRole(ctx, hal, help.id);
  helpToken = (await createSession(hal, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
});

describe("bulk CSV user import", () => {
  it("previews every row with clear problems and changes nothing", async () => {
    const csv = [
      "First name,Last name,Email,Personal email,Role,Quota (GB),Admin role,Password,Department",
      "Ada,Lovelace,ada,ada@home.example,user,10,Auditor,,Research", // local part → primary domain
      "Alan,Turing,alan@im.test,,admin,,,,",
      "Grace,Hopper,grace@elsewhere.example,,,,,,",            // not our domain
      "Hal,Again,hal@im.test,,,,,,",                             // already a user
      "Dup,One,alan,,,,,,",                                       // duplicate of line 3
      ",,nobody,,,,,,",                                           // no name
      "Bad,Quota,bq,,,lots,,,",
      "Pw,User,pw,,,,,secret,",                                   // passwords aren't used for invitations
      "Who,Role,wr,,,,Nonexistent,,",
    ].join("\r\n");
    const p = await previewImport(ctx, { csv, mode: "invite" });
    const by = Object.fromEntries(p.rows.map((r) => [r.line, r]));
    expect(by[2]).toMatchObject({ address: "ada@im.test", displayName: "Ada Lovelace", quotaGb: 10, adminRole: "Auditor", notifyEmail: "ada@home.example", errors: [] });
    expect(by[3]).toMatchObject({ address: "alan@im.test", role: "admin", errors: [] });
    expect(by[4]!.errors.join()).toMatch(/isn't one of your organization's domains/);
    expect(by[5]!.errors.join()).toMatch(/already in use/);
    expect(by[6]!.errors.join()).toMatch(/Same address as line 3/);
    expect(by[7]!.errors.join()).toMatch(/Name is missing/);
    expect(by[8]!.errors.join()).toMatch(/Quota should be/);
    expect(by[9]!.errors.join()).toMatch(/don't use passwords/);
    expect(by[10]!.errors.join()).toMatch(/no admin role called/);
    expect(p).toMatchObject({ ready: 2, unknownColumns: ["Department"] });
    expect(await getDb().query.authTokens.findFirst({ where: eq(schema.authTokens.email, "ada@im.test") })).toBeUndefined();
    await expect(previewImport(ctx, { csv: "Name,Phone\r\nx,1", mode: "invite" })).rejects.toThrow(/Email/);
  });

  it("invites ready rows, emails them, and applies quota and admin role on acceptance", async () => {
    const csv = "Name,Email,Personal email,Quota (GB),Admin role\r\nAda Lovelace,ada,ada@home.example,10,Auditor\r\nBob Ray,bob,,,\r\nBad Row,bad@nope.example,,,\r\n";
    const r = await runImport(ctx, { csv, mode: "invite" });
    expect(r).toMatchObject({ invited: 2, skipped: 1, failed: 0 });
    expect(r.results.find((x) => x.address === "ada@im.test")).toMatchObject({ status: "invited", emailed: true });
    expect(r.results.find((x) => x.address === "bob@im.test")).toMatchObject({ status: "invited", emailed: false, link: expect.stringContaining("/invite/") });
    await drainJobs();
    expect(sent.some((s) => s.to.includes("ada@home.example"))).toBe(true);
    const ada = await acceptInvitation(r.results.find((x) => x.address === "ada@im.test")!.link!.split("/").pop()!, { password: PW });
    expect(ada.mailbox.quotaBytes).toBe(10 * 1024 ** 3);
    expect((await adminContext(ada.user.id)).customRoleName).toBe("Auditor");
    // Importing the same file again: everyone is already there.
    expect(await runImport(ctx, { csv, mode: "invite" })).toMatchObject({ invited: 0, skipped: 3 });
  });

  it("creates accounts at once with temporary passwords that must be changed", async () => {
    const csv = "Name,Email,Password,Quota (GB),Personal email\r\nCy Park,cy,,2,cy@home.example\r\nDee Fox,dee,Given-Passw0rd!,,\r\nWeak Pw,weak,short,,\r\n";
    const r = await runImport(ctx, { csv, mode: "create" });
    expect(r).toMatchObject({ created: 2, skipped: 1 });
    expect(r.results.find((x) => x.address === "weak@im.test")!.message).toMatch(/Password/);
    const cy = r.results.find((x) => x.address === "cy@im.test")!;
    expect(cy.password).toMatch(/^.{16,}$/);
    expect(r.results.find((x) => x.address === "dee@im.test")!.password).toBeUndefined(); // given in the file: not echoed back
    const mb = await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.address, "cy@im.test") });
    expect(mb?.quotaBytes).toBe(2 * 1024 ** 3);
    const s = await login("cy@im.test", cy.password!, { ip: null, userAgent: null });
    expect((await resolveSession(s.token))?.requiredActions).toContain("password_change");
    expect((await login("dee@im.test", "Given-Passw0rd!", { ip: null, userAgent: null })).status).toBe("ok");
    const cyUser = await getDb().query.users.findFirst({ where: eq(schema.users.email, "cy@im.test") });
    expect(await recoveryStatus(cyUser!.id)).toMatchObject({ email: "cy@home.example", verified: false });
    const logged = await getDb().select().from(schema.auditLogs).where(and(eq(schema.auditLogs.action, "admin.user.import"), eq(schema.auditLogs.orgId, ctx.orgId)));
    expect(logged.length).toBe(3);
  });

  it("limits file size and follows admin roles", async () => {
    const many = ["Name,Email", ...Array.from({ length: 201 }, (_, i) => `P ${i},p${i}`)].join("\r\n");
    await expect(previewImport(ctx, { csv: many, mode: "create" })).rejects.toThrow(/up to 200/);
    expect((await previewImport(ctx, { csv: many, mode: "invite" })).ready).toBe(201);
    // A Help desk role can import people but not administrators or admin roles.
    const r = await call(helpToken, "POST", "admin/users/import", { csv: "Name,Email,Role,Admin role\r\nEve,eve,,\r\nBoss,boss,admin,\r\nAud,aud,,Auditor\r\n", mode: "invite", sendEmails: false });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ invited: 1, skipped: 2 });
    expect(r.json.results.find((x: { address: string }) => x.address === "boss@im.test").message).toMatch(/Only administrators/);
  });
});
