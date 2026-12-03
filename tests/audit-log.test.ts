import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { auditSettings, exportAudit, purgeAuditLogs, setAuditSettings } from "@/server/admin/audit-log";
import { getDb, schema } from "@/server/db";

let owner: Awaited<ReturnType<typeof adminContext>>, admin2: Awaited<ReturnType<typeof adminContext>>, orgId: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Aud", domain: "aud.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  orgId = r.org.id;
  owner = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  const inv = await createInvitation(owner, { displayName: "Bo", localPart: "bo", domainId, role: "admin" });
  const bo = (await acceptInvitation(inv.url.split("/").pop()!, { password: "a-very-strong-password" })).user.id;
  admin2 = await adminContext(bo);
  await getDb().insert(schema.auditLogs).values([
    { orgId, action: "admin.user.update", meta: { note: "=HYPERLINK(\"x\")" }, createdAt: new Date(Date.now() - 400 * 86400_000) },
    { orgId, action: "user.password_change", createdAt: new Date(Date.now() - 10 * 86400_000) },
  ]);
});

describe("audit log export and retention", () => {
  it("exports CSV that spreadsheets can't execute, filtered by action", async () => {
    const all = await exportAudit(owner, {});
    expect(all.csv.split("\r\n")[0]).toContain("Time (UTC)");
    expect(all.csv).toContain("user.password_change");
    expect(all.csv).not.toMatch(/,=HYPERLINK/); // formula-injection safe
    const only = await exportAudit(owner, { action: "user." });
    expect(only.csv).not.toContain("admin.user.update");
    expect((await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "admin.audit.export"))).length).toBe(2);
  });

  it("only the super admin sets retention, at least 90 days, and old entries are purged", async () => {
    await expect(setAuditSettings(admin2, { retentionDays: 365 })).rejects.toThrow(/Only the super admin/);
    await expect(setAuditSettings(owner, { retentionDays: 30 })).rejects.toThrow();
    await setAuditSettings(owner, { retentionDays: 365 });
    expect(await auditSettings(orgId)).toEqual({ retentionDays: 365 });
    expect(await purgeAuditLogs()).toBe(1);
    const left = (await getDb().select({ a: schema.auditLogs.action }).from(schema.auditLogs).where(eq(schema.auditLogs.orgId, orgId))).map((r) => r.a);
    expect(left).toContain("user.password_change");
    expect(left).toContain("admin.audit.retention"); // the change itself is logged
    expect(left).not.toContain("admin.user.update");
    await setAuditSettings(owner, { retentionDays: null });
    expect(await purgeAuditLogs()).toBe(0);
  });
});
