import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { listPolicies, updatePolicy } from "@/server/admin/policies";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { checkContent, detect, dlpRuleSchema, findKeyword } from "@/server/mail/dlp";
import { getDb, schema } from "@/server/db";

describe("content detectors", () => {
  it("finds card numbers that pass Luhn, in any grouping, and ignores look-alikes", () => {
    expect(detect("card 4111 1111 1111 1111 exp 12/29", ["credit_card"])).toEqual(["credit_card"]);
    expect(detect("4111-1111-1111-1111", ["credit_card"])).toEqual(["credit_card"]);
    expect(detect("5500005555555559", ["credit_card"])).toEqual(["credit_card"]);
    expect(detect("order 4111 1111 1111 1112", ["credit_card"])).toEqual([]); // bad checksum
    expect(detect("0000000000000000", ["credit_card"])).toEqual([]);
    expect(detect("call +1 555 0100", ["credit_card"])).toEqual([]);
  });
  it("finds IBANs by their mod-97 check, and valid-looking SSNs", () => {
    expect(detect("Pay to GB82 WEST 1234 5698 7654 32 please", ["iban"])).toEqual(["iban"]);
    expect(detect("DE89370400440532013000", ["iban"])).toEqual(["iban"]);
    expect(detect("GB82 WEST 1234 5698 7654 33", ["iban"])).toEqual([]);
    expect(detect("SSN 123-45-6789", ["us_ssn"])).toEqual(["us_ssn"]);
    expect(detect("ref 000-12-3456 or 900-12-3456", ["us_ssn"])).toEqual([]);
  });
  it("matches keywords as whole words or phrases, any case", () => {
    expect(findKeyword("This is CONFIDENTIAL.", ["confidential"])).toBe("confidential");
    expect(findKeyword("nonconfidential stuff", ["confidential"])).toBeNull();
    expect(findKeyword("about Project\n Falcon today", ["project falcon"])).toBe("project falcon");
    expect(findKeyword("costs $5 (approx.)", ["(approx.)"])).toBe("(approx.)");
  });
  it("respects scope and requires something to look for", () => {
    const rules = [dlpRuleSchema.parse({ name: "Cards", detectors: ["credit_card"] })];
    expect(checkContent(rules, "4111111111111111", false)).toBeNull();
    expect(checkContent(rules, "4111111111111111", true)?.rule).toBe("Cards");
    expect(dlpRuleSchema.safeParse({ name: "Empty" }).success).toBe(false);
  });
});

describe("content rules on sending", () => {
  let ctx: Awaited<ReturnType<typeof adminContext>>, mb: MailboxContext, policyId: string;
  const compose = (over: Partial<ComposeInput>): ComposeInput => ({
    from: mb.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
    requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
  });

  beforeAll(async () => {
    await resetDb();
    setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
    const r = await register({ orgName: "Dlp", domain: "dlp.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    ctx = await adminContext(r.user.id);
    const box = (await listAccessibleMailboxes(r.user.id))[0]!;
    mb = await requireMailbox(r.user.id, box.id, "send");
    policyId = (await listPolicies(ctx)).find((p) => p.isDefault)!.id;
    const p = await getDb().query.mailPolicies.findFirst({ where: eq(schema.mailPolicies.id, policyId) });
    await updatePolicy(ctx, policyId, { rules: { ...(p!.rules as object), contentRules: [
      { name: "Payment data", detectors: ["credit_card"], scope: "external" },
      { name: "Falcon", keywords: ["project falcon"], scope: "all" },
    ] } });
  });

  it("refuses mail outside the organization with a card number, saying which rule", async () => {
    await expect(sendMessage(mb, compose({ to: "x@far.example", subject: "Card", html: "<p>4111 1111 1111 1111</p>" }), { undoSeconds: 0 }))
      .rejects.toThrow(/payment card number.*"Payment data"/);
    // Internal recipients are fine for an external-only rule.
    await expect(sendMessage(mb, compose({ to: "ann@dlp.test", subject: "Card", html: "<p>4111 1111 1111 1111</p>" }), { undoSeconds: 0 })).resolves.toBeTruthy();
  });

  it("checks the subject too, and all-mail rules apply internally", async () => {
    await expect(sendMessage(mb, compose({ to: "ann@dlp.test", subject: "Re: Project Falcon" }), { undoSeconds: 0 })).rejects.toThrow(/"Falcon"/);
    await expect(sendMessage(mb, compose({ to: "x@far.example", subject: "Lunch" }), { undoSeconds: 0 })).resolves.toBeTruthy();
  });
});
