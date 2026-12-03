import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { createShared, updateShared } from "@/server/admin/shared";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const out: { from: string; raw: string }[] = [];
let ctx: MailboxContext, ann: string, sharedId: string, admin: Awaited<ReturnType<typeof adminContext>>;
const compose = (subject: string): ComposeInput => ({
  from: "support@obo.test", to: "client@far.example", cc: "", bcc: "", subject, html: "<p>hi</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false,
});

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(raw, env) { out.push({ from: env.from, raw: raw.toString() }); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Obo", domain: "obo.test", localPart: "ann", displayName: "Ann Lee", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  admin = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  sharedId = (await createShared(admin, { displayName: "Support", localPart: "support", domainId, members: [{ userId: ann, access: "delegate" }] })).id;
  ctx = await requireMailbox(ann, sharedId, "send");
});

describe("shared mailbox: send as / on behalf of", () => {
  it("sends as the mailbox by default (no Sender header)", async () => {
    await sendMessage(ctx, compose("As"), { undoSeconds: 0, actorUserId: ann });
    await drainJobs();
    const m = out.find((o) => o.raw.includes("Subject: As"))!;
    expect(m.raw).toMatch(/^From: .*support@obo\.test/m);
    expect(m.raw).not.toMatch(/^Sender:/m);
  });

  it("names the person in Sender when set to on behalf of, keeping the envelope on the shared address", async () => {
    await updateShared(admin, sharedId, { sendMode: "on_behalf" });
    await sendMessage(ctx, compose("Behalf"), { undoSeconds: 0, actorUserId: ann });
    await drainJobs();
    const m = out.find((o) => o.raw.includes("Subject: Behalf"))!;
    expect(m.raw).toMatch(/^From: .*support@obo\.test/m);
    expect(m.raw).toMatch(/^Sender: .*Ann Lee.*ann@obo\.test/m);
    expect(m.from).toBe("support@obo.test");
  });
});
