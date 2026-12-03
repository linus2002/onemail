import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { saveDraft, sendMessage, useTemplate, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { blobStore } from "@/server/platform/storage";
import { getDb, schema } from "@/server/db";

let ann: MailboxContext, zed: MailboxContext;
let templateId: string, fileId: string;
const compose = (c: MailboxContext, over: Partial<ComposeInput>): ComposeInput => ({
  from: c.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
async function person(orgName: string, domain: string, local: string) {
  const r = await register({ orgName, domain, localPart: local, displayName: local, password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  return requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  ann = await person("Tpl", "tpl.test", "ann");
  zed = await person("Other", "other-tpl.test", "zed");
  const { key } = await blobStore().put(Buffer.from("price list"));
  const [file] = await getDb().insert(schema.attachments).values([{ mailboxId: ann.mailboxId, filename: "prices.txt", contentType: "text/plain", sizeBytes: 10, blobKey: key }]).returning();
  fileId = file!.id;
  templateId = (await saveDraft(ann, compose(ann, { subject: "Price list", html: "<p>Here are our prices.</p>", to: "client@far.example", attachmentIds: [fileId], saveAsTemplate: true }))).id;
});

describe("templates", () => {
  it("hands out the template's content with fresh copies of its attachments", async () => {
    const t = await useTemplate(ann, templateId);
    expect(t).toMatchObject({ subject: "Price list", html: "<p>Here are our prices.</p>", to: [{ address: "client@far.example" }] });
    expect(t.attachments).toHaveLength(1);
    expect(t.attachments[0]!.id).not.toBe(fileId);
    const copy = await getDb().query.attachments.findFirst({ where: eq(schema.attachments.id, t.attachments[0]!.id) });
    expect(copy?.messageId).toBeNull();
    // The template keeps its own attachment.
    expect((await getDb().query.attachments.findFirst({ where: eq(schema.attachments.id, fileId) }))?.messageId).toBe(templateId);
  });

  it("sends a message started from a template with the template's attachment", async () => {
    const t = await useTemplate(ann, templateId);
    await sendMessage(ann, compose(ann, { to: "zed@other-tpl.test", subject: t.subject, html: t.html!, attachmentIds: t.attachments.map((a) => a.id) }), { undoSeconds: 0 });
    await drainJobs();
    const sent = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ann.mailboxId), eq(schema.messages.subject, "Price list"), eq(schema.messages.direction, "outbound")) });
    expect(sent).toBeTruthy();
    const atts = await getDb().select().from(schema.attachments).where(eq(schema.attachments.messageId, sent!.id));
    expect(atts.map((a) => a.filename)).toEqual(["prices.txt"]);
  });

  it("works for templates filed in a category (a subfolder of Templates)", async () => {
    const tpl = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, ann.mailboxId), eq(schema.folders.kind, "templates")) });
    const [cat] = await getDb().insert(schema.folders).values({ mailboxId: ann.mailboxId, name: "Sales", parentId: tpl!.id }).returning();
    const [plain] = await getDb().insert(schema.folders).values({ mailboxId: ann.mailboxId, name: "Projects" }).returning();
    await getDb().update(schema.messages).set({ folderId: cat!.id }).where(eq(schema.messages.id, templateId));
    expect((await useTemplate(ann, templateId)).subject).toBe("Price list");
    await getDb().update(schema.messages).set({ folderId: plain!.id }).where(eq(schema.messages.id, templateId));
    await expect(useTemplate(ann, templateId)).rejects.toThrow(/not found/i); // not a template any more
    await getDb().update(schema.messages).set({ folderId: tpl!.id }).where(eq(schema.messages.id, templateId));
  });

  it("only works for templates in the person's own mailbox", async () => {
    await expect(useTemplate(zed, templateId)).rejects.toThrow(/not found/i);
    const draft = await saveDraft(ann, compose(ann, { subject: "Just a draft" }));
    await expect(useTemplate(ann, draft.id)).rejects.toThrow(/not found/i);
  });
});
