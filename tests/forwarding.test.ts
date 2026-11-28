import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { simpleParser } from "mailparser";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { listPolicies, updatePolicy } from "@/server/admin/policies";
import { addForwardingAddress, confirmForwarding, forwardingOverview, lookupConfirmation, removeForwardingAddress, updateForwarding } from "@/server/mail/forwarding";
import { ingestRaw } from "@/server/mail/ingest";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let admin: Awaited<ReturnType<typeof adminContext>>;
let ben: MailboxContext, cy: MailboxContext, benUser: string, cyUser: string;
let sent: { from: string; to: string[]; raw: Buffer; subject: string; text: string }[] = [];

const inbound = (to: string, subject: string, auth: Record<string, string> = { spf: "pass", dkim: "pass", dmarc: "pass" }) => ingestRaw(
  Buffer.from(`From: Client <client@far.example>\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@far>\r\nDKIM-Signature: v=1; d=far.example; s=x; b=abc\r\n\r\noriginal body\r\n`),
  { mailFrom: "client@far.example", rcptTo: [to] }, { authenticator: async () => auth });
const msgs = (mailboxId: string, subject: string) => getDb().select({ m: schema.messages, kind: schema.folders.kind }).from(schema.messages)
  .innerJoin(schema.folders, eq(schema.folders.id, schema.messages.folderId)).where(and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.subject, subject)));
const tokenFor = (to: string, path = "/confirm-forwarding") => new RegExp(`${path}/([A-Za-z0-9_-]+)`).exec([...sent].reverse().find((m) => m.to.includes(to))!.text)![1]!;
async function person(localPart: string, name: string) {
  const inv = await createInvitation(admin, { displayName: name, localPart, domainId: (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, admin.orgId) }))!.id, role: "user" });
  const id = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  return { id, ctx: await requireMailbox(id, (await listAccessibleMailboxes(id))[0]!.id, "send") };
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(raw, env) { const p = await simpleParser(raw); sent.push({ ...env, raw, subject: p.subject ?? "", text: p.text ?? "" }); return { accepted: env.to, rejected: [] }; } });
  const r = await register({ orgName: "Fw", domain: "fw.test", localPart: "ann", displayName: "Ann", password: PW }, client);
  admin = await adminContext(r.user.id);
  ({ id: benUser, ctx: ben } = await person("ben", "Ben Ito"));
  ({ id: cyUser, ctx: cy } = await person("cy", "Cy Park"));
});
beforeEach(() => { sent = []; });

describe("account forwarding", () => {
  it("needs the recipient to confirm before it can be turned on", async () => {
    await expect(addForwardingAddress(ben, benUser, "ben@fw.test")).rejects.toThrow(/itself/);
    await addForwardingAddress(ben, benUser, "Ben.Personal@Home.example");
    await expect(addForwardingAddress(ben, benUser, "ben.personal@home.example")).rejects.toThrow(/already/);
    await expect(updateForwarding(ben, benUser, { enabled: true })).rejects.toThrow(/confirm it/);
    await drainJobs();
    const token = tokenFor("ben.personal@home.example");
    expect(await lookupConfirmation(token)).toMatchObject({ state: "valid", to: "ben.personal@home.example", from: { address: "ben@fw.test" } });
    await confirmForwarding(token);
    await expect(confirmForwarding(token)).rejects.toThrow(/no longer valid/);
    await updateForwarding(ben, benUser, { enabled: true });
    expect(await forwardingOverview(ben)).toMatchObject({ enabled: true, mode: "keep", addresses: [{ address: "ben.personal@home.example", verified: true, blocked: null }] });
  });

  it("passes the original message on unchanged and keeps the copy", async () => {
    await inbound("ben@fw.test", "Quote request");
    await drainJobs();
    const out = sent.find((m) => m.subject === "Quote request")!;
    expect(out).toMatchObject({ from: "ben@fw.test", to: ["ben.personal@home.example"] });
    const raw = out.raw.toString("latin1");
    expect(raw).toMatch(/^X-Relaymail-Loop: ben@fw\.test\r\nResent-From: ben@fw\.test\r\n/);
    expect(raw).toContain("From: Client <client@far.example>");
    expect(raw).toContain("DKIM-Signature: v=1; d=far.example"); // original signature intact
    expect((await msgs(ben.mailboxId, "Quote request"))[0]).toMatchObject({ kind: "inbox", m: { isRead: false } });
  });

  it("can mark the copy read or move it to Trash (never deleting it)", async () => {
    await updateForwarding(ben, benUser, { mode: "read" });
    await inbound("ben@fw.test", "Read copy");
    await updateForwarding(ben, benUser, { mode: "trash" });
    await inbound("ben@fw.test", "Trash copy");
    await drainJobs();
    expect((await msgs(ben.mailboxId, "Read copy"))[0]).toMatchObject({ kind: "inbox", m: { isRead: true } });
    const trashed = (await msgs(ben.mailboxId, "Trash copy"))[0]!;
    expect(trashed.kind).toBe("trash");
    const inbox = await getDb().query.folders.findFirst({ where: and(eq(schema.folders.mailboxId, ben.mailboxId), eq(schema.folders.kind, "inbox")) });
    expect(trashed.m.trashedFromFolderId).toBe(inbox!.id); // "Restore" puts it back in the Inbox
    expect(sent.filter((m) => m.subject === "Read copy" || m.subject === "Trash copy")).toHaveLength(2);
    await updateForwarding(ben, benUser, { mode: "keep" });
  });

  it("never forwards spam", async () => {
    await inbound("ben@fw.test", "Cheap pills", { spf: "fail", dkim: "fail", dmarc: "fail" });
    await drainJobs();
    expect((await msgs(ben.mailboxId, "Cheap pills"))[0]?.kind).toBe("spam");
    expect(sent.some((m) => m.subject === "Cheap pills")).toBe(false);
  });

  it("stops loops between mailboxes that forward to each other", async () => {
    await addForwardingAddress(ben, benUser, "cy@fw.test");
    await addForwardingAddress(cy, cyUser, "ben@fw.test");
    await drainJobs();
    // Confirmations to people inside the organization land in their own inbox.
    const localToken = async (mailboxId: string, from: string) => /\/confirm-forwarding\/([A-Za-z0-9_-]+)/.exec((await msgs(mailboxId, `Confirm forwarding from ${from}`))[0]!.m.textBody!)![1]!;
    await confirmForwarding(await localToken(cy.mailboxId, "ben@fw.test"));
    await confirmForwarding(await localToken(ben.mailboxId, "cy@fw.test"));
    await updateForwarding(cy, cyUser, { enabled: true });
    await inbound("ben@fw.test", "Ping pong");
    await drainJobs();
    expect(await msgs(ben.mailboxId, "Ping pong")).toHaveLength(1);
    const cyCopy = await msgs(cy.mailboxId, "Ping pong");
    expect(cyCopy).toHaveLength(1);
    expect(cyCopy[0]!.kind).toBe("inbox"); // the original sender's passing checks carried over, so it isn't treated as spam
  });

  it("follows the mail policy when adding and when sending", async () => {
    const policyId = (await listPolicies(admin)).find((p) => p.isDefault)!.id;
    await updatePolicy(admin, policyId, { rules: { externalForwarding: false } });
    await expect(addForwardingAddress(ben, benUser, "other@far.example")).rejects.toThrow(/outside/);
    expect((await forwardingOverview(ben)).addresses.find((a) => a.address === "ben.personal@home.example")?.blocked).toMatch(/outside/);
    await inbound("ben@fw.test", "Policy blocked");
    await drainJobs();
    expect(sent.some((m) => m.subject === "Policy blocked" && m.to.includes("ben.personal@home.example"))).toBe(false);
    expect(await msgs(cy.mailboxId, "Policy blocked")).toHaveLength(1); // inside the organization is still fine
    await updatePolicy(admin, policyId, { rules: { externalForwarding: true } });
  });

  it("limits addresses, and removing the last confirmed one turns forwarding off", async () => {
    await addForwardingAddress(ben, benUser, "third@far.example");
    await expect(addForwardingAddress(ben, benUser, "fourth@far.example")).rejects.toThrow(/at most 3/);
    for (const a of (await forwardingOverview(cy)).addresses) await removeForwardingAddress(cy, cyUser, a.id);
    expect((await forwardingOverview(cy)).enabled).toBe(false);
    const actions = await getDb().select({ a: schema.auditLogs.action }).from(schema.auditLogs).where(eq(schema.auditLogs.targetId, ben.mailboxId));
    expect(actions.map((x) => x.a)).toEqual(expect.arrayContaining(["mail.forwarding_add", "mail.forwarding_confirm", "mail.forwarding_on", "mail.forwarding_update"]));
  });
});
