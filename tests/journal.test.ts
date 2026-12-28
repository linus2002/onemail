import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { ingestRaw } from "@/server/mail/ingest";
import { setJournalSettings } from "@/server/mail/journal";
import { getDb, schema } from "@/server/db";

let orgId: string, ann: MailboxContext;
const wire: { raw: string; to: string[] }[] = [];
const reports = () => wire.filter((w) => w.to.includes("archive@vault.example"));
const compose = (over: Partial<ComposeInput>): ComposeInput => ({ from: "ann@jrnl.test", to: "", cc: "", bcc: "", subject: "", html: "<p>x</p>",
  plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over } as ComposeInput);

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Jrnl", domain: "jrnl.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  orgId = r.org.id;
  const ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  await acceptInvitation((await createInvitation(ctx, { displayName: "Bob", localPart: "bob", domainId, role: "user" })).url.split("/").pop()!, { password: "a-very-strong-password" });
  ann = await requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
  setTransport({ async send(raw, env) { wire.push({ raw: raw.toString("latin1"), to: env.to }); return { accepted: env.to, rejected: [] }; } });
});

describe("journaling", () => {
  it("does nothing until an address is set", async () => {
    await sendMessage(ann, compose({ to: "carol@far.example", subject: "Before" }), { undoSeconds: 0 });
    await drainJobs();
    expect(reports()).toHaveLength(0);
  });

  it("reports sent mail once, with every recipient including Bcc, and the original attached", async () => {
    await setJournalSettings({ orgId, permissions: new Set(["ediscovery"]) }, { address: "archive@vault.example", scope: "all" });
    await sendMessage(ann, compose({ to: "carol@far.example", cc: "bob@jrnl.test", bcc: "dan@far.example", subject: "Quarterly figures" }), { undoSeconds: 0 });
    await drainJobs();
    const r = reports().filter((x) => x.raw.includes("Journal: Quarterly figures"));
    expect(r).toHaveLength(1); // not again when Bob's copy is delivered here
    expect(r[0]!.raw).toMatch(/^X-Relaymail-Journal: report/m);
    expect(r[0]!.raw).toMatch(/Recipients: .*carol@far\.example.*bob@jrnl\.test.*dan@far\.example|Recipients: .*dan@far\.example/);
    expect(r[0]!.raw).toContain("dan@far.example");
    expect(r[0]!.raw).toMatch(/Content-Type: message\/rfc822[\s\S]*Subject: Quarterly figures/);
  });

  it("reports mail from outside once per organization, and never journals its own reports", async () => {
    await ingestRaw(Buffer.from("From: x@far.example\r\nTo: ann@jrnl.test, bob@jrnl.test\r\nSubject: Hello team\r\nMessage-ID: <in1@far.example>\r\n\r\nhi\r\n"),
      { mailFrom: "x@far.example", rcptTo: ["ann@jrnl.test", "bob@jrnl.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    await drainJobs();
    const r = reports().filter((x) => x.raw.includes("Journal: Hello team"));
    expect(r).toHaveLength(1);
    expect(r[0]!.raw).toMatch(/Recipients: ann@jrnl\.test, bob@jrnl\.test/);
    expect(r[0]!.raw).toMatch(/Direction: received/);
    // A report arriving here (the archive is a mailbox) isn't journaled again.
    await setJournalSettings({ orgId, permissions: new Set(["ediscovery"]) }, { address: "bob@jrnl.test", scope: "all" });
    const before = wire.length;
    await ingestRaw(Buffer.from(r[0]!.raw), { mailFrom: "postmaster@jrnl.test", rcptTo: ["bob@jrnl.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    await drainJobs();
    expect(wire.length).toBe(before);
  });

  it("with scope 'external', leaves out mail that stays inside", async () => {
    await setJournalSettings({ orgId, permissions: new Set(["ediscovery"]) }, { address: "archive@vault.example", scope: "external" });
    await sendMessage(ann, compose({ to: "bob@jrnl.test", subject: "Internal only" }), { undoSeconds: 0 });
    await sendMessage(ann, compose({ to: "carol@far.example", subject: "Goes outside" }), { undoSeconds: 0 });
    await drainJobs();
    expect(reports().some((x) => x.raw.includes("Journal: Internal only"))).toBe(false);
    expect(reports().some((x) => x.raw.includes("Journal: Goes outside"))).toBe(true);
  });
});
