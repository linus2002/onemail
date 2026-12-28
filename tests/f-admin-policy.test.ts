import "./helpers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createPolicy, listPolicies, updatePolicy } from "@/server/admin/policies";
import { createGroup, updateGroupPolicies } from "@/server/admin/groups";
import { getStrictTls, saveMailRules, saveStrictTls, testMailRules } from "@/server/admin/policy-controls";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { ingestRaw } from "@/server/mail/ingest";
import { deliverRemote, setTransport, type SendOptions } from "@/server/mail/delivery";
import { clearManagedCache, managedRouteArea } from "@/server/mail/managed-settings";
import { evaluateMailRules, wildcard, type MailRule } from "@/server/mail/org-mail-rules";
import { inboundTlsRefusal, requirementFor, strictTlsDeferral, strictTlsOptions } from "@/server/mail/strict-tls";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";
import { domainOf } from "@/server/mail/address";

const PW = "a-very-strong-password";
type Person = { userId: string; mailboxId: string; ctx: MailboxContext; token: string };
let admin: Awaited<ReturnType<typeof adminContext>>;
let ann: Person, ben: Person;
let defaultPolicyId: string;

/** What the fake transport saw, and how it answers: recipients on domains in `refuseTls` get the strict-TLS deferral. */
const sent: { raw: string; to: string[]; opts?: SendOptions }[] = [];
const refuseTls = new Set<string>();

async function call(who: Person, method: string, url: string, body?: unknown) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, {
    method, headers: { cookie: `rm_session=${who.token}`, origin: "http://localhost:3000", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(req, url.split("?")[0]!.split("/"));
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function person(userId: string): Promise<Person> {
  const mb = (await listAccessibleMailboxes(userId))[0]!;
  return { userId, mailboxId: mb.id, ctx: await requireMailbox(userId, mb.id, "send"), token: (await createSession(userId, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token };
}

const compose = (c: MailboxContext, over: Partial<ComposeInput>): ComposeInput => ({
  from: c.address, to: "", cc: "", bcc: "", subject: "", html: "<p>hello</p>", plainText: false, priority: "normal",
  requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false, ...over,
});
const raw = (from: string, to: string, subject: string) =>
  Buffer.from(`From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\nDate: ${new Date().toUTCString()}\r\n\r\nbody\r\n`);
const inbound = (from: string, to: string, subject: string) =>
  ingestRaw(raw(from, to, subject), { mailFrom: from, rcptTo: [to], remoteIp: "203.0.113.9" }, { authenticator: async () => ({}) });
const subjectsIn = async (mailboxId: string) =>
  (await getDb().select({ s: schema.messages.subject }).from(schema.messages).where(and(eq(schema.messages.mailboxId, mailboxId), eq(schema.messages.direction, "inbound")))).map((r) => r.s);

beforeAll(async () => {
  await resetDb();
  setTransport({
    async send(r, env, _dkim, opts) {
      sent.push({ raw: r.toString("utf8"), to: env.to, opts });
      const held = env.to.filter((a) => refuseTls.has(domainOf(a)) && opts?.requireTls?.(domainOf(a)));
      return { accepted: env.to.filter((a) => !held.includes(a)), rejected: held.map((address) => ({ address, response: strictTlsDeferral(domainOf(address), "STARTTLS not offered"), permanent: false })) };
    },
  });
  const r = await register({ orgName: "Polco", domain: "polco.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: null, userAgent: null });
  admin = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  await getDb().update(schema.domains).set({ verifiedAt: new Date() }).where(eq(schema.domains.id, domainId));
  ann = await person(r.user.id);
  const inv = await createInvitation(admin, { displayName: "Ben", localPart: "ben", domainId, role: "user" });
  ben = await person((await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id);
  defaultPolicyId = (await listPolicies(admin)).find((p) => p.isDefault)!.id;
});

// ================================================================ lock / hide settings, hide apps
describe("managed settings and apps", () => {
  beforeEach(async () => {
    await updatePolicy(admin, defaultPolicyId, { rules: {} });
    clearManagedCache();
  });

  it("maps API routes to the areas they belong to", () => {
    expect(managedRouteArea("GET", "streams/feed")).toEqual({ app: "streams" });
    expect(managedRouteArea("GET", "contacts/suggest")).toBeNull(); // the composer's address suggestions stay
    expect(managedRouteArea("POST", "mailboxes/:mb/messages/:id/to-task")).toEqual({ app: "tasks" });
    expect(managedRouteArea("GET", "mailboxes/:mb/vacation")).toBeNull(); // reading is fine
    expect(managedRouteArea("PUT", "mailboxes/:mb/vacation")).toEqual({ setting: "autoReply" });
    expect(managedRouteArea("POST", "mailboxes/:mb/filters/:id/run")).toBeNull();
    expect(managedRouteArea("DELETE", "mailboxes/:mb/filters/:id")).toEqual({ setting: "filters" });
    expect(managedRouteArea("DELETE", "me/app-passwords/:id")).toBeNull(); // revoking stays possible
    expect(managedRouteArea("POST", "me/app-passwords")).toEqual({ setting: "appPasswords" });
    expect(managedRouteArea("POST", "mailboxes/:mb/delegates")).toEqual({ setting: "delegation" });
    expect(managedRouteArea("PATCH", "mailboxes/:mb/delegates/:uid")).toEqual({ setting: "delegation" });
    expect(managedRouteArea("DELETE", "mailboxes/:mb/delegates/:uid")).toBeNull();
  });

  it("refuses changes to locked and hidden settings on the server, and tells the interface", async () => {
    await updatePolicy(admin, defaultPolicyId, { rules: { settingsAccess: { autoReply: "locked", forwarding: "hidden", signatures: "locked", mailApps: "locked", appPasswords: "hidden", filters: "locked", delegation: "locked" } } });
    const me = await call(ben, "GET", "me");
    expect(me.json.managed.settings).toMatchObject({ autoReply: "locked", forwarding: "hidden", filters: "locked", delegation: "locked" });
    expect((await call(ben, "POST", `mailboxes/${ben.mailboxId}/delegates`, { address: "ann@polco.test" })).status).toBe(403);

    const vac = { enabled: true, startsAt: null, endsAt: null, subject: "Away", body: "Back soon", externalBody: null, replyToOrg: true, replyToExternal: true, externalScope: "all", intervalDays: 1, directOnly: false };
    const put = await call(ben, "PUT", `mailboxes/${ben.mailboxId}/vacation`, vac);
    expect(put.status).toBe(403);
    expect(put.json.error.message).toBe("This setting is managed by your administrator");
    expect((await call(ben, "GET", `mailboxes/${ben.mailboxId}/vacation`)).status).toBe(200);
    expect((await call(ben, "PUT", `mailboxes/${ben.mailboxId}/forwarding`, { enabled: true })).status).toBe(403);
    expect((await call(ben, "POST", "signatures", { name: "S", html: "<p>x</p>", defaultForNew: [], defaultForReply: [] })).status).toBe(403);
    expect((await call(ben, "PATCH", "me/mail-apps", { imapEnabled: false })).status).toBe(403);
    expect((await call(ben, "POST", "me/app-passwords", { name: "Phone" })).status).toBe(403);
    expect((await call(ben, "POST", `mailboxes/${ben.mailboxId}/filters`, {})).status).toBe(403);

    // Open again: the same requests reach their handlers.
    await updatePolicy(admin, defaultPolicyId, { rules: {} });
    expect((await call(ben, "PUT", `mailboxes/${ben.mailboxId}/vacation`, vac)).status).toBe(200);
    // The change is in the audit log with what was managed.
    const logs = await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "admin.policy.update"));
    expect(logs.some((l) => (l.meta as { settingsAccess?: { autoReply?: string } }).settingsAccess?.autoReply === "locked")).toBe(true);
  });

  it("turns apps off for everyone (default policy) or for a team (a group's policy)", async () => {
    await updatePolicy(admin, defaultPolicyId, { rules: { hiddenApps: ["streams"] } });
    expect((await call(ann, "GET", "streams/feed")).status).toBe(403);
    expect((await call(ben, "GET", "streams/feed")).json.error.message).toBe("This app is turned off for your account by your administrator");
    expect((await call(ben, "GET", "notes")).status).toBe(200);
    expect((await call(ben, "GET", "contacts/suggest?q=an")).status).toBe(200);

    // A team policy for Ben's group turns Notes off for Ben only.
    const team = await createPolicy(admin, { name: "Contractors", rules: { hiddenApps: ["notes", "chat"] } });
    const group = await createGroup(admin, { name: "Contractors", localPart: "contractors", domainId: (await getDb().query.domains.findFirst())!.id }, [ben.mailboxId]);
    await updateGroupPolicies(admin, group.id, { policyId: team.id });
    expect((await call(ben, "GET", "notes")).status).toBe(403);
    expect((await call(ben, "GET", "streams/feed")).status).toBe(200); // the team policy replaces the default for Ben
    expect((await call(ann, "GET", "notes")).status).toBe(200);
    expect((await call(ben, "GET", "me")).json.managed.hiddenApps.sort()).toEqual(["chat", "notes"]);
    await updateGroupPolicies(admin, group.id, { policyId: null });
  });
});

// ================================================================ organization mail rules
describe("organization mail rules", () => {
  const rule = (over: Partial<MailRule> & Pick<MailRule, "action" | "conditions">): MailRule => ({ id: crypto.randomUUID(), name: "r", enabled: true, direction: "inbound", match: "all", ...over });

  it("matches in order, with wildcards that can't be slow, and stops at a refusal", () => {
    expect(wildcard("*invoice*").test("your invoice #12")).toBe(true);
    expect(wildcard("a?c").test("abc")).toBe(true);
    expect(wildcard("(a+)+$").test("(a+)+$")).toBe(true); // taken literally
    const start = Date.now();
    wildcard("*a*a*a*a*a*a*a*b").test("a".repeat(5000));
    expect(Date.now() - start).toBeLessThan(2000);

    const rules = [
      rule({ name: "tag", conditions: [{ field: "sender", op: "domain", value: "vendor.example" }], action: { type: "tag", tag: "Vendor" } }),
      rule({ name: "stop", conditions: [{ field: "subject", op: "contains", value: "lottery" }], action: { type: "reject", message: "" } }),
      rule({ name: "never", conditions: [{ field: "subject", op: "contains", value: "lottery" }], action: { type: "tag", tag: "Late" } }),
      rule({ name: "off", enabled: false, conditions: [{ field: "subject", op: "contains", value: "lottery" }], action: { type: "tag", tag: "Off" } }),
    ];
    const o = evaluateMailRules(rules, "inbound", { senders: ["a@mail.vendor.example"], recipients: ["x@polco.test"], subject: "You won the LOTTERY" });
    expect(o.matched.map((r) => r.name)).toEqual(["tag", "stop"]);
    expect(o.reject?.message).toBe("Message refused by the organization's mail policy");
    expect(o.tags).toEqual(["Vendor"]);
    expect(evaluateMailRules(rules, "outbound", { senders: ["a@vendor.example"], recipients: [], subject: "lottery" }).matched).toEqual([]);
  });

  it("validates rules: quarantine only for incoming mail, redirects only to the organization's own domains", async () => {
    await expect(saveMailRules(admin, { rules: [{ name: "q", direction: "outbound", conditions: [{ field: "subject", op: "contains", value: "x" }], action: { type: "quarantine" } }] })).rejects.toThrow(/Only incoming mail/);
    await expect(saveMailRules(admin, { rules: [{ name: "r", conditions: [{ field: "subject", op: "contains", value: "x" }], action: { type: "redirect", address: "a@other.example" } }] })).rejects.toThrow(/organization's domains/);
    await expect(saveMailRules(admin, { rules: [{ name: "h", conditions: [{ field: "subject", op: "contains", value: "x" }], action: { type: "header", name: "Bad Header", value: "x" } }] })).rejects.toThrow();
  });

  it("only administrators with the Mail policies permission can change them", async () => {
    expect((await call(ben, "GET", "admin/mail-rules")).status).toBe(403);
    expect((await call(ben, "PUT", "admin/strict-tls", { outbound: [], inbound: [] })).status).toBe(403);
    expect((await call(ann, "GET", "admin/mail-rules")).status).toBe(200);
  });

  it("applies incoming rules: refuse at SMTP, quarantine, tag + header, redirect, compliance copy; each match audited", async () => {
    await saveMailRules(admin, { rules: [
      { name: "No lottery", conditions: [{ field: "subject", op: "contains", value: "lottery" }], action: { type: "reject", message: "We don't take lottery mail" } },
      { name: "Hold scams", conditions: [{ field: "sender", op: "domain", value: "scam.example" }], action: { type: "quarantine" } },
      { name: "Tag vendors", conditions: [{ field: "sender", op: "domain", value: "vendor.example" }], action: { type: "tag", tag: "Vendor" } },
      { name: "Mark vendors", conditions: [{ field: "sender", op: "domain", value: "vendor.example" }], action: { type: "header", name: "X-Vendor", value: "yes" } },
      { name: "Archive", conditions: [{ field: "recipient", op: "is", value: "ann@polco.test" }, { field: "subject", op: "matches", value: "invoice*" }], action: { type: "bcc", address: "archive@vault.example" } },
      { name: "Route support", conditions: [{ field: "subject", op: "contains", value: "support request" }], action: { type: "redirect", address: "ben@polco.test" } },
    ] });

    const [rej] = await inbound("x@spam.example", "ann@polco.test", "Lottery winner");
    expect(rej).toMatchObject({ status: "rejected", reason: "550 5.7.1 We don't take lottery mail" });

    const [q] = await inbound("x@scam.example", "ann@polco.test", "Hello");
    expect(q!.status).toBe("quarantined");
    const held = await getDb().query.quarantinedMessages.findFirst({ where: eq(schema.quarantinedMessages.mailboxId, ann.mailboxId) });
    expect(held?.reason).toBe("Mail rule: Hold scams");

    const [v] = await inbound("sales@vendor.example", "ann@polco.test", "New catalog");
    expect(v!.status).toBe("delivered");
    const msg = await getDb().query.messages.findFirst({ where: eq(schema.messages.id, v!.messageId!) });
    expect(msg!.headers).toContainEqual(["X-Vendor", "yes"]);
    const tags = await getDb().select({ name: schema.tags.name }).from(schema.messageTags).innerJoin(schema.tags, eq(schema.tags.id, schema.messageTags.tagId)).where(eq(schema.messageTags.messageId, v!.messageId!));
    expect(tags.map((t) => t.name)).toEqual(["Vendor"]);

    await inbound("billing@shop.example", "ann@polco.test", "Invoice 42");
    const copies = await getDb().select().from(schema.jobs).where(eq(schema.jobs.queue, "mail.rule_copy"));
    expect(copies.map((j) => (j.payload as { to: string }).to)).toEqual(["archive@vault.example"]);

    await inbound("customer@far.example", "ann@polco.test", "Support request: printer");
    expect(await subjectsIn(ben.mailboxId)).toContain("Support request: printer");
    expect(await subjectsIn(ann.mailboxId)).not.toContain("Support request: printer");

    const audits = await getDb().select().from(schema.auditLogs).where(eq(schema.auditLogs.action, "mail.rule.match"));
    expect(new Set(audits.map((a) => (a.meta as { rule: string }).rule))).toEqual(new Set(["No lottery", "Hold scams", "Tag vendors", "Mark vendors", "Archive", "Route support"]));

    // The test tool, with rules being edited (not saved).
    const t = await testMailRules(admin, { direction: "inbound", sender: "a@b.example", recipient: "ann@polco.test", subject: "lottery!" });
    expect(t).toMatchObject({ result: "reject", rejectMessage: "We don't take lottery mail" });
    const t2 = await testMailRules(admin, { direction: "inbound", sender: "a@b.example", recipient: "ann@polco.test", subject: "lottery!", rules: [] });
    expect(t2).toMatchObject({ result: "deliver", matched: [] });
    await saveMailRules(admin, { rules: [] });
    await drainJobs();
  });

  it("applies outgoing rules: refused when sending; headers and compliance copies when it leaves", async () => {
    await saveMailRules(admin, { rules: [
      { name: "No secrets", direction: "outbound", conditions: [{ field: "subject", op: "contains", value: "secret" }], action: { type: "reject", message: "Don't mail secrets out" } },
      { name: "Stamp", direction: "both", conditions: [{ field: "recipient", op: "domain", value: "client.example" }], action: { type: "header", name: "X-Reviewed", value: "policy" } },
      { name: "Copy", direction: "outbound", match: "any", conditions: [{ field: "recipient", op: "domain", value: "client.example" }], action: { type: "bcc", address: "journal@vault.example" } },
    ] });
    await expect(sendMessage(ann.ctx, compose(ann.ctx, { to: "x@client.example", subject: "Top secret" }), { undoSeconds: 0 })).rejects.toThrow("Don't mail secrets out");

    sent.length = 0;
    await sendMessage(ann.ctx, compose(ann.ctx, { to: "x@client.example", subject: "Proposal" }), { undoSeconds: 0 });
    await drainJobs();
    const out = sent.find((s) => s.to.includes("x@client.example"));
    expect(out?.raw).toMatch(/^X-Reviewed: policy\r\n/);
    expect(sent.some((s) => s.to.includes("journal@vault.example"))).toBe(true);
    await saveMailRules(admin, { rules: [] });
  });
});

// ================================================================ strict TLS
describe("encrypted delivery", () => {
  it("knows which domains need TLS, and how strictly", async () => {
    const s = await saveStrictTls(admin, { outbound: [{ domain: "Partner.example", verifyCertificate: false }, { domain: "partner.example", verifyCertificate: true }, { domain: "bank.example" }], inbound: [{ domain: "@bank.example" }] });
    expect(s.outbound).toEqual([{ domain: "partner.example", verifyCertificate: true }, { domain: "bank.example", verifyCertificate: false }]);
    expect(await getStrictTls(admin)).toEqual(s);
    expect(requirementFor(s, "mx.partner.example")).toEqual({ verifyCertificate: true });
    expect(requirementFor(s, "other.example")).toBeNull();
    expect(strictTlsOptions({ verifyCertificate: false }, "mx.bank.example")).toMatchObject({ requireTLS: true, opportunisticTLS: false, tls: { rejectUnauthorized: false } });
    await expect(saveStrictTls(admin, { outbound: [{ domain: "not a domain" }], inbound: [] })).rejects.toThrow();
  });

  it("refuses plaintext mail from domains that must use TLS (530 at RCPT TO)", async () => {
    expect(await inboundTlsRefusal("alerts@mail.bank.example", "ann@polco.test", false)).toMatch(/^5\.7\.0 Must issue a STARTTLS command first/);
    expect(await inboundTlsRefusal("alerts@mail.bank.example", "ann@polco.test", true)).toBeNull();
    expect(await inboundTlsRefusal("someone@else.example", "ann@polco.test", false)).toBeNull();
    expect(await inboundTlsRefusal("alerts@bank.example", "someone@other-org.example", false)).toBeNull();
  });

  it("never sends to those domains without TLS: put off, then bounced with the reason", async () => {
    refuseTls.add("bank.example");
    sent.length = 0;
    const { messageId } = await sendMessage(ann.ctx, compose(ann.ctx, { to: "teller@bank.example, x@open.example", subject: "Statement" }), { undoSeconds: 0 });
    // The delivery job is put off (retried later), not failed and never sent in the clear.
    await expect(drainJobs(3)).rejects.toThrow(/requires an encrypted \(TLS\) connection/);
    const call = sent.find((s) => s.to.includes("teller@bank.example"));
    expect(call?.opts?.requireTls?.("bank.example")).toEqual({ verifyCertificate: false });
    expect(call?.opts?.requireTls?.("open.example")).toBeNull();
    const rows = await getDb().select().from(schema.deliveries).where(eq(schema.deliveries.messageId, messageId));
    const bank = rows.find((r) => r.recipient === "teller@bank.example")!;
    expect(bank.state).toBe("deferred");
    expect(rows.find((r) => r.recipient === "x@open.example")!.state).toBe("sent");
    // The last attempt gives up: failed, and the sender gets a bounce saying why.
    await deliverRemote({ messageId, deliveryIds: [bank.id] }, { attempt: 12, final: true });
    const after = await getDb().query.deliveries.findFirst({ where: eq(schema.deliveries.id, bank.id) });
    expect(after!.state).toBe("failed");
    expect(after!.lastError).toMatch(/requires an encrypted \(TLS\) connection/);
    const bounces = await getDb().select().from(schema.jobs).where(inArray(schema.jobs.queue, ["mail.bounce"]));
    const failures = bounces.flatMap((b) => (b.payload as { failures: { address: string; response: string }[] }).failures);
    expect(failures).toContainEqual({ address: "teller@bank.example", response: expect.stringMatching(/requires an encrypted \(TLS\) connection to this domain/) });
    await getDb().delete(schema.jobs).where(eq(schema.jobs.queue, "mail.deliver"));
    refuseTls.clear();
    await saveStrictTls(admin, { outbound: [], inbound: [] });
  });
});
