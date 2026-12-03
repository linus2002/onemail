import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { login, register, resolveSession } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation, type AdminCtx } from "@/server/admin/admin";
import { createGroup, updateGroupPolicies } from "@/server/admin/groups";
import { createPolicy, updatePolicy } from "@/server/admin/policies";
import { policyForMailbox } from "@/server/mail/policy";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ctx: AdminCtx, benMb: string, benId: string, catMb: string, salesId: string, supportId: string, domainId: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Gp", domain: "gp.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ctx = await adminContext(r.user.id);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const join = async (local: string) => (await acceptInvitation((await createInvitation(ctx, { displayName: local, localPart: local, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  benId = await join("ben");
  const catId = await join("cat");
  benMb = (await listAccessibleMailboxes(benId))[0]!.id;
  catMb = (await listAccessibleMailboxes(catId))[0]!.id;
  salesId = (await createGroup(ctx, { name: "Sales", localPart: "sales", domainId }, [benMb])).id;
  supportId = (await createGroup(ctx, { name: "Support", localPart: "support", domainId }, [benMb, catMb])).id;
});

describe("policies per group", () => {
  it("gives members the group's mail policy unless they have their own; the first-listed policy wins", async () => {
    const strict = await createPolicy(ctx, { name: "Sales rules", rules: { blockedExtensions: ["zip"] } });
    const later = await createPolicy(ctx, { name: "Support rules", rules: { blockedExtensions: ["exe"] } });
    await updateGroupPolicies(ctx, supportId, { policyId: later.id });
    expect((await policyForMailbox(catMb)).policyId).toBe(later.id);
    await updateGroupPolicies(ctx, salesId, { policyId: strict.id });
    expect((await policyForMailbox(benMb)).policyId).toBe(strict.id); // in both groups: the older policy applies
    const own = await createPolicy(ctx, { name: "Ben only", rules: {} });
    await getDb().update(schema.mailboxes).set({ policyId: own.id }).where(eq(schema.mailboxes.id, benMb));
    expect((await policyForMailbox(benMb)).policyId).toBe(own.id); // assigned personally: wins
    await getDb().update(schema.mailboxes).set({ policyId: null }).where(eq(schema.mailboxes.id, benMb));
    await updatePolicy(ctx, strict.id, { rules: { blockedExtensions: ["zip", "rar"] } });
    expect((await policyForMailbox(benMb)).rules.blockedExtensions).toEqual(["zip", "rar"]);
  });

  it("requires two-factor for members only", async () => {
    await updateGroupPolicies(ctx, salesId, { requireMfa: true });
    const ben = await login("ben@gp.test", PW, { ip: null, userAgent: null });
    expect((await resolveSession(ben.token))?.requiredActions).toContain("mfa_setup");
    const cat = await login("cat@gp.test", PW, { ip: null, userAgent: null });
    expect((await resolveSession(cat.token))?.requiredActions).not.toContain("mfa_setup");
    await updateGroupPolicies(ctx, salesId, { requireMfa: false });
    expect((await resolveSession(ben.token))?.requiredActions).not.toContain("mfa_setup");
  });

  it("applies the group's spam threshold to members' incoming mail", async () => {
    // Missing Message-ID and Date: score 2, under the organization's threshold of 5.
    const send = (to: string, subject: string) => ingestRaw(Buffer.from(`From: x@far.example\r\nTo: ${to}\r\nSubject: ${subject}\r\n\r\nhello\r\n`), { mailFrom: "x@far.example", rcptTo: [to] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    await updateGroupPolicies(ctx, salesId, { spamThreshold: 1.5 });
    await send("ben@gp.test", "Strict check");
    await send("cat@gp.test", "Strict check");
    const kindOf = async (mailboxId: string) => {
      const m = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, "Strict check")) });
      return (await getDb().query.folders.findFirst({ where: eq(schema.folders.id, m!.folderId) }))!.kind;
    };
    expect(await kindOf(benMb)).toBe("spam");
    expect(await kindOf(catMb)).toBe("inbox");
  });

  it("checks each setting against the admin's permissions and the organization", async () => {
    const limited = { ...ctx, full: false, permissions: new Set(["groups"]) } as unknown as AdminCtx;
    await expect(updateGroupPolicies(limited, salesId, { requireMfa: true })).rejects.toThrow(/Security policies/);
    await expect(updateGroupPolicies(limited, salesId, { spamThreshold: 3 })).rejects.toThrow(/Spam control/);
    await expect(updateGroupPolicies(ctx, salesId, { policyId: "00000000-0000-0000-0000-000000000000" })).rejects.toThrow(/not found/i);
  });
});
