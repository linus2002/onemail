import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { addAsset, cleanTemplateHtml, deleteTemplate, fillTemplate, renderFor, saveTemplate } from "@/server/mail/org-signatures";
import { getDb, schema } from "@/server/db";

// A 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

describe("filling in a signature template", () => {
  it("puts in the person's details, escaped, and leaves out lines whose fields are all empty", () => {
    const html = "<p>{{name}}</p><p>{{job_title}} · {{department}}</p><p>Mobile: {{mobile}}</p><p>Keep {{unknown}}</p>";
    const out = fillTemplate(html, { name: "Ann <Lee>", job_title: "Engineer", department: "", mobile: null });
    expect(out).toContain("<p>Ann &lt;Lee&gt;</p>");
    expect(out).toContain("<p>Engineer · </p>");
    expect(out).not.toContain("Mobile:");
    expect(out).toContain("{{unknown}}");
  });

  it("keeps our own image references and removes scripts", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    const out = cleanTemplateHtml(`<p>Hi<script>alert(1)</script></p><img src="cid:sigasset-${id}@relaymail"><img src="cid:other@x">`);
    expect(out).toContain(`cid:sigasset-${id}@relaymail`);
    expect(out).not.toContain("script");
    expect(out).not.toContain("cid:other@x");
  });
});

describe("organization signature on send", () => {
  let ctx: MailboxContext, orgId: string, userId: string;
  const compose = (over: Partial<ComposeInput>): ComposeInput => ({
    from: ctx.address, to: "client@far.example", cc: "", bcc: "", subject: "", html: "<p>Body</p>", plainText: false, priority: "normal",
    requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
  });
  const sent = (subject: string) => getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, subject)) });

  beforeAll(async () => {
    await resetDb();
    setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
    const r = await register({ orgName: "Sig Co", domain: "sig.test", localPart: "ann", displayName: "Ann Lee", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    orgId = r.org.id; userId = r.user.id;
    ctx = await requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
    await getDb().update(schema.users).set({ jobTitle: "Head of Ops" }).where(eq(schema.users.id, userId));
  });

  it("adds an automatic signature with its image as an inline part", async () => {
    const asset = await addAsset(orgId, PNG, "logo.png");
    const t = await saveTemplate(orgId, null, { name: "Company", html: `<p>{{name}} — {{job_title}}</p><p>Mobile: {{mobile}}</p><img src="cid:${asset.cid}">`, scopeKind: "org", scopeIds: [], mode: "auto" });
    const shown = await renderFor(userId, orgId, ctx.mailboxId, ctx.address, false);
    expect(shown?.mode).toBe("auto");
    expect(shown?.html).toContain("Ann Lee — Head of Ops");

    await sendMessage(ctx, compose({ subject: "With signature" }), { undoSeconds: 0 });
    await drainJobs();
    const m = await sent("With signature");
    expect(m?.htmlBody).toContain("Ann Lee — Head of Ops");
    expect(m?.htmlBody).not.toContain("Mobile:");
    const inline = await getDb().select().from(schema.attachments).where(eq(schema.attachments.messageId, m!.id));
    expect(inline.some((a) => a.isInline && a.contentId === `sigasset-${asset.id}@relaymail`)).toBe(true);
    await deleteTemplate(orgId, t.id);
  });

  it("does not add a changeable (default) signature on the server", async () => {
    const t = await saveTemplate(orgId, null, { name: "Optional", html: "<p>Optional sig {{name}}</p>", scopeKind: "org", scopeIds: [], mode: "default" });
    await sendMessage(ctx, compose({ subject: "Without signature" }), { undoSeconds: 0 });
    await drainJobs();
    expect((await sent("Without signature"))?.htmlBody).not.toContain("Optional sig");
    await deleteTemplate(orgId, t.id);
  });
});
