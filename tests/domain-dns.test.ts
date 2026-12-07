import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox, type MailboxContext } from "@/server/auth/authz";
import { adminContext } from "@/server/admin/admin";
import { cancelDkimRotation, checkDomainDns, dkimState, generateDkim, recheckDomains, recordsFor, verifyDomain, type Resolvers } from "@/server/admin/domain-dns";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };

/** A fake DNS zone: name → TXT strings / MX records. `broken` names fail with SERVFAIL. */
const txt = new Map<string, string[]>();
const mx = new Map<string, { exchange: string; priority: number }[]>();
const broken = new Set<string>();
const fail = (code: string) => Object.assign(new Error(code), { code });
const dns: Resolvers = {
  async txt(name) {
    if (broken.has(name)) throw fail("ESERVFAIL");
    const r = txt.get(name);
    if (!r) throw fail("ENOTFOUND");
    return r.map((s) => [s.slice(0, 200), s.slice(200)].filter(Boolean)); // long TXT values come back in chunks
  },
  async mx(name) {
    if (broken.has(name)) throw fail("ESERVFAIL");
    const r = mx.get(name);
    if (!r) throw fail("ENODATA");
    return r;
  },
};
const publish = (name: string, ...values: string[]) => txt.set(name, [...(txt.get(name) ?? []), ...values]);

let admin: { orgId: string; userId: string };
let alice: MailboxContext;
let domainId: string;
const signedWith: (string | undefined)[] = [];
const domain = async () => (await getDb().query.domains.findFirst({ where: eq(schema.domains.id, domainId) }))!;
const record = async (key: string) => recordsFor(await domain()).find((r) => r.key === key)!;
async function sendOut() {
  const input: ComposeInput = { from: alice.address, to: "someone@far.example", cc: "", bcc: "", subject: "hi", html: "<p>hi</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false };
  await sendMessage(alice, input, { undoSeconds: 0 });
  await drainJobs();
  return signedWith.at(-1);
}

beforeAll(async () => {
  await resetDb();
  setTransport({ async send(_raw, env, dkim) { signedWith.push(dkim?.keySelector); return { accepted: env.to, rejected: [] }; } });
  const a = await register({ orgName: "Acme", domain: "acme.test", localPart: "alice", displayName: "Alice", password: PW }, client);
  admin = await adminContext(a.user.id);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, a.org.id) }))!.id;
  alice = await requireMailbox(a.user.id, (await listAccessibleMailboxes(a.user.id))[0]!.id, "send");
});

describe("domain setup and DKIM keys", () => {
  it("reports missing records, then verifies and starts signing once the key is published", async () => {
    let c = await verifyDomain(admin, domainId, dns);
    expect(Object.values(c.details).map((d) => d.status)).toEqual(["missing", "missing", "missing", "missing", "missing"]);
    expect(await sendOut()).toBeUndefined();

    publish("acme.test", (await record("ownership")).value, (await record("spf")).value);
    mx.set("acme.test", [{ exchange: "MX.test.", priority: 10 }]);
    publish("_dmarc.acme.test", (await record("dmarc")).value);
    publish("_smtp._tls.acme.test", (await record("tlsrpt")).value);
    c = await verifyDomain(admin, domainId, dns);
    expect(c.details).toEqual({ ownership: { status: "ok" }, mx: { status: "ok" }, spf: { status: "ok" }, dmarc: { status: "ok" }, tlsrpt: { status: "ok" } });
    expect((await domain()).verifiedAt).toBeInstanceOf(Date);

    // A key that isn't in DNS yet doesn't sign.
    expect(await generateDkim(admin, domainId)).toMatchObject({ rotation: false, selector: "rm1" });
    expect(dkimState(await domain()).status).toBe("waiting");
    expect(await sendOut()).toBeUndefined();
    expect((await verifyDomain(admin, domainId, dns)).details.dkim).toEqual({ status: "missing" });

    publish("rm1._domainkey.acme.test", (await record("dkim")).value);
    expect((await verifyDomain(admin, domainId, dns)).details.dkim).toEqual({ status: "ok" });
    expect(dkimState(await domain()).status).toBe("signing");
    expect(await sendOut()).toBe("rm1");
  });

  it("rotates keys without breaking signing", async () => {
    const r = await generateDkim(admin, domainId);
    expect(r.rotation).toBe(true);
    const next = await record("dkimNext");
    expect(next.name).toBe(`${r.selector}._domainkey.acme.test`);
    // Until the new record is published the old key keeps signing.
    expect((await verifyDomain(admin, domainId, dns)).details.dkimNext).toEqual({ status: "missing" });
    expect(await sendOut()).toBe("rm1");

    publish(next.name, next.value);
    await verifyDomain(admin, domainId, dns);
    const state = dkimState(await domain());
    expect(state).toMatchObject({ status: "signing", selector: r.selector, nextSelector: null, retired: { selector: "rm1", name: "rm1._domainkey.acme.test" } });
    expect(state.retired!.removableAfter.getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600_000);
    expect(await sendOut()).toBe(r.selector);
    const log = await getDb().query.auditLogs.findFirst({ where: and(eq(schema.auditLogs.action, "admin.domain.dkim_active"), eq(schema.auditLogs.targetId, domainId)) });
    expect(log).toBeDefined();

    // A rotation can be called off.
    await generateDkim(admin, domainId);
    expect(dkimState(await domain()).nextSelector).toBeTruthy();
    await cancelDkimRotation(admin, domainId);
    expect(dkimState(await domain())).toMatchObject({ selector: r.selector, nextSelector: null });
    await expect(cancelDkimRotation(admin, domainId)).rejects.toThrow(/no key rotation/);
  });

  it("explains records that are present but wrong", async () => {
    const d = await domain();
    const check = async (zone: { root?: string[]; mx?: { exchange: string; priority: number }[]; dmarc?: string[]; dkim?: string[] }) => {
      const r: Resolvers = {
        async txt(name) {
          const v = name === d.name ? zone.root : name === "_dmarc.acme.test" ? zone.dmarc : name.endsWith("._domainkey.acme.test") ? zone.dkim : undefined;
          if (!v) throw fail("ENODATA");
          return v.map((s) => [s]);
        },
        async mx() { if (!zone.mx) throw fail("ENODATA"); return zone.mx; },
      };
      return (await checkDomainDns(d, r)).details;
    };
    expect((await check({ root: ["v=spf1 mx -all", "v=spf1 include:_spf.google.com ~all"] })).spf).toMatchObject({ status: "wrong", note: expect.stringMatching(/2 SPF records/) });
    expect((await check({ root: ["v=spf1 a:mx.test +all"] })).spf).toMatchObject({ status: "wrong", note: expect.stringMatching(/\+all/) });
    expect((await check({ root: ["v=spf1 -all"] })).spf).toMatchObject({ status: "wrong", note: expect.stringMatching(/a:mx\.test/) });
    expect((await check({ root: ["v=spf1 ip4:192.0.2.1 -all"] })).spf).toMatchObject({ status: "warning" });
    // "mx" only covers us when the MX record points here.
    expect((await check({ root: ["v=spf1 mx -all"], mx: [{ exchange: "mx.other.example", priority: 10 }] })).spf).toMatchObject({ status: "warning" });

    expect((await check({ mx: [{ exchange: "aspmx.l.google.com", priority: 1 }] })).mx).toMatchObject({ status: "wrong", note: expect.stringMatching(/aspmx\.l\.google\.com/) });
    expect((await check({ mx: [{ exchange: "aspmx.l.google.com", priority: 1 }, { exchange: "mx.test", priority: 20 }] })).mx).toMatchObject({ status: "warning", note: expect.stringMatching(/fallback/) });

    expect((await check({ dmarc: ["v=DMARC1; p=none; rua=mailto:x@acme.test"] })).dmarc).toMatchObject({ status: "warning" });
    expect((await check({ dmarc: ["v=DMARC1; p=reject", "v=DMARC1; p=none"] })).dmarc).toMatchObject({ status: "wrong" });
    expect((await check({ dmarc: ["v=DMARC1; rua=mailto:x@acme.test"] })).dmarc).toMatchObject({ status: "wrong" });

    expect((await check({ dkim: ["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAother"] })).dkim).toMatchObject({ status: "wrong", note: expect.stringMatching(/different key/) });
    expect((await check({ dkim: ["v=DKIM1; p="] })).dkim).toMatchObject({ status: "wrong", note: expect.stringMatching(/revoked/) });
    // Whitespace inside the key (as some DNS hosts add) still matches.
    const key = d.dkimPublicKey!;
    expect((await check({ dkim: [`v=DKIM1; k=rsa; p=${key.slice(0, 100)} ${key.slice(100)}`] })).dkim).toEqual({ status: "ok" });
  });

  it("treats a failed lookup as unknown, not missing, and keeps signing", async () => {
    broken.add("acme.test");
    const c = await verifyDomain(admin, domainId, dns);
    broken.clear();
    expect(c.details.spf).toMatchObject({ status: "error", note: expect.stringMatching(/ESERVFAIL/) });
    expect(c.details.mx).toMatchObject({ status: "error" });
    expect(c.details.ownership).toMatchObject({ status: "ok" }); // already verified
    expect(c.details.dkim).toEqual({ status: "ok" });
    expect((await domain()).verifiedAt).toBeInstanceOf(Date);
  });

  it("re-checks in the background and finishes a rotation on its own", async () => {
    const r = await generateDkim(admin, domainId);
    const next = await record("dkimNext");
    // Checked just now and waiting on DNS: not due for another hour.
    expect((await verifyDomain(admin, domainId, dns)).details.dkimNext).toEqual({ status: "missing" });
    expect(await recheckDomains({ resolvers: dns })).toBe(0);

    publish(next.name, next.value);
    expect(await recheckDomains({ resolvers: dns, now: new Date(Date.now() + 3600_000) })).toBe(1);
    expect(dkimState(await domain())).toMatchObject({ selector: r.selector, nextSelector: null, status: "signing" });
    const log = await getDb().query.auditLogs.findFirst({ where: and(eq(schema.auditLogs.action, "admin.domain.dkim_active"), eq(schema.auditLogs.targetId, domainId)), orderBy: (l, { desc }) => desc(l.createdAt) });
    expect(log?.actorUserId).toBeNull();

    // Fully set up: checked once a day.
    expect(await recheckDomains({ resolvers: dns, now: new Date(Date.now() + 3 * 3600_000) })).toBe(0);
    expect(await recheckDomains({ resolvers: dns, now: new Date(Date.now() + 25 * 3600_000) })).toBe(1);
  });
});
