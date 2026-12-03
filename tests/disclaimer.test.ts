import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { setDisclaimer } from "@/server/admin/domain-routing";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

let ctx: MailboxContext, domainId: string, admin: Awaited<ReturnType<typeof adminContext>>;
const compose = (over: Partial<ComposeInput>): ComposeInput => ({
  from: ctx.address, to: "", cc: "", bcc: "", subject: "", html: "<p>Body</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
const sent = async (subject: string) => getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ctx.mailboxId), eq(schema.messages.subject, subject)) });

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env) { return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Disc", domain: "disc.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  admin = await adminContext(r.user.id);
  ctx = await requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  await setDisclaimer(admin, domainId, { text: "Confidential <b>notice</b>\nSecond line", externalOnly: true });
});

describe("domain disclaimer", () => {
  it("is added when someone outside the organization receives the mail, escaped, at the very end", async () => {
    await sendMessage(ctx, compose({ to: "client@far.example", subject: "External" }), { undoSeconds: 0 });
    await sendMessage(ctx, compose({ to: "ann@disc.test", subject: "Internal" }), { undoSeconds: 0 });
    await drainJobs();
    const ext = await sent("External");
    expect(ext?.htmlBody).toContain("Confidential &lt;b&gt;notice&lt;/b&gt;<br>Second line");
    expect(ext?.textBody).toContain("Second line");
    expect((await sent("Internal"))?.htmlBody).not.toContain("Confidential");
  });

  it("can apply to all mail, and be removed", async () => {
    await setDisclaimer(admin, domainId, { text: "Always", externalOnly: false });
    await sendMessage(ctx, compose({ to: "ann@disc.test", subject: "Internal 2" }), { undoSeconds: 0 });
    await setDisclaimer(admin, domainId, null);
    await sendMessage(ctx, compose({ to: "client@far.example", subject: "External 2" }), { undoSeconds: 0 });
    await drainJobs();
    expect((await sent("Internal 2"))?.htmlBody).toContain("Always");
    expect((await sent("External 2"))?.htmlBody).not.toContain("Always");
  });
});
