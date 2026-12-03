import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { saveDraft, sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

let ctx: MailboxContext, userId: string, otherSig: string, mySig: string, templateId: string;
const compose = (over: Partial<ComposeInput>): ComposeInput => ({
  from: ctx.address, to: "client@far.example", cc: "", bcc: "", subject: "Quote", html: "<p>Here is the quote.</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
const sentBody = async (subject: string) => getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, subject)) });

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "App", domain: "app.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  ctx = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "send");
  const other = await register({ orgName: "Oth", domain: "oth-app.test", localPart: "zed", displayName: "Zed", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  [{ id: mySig }] = await getDb().insert(schema.signatures).values({ userId, name: "Legal", html: "<p>Ann Lee · Confidential</p><script>x()</script>" }).returning({ id: schema.signatures.id }) as [{ id: string }];
  [{ id: otherSig }] = await getDb().insert(schema.signatures).values({ userId: other.user.id, name: "Zed", html: "<p>Zed's signature</p>" }).returning({ id: schema.signatures.id }) as [{ id: string }];
  templateId = (await saveDraft(ctx, compose({ subject: "Terms", html: "<p>Payment within 30 days.</p>", saveAsTemplate: true }))).id;
});

describe("outgoing filters that add text", () => {
  it("appends the template and the sender's signature, sanitized", async () => {
    await getDb().insert(schema.filters).values({
      mailboxId: ctx.mailboxId, name: "Clients", direction: "outgoing", match: "all", position: 0,
      conditions: [{ field: "to", op: "contains", value: "far.example" }],
      actions: [{ type: "add_template", templateId }, { type: "add_signature", signatureId: mySig }, { type: "add_signature", signatureId: otherSig }],
    });
    await sendMessage(ctx, compose({}), { undoSeconds: 0 });
    await drainJobs();
    const m = await sentBody("Quote");
    expect(m?.htmlBody).toContain("Here is the quote.");
    expect(m?.htmlBody).toContain("Payment within 30 days.");
    expect(m?.htmlBody).toContain("Ann Lee · Confidential");
    expect(m?.htmlBody).not.toContain("<script");
    expect(m?.htmlBody).not.toContain("Zed's signature"); // not someone with access to this mailbox
    expect(m!.htmlBody!.indexOf("Payment")).toBeLessThan(m!.htmlBody!.indexOf("Confidential"));
    expect(m?.textBody).toContain("Payment within 30 days.");
  });

  it("adds plain text to plain-text messages", async () => {
    await sendMessage(ctx, compose({ subject: "Plain one", html: "Just text", plainText: true }), { undoSeconds: 0 });
    await drainJobs();
    const m = await sentBody("Plain one");
    expect(m?.htmlBody).toBeNull();
    expect(m?.textBody).toMatch(/Just text[\s\S]*Payment within 30 days\.[\s\S]*Confidential/);
  });
});
