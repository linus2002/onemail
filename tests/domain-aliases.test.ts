import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox } from "@/server/auth/authz";
import { allowedFromAddresses, sendMessage } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { addAlias, createGroup } from "@/server/admin/groups";
import { setCatchAll, setDomainAlias } from "@/server/admin/domain-routing";
import { mailboxAddressSet } from "@/server/mail/domain-alias";
import { ingestRaw, resolveRecipient } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ctx: Awaited<ReturnType<typeof adminContext>>;
let orgId: string;
let main: string, alias: string, spare: string;
let ann: string, ben: string, benUser: string;

async function addDomain(name: string, verified = true) {
  const [d] = await getDb().insert(schema.domains).values({ orgId, name, verificationToken: "t", verifiedAt: verified ? new Date() : null }).returning();
  return d!.id;
}
const mailboxOf = async (userId: string) => (await listAccessibleMailboxes(userId))[0]!.id;
const ids = async (address: string) => (await resolveRecipient(address))?.mailboxIds ?? null;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Team", domain: "main.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ctx = await adminContext(r.user.id);
  orgId = r.org.id;
  main = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  await getDb().update(schema.domains).set({ verifiedAt: new Date() }).where(eq(schema.domains.id, main));
  ann = await mailboxOf(r.user.id);
  const inv = await createInvitation(ctx, { displayName: "Ben Ito", localPart: "ben", domainId: main, role: "user" });
  benUser = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  ben = await mailboxOf(benUser);
  alias = await addDomain("alias.test", false);
  spare = await addDomain("spare.test");
});

describe("domain aliases", () => {
  it("delivers name@alias as name@target, including aliases and groups, once the alias domain is verified", async () => {
    await setDomainAlias(ctx, alias, main);
    expect(await ids("ann@alias.test")).toBeNull(); // not verified yet
    await getDb().update(schema.domains).set({ verifiedAt: new Date() }).where(eq(schema.domains.id, alias));
    expect(await ids("ANN@alias.test")).toEqual([ann]);
    await addAlias(ctx, benUser, { localPart: "sales", domainId: main });
    expect(await ids("sales@alias.test")).toEqual([ben]);
    await createGroup(ctx, { name: "Team", localPart: "team", domainId: main, access: "public" }, [ann, ben]);
    expect((await ids("team@alias.test"))?.sort()).toEqual([ann, ben].sort());
    expect(await ids("nobody@alias.test")).toBeNull();
  });

  it("delivers real mail and counts alias spellings as the person's own addresses", async () => {
    const raw = Buffer.from(`From: x@far.example\r\nTo: ben@alias.test\r\nSubject: Via alias\r\nMessage-ID: <${crypto.randomUUID()}@x>\r\n\r\nhi\r\n`);
    await ingestRaw(raw, { mailFrom: "x@far.example", rcptTo: ["ben@alias.test"] }, { authenticator: async () => ({}) });
    const got = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ben), eq(schema.messages.subject, "Via alias")) });
    expect(got).toBeTruthy();
    const mb = (await getDb().query.mailboxes.findFirst({ where: eq(schema.mailboxes.id, ben) }))!;
    expect(await mailboxAddressSet(mb)).toEqual(expect.arrayContaining(["ben@main.test", "ben@alias.test", "sales@main.test", "sales@alias.test"]));
  });

  it("keeps addresses off alias domains and refuses unsafe alias changes", async () => {
    await expect(createInvitation(ctx, { displayName: "Cy", localPart: "cy", domainId: alias, role: "user" })).rejects.toThrow(/alias of main\.test/);
    await expect(setDomainAlias(ctx, main, spare)).rejects.toThrow(/primary/);
    await expect(setDomainAlias(ctx, spare, alias)).rejects.toThrow(/itself a domain alias/);
    await expect(setDomainAlias(ctx, spare, spare)).rejects.toThrow(/itself/);
    const third = await addDomain("third.test");
    await setDomainAlias(ctx, third, spare);
    await expect(setDomainAlias(ctx, spare, main)).rejects.toThrow(/aliases of spare\.test/);
    await setDomainAlias(ctx, third, null);
    await createGroup(ctx, { name: "Ops", localPart: "ops", domainId: spare });
    await expect(setDomainAlias(ctx, spare, main)).rejects.toThrow(/has groups/);
  });
});

describe("catch-all", () => {
  it("routes unknown addresses to the chosen mailbox, also through an alias domain", async () => {
    await setCatchAll(ctx, main, ann);
    expect(await ids("whoever@main.test")).toEqual([ann]);
    expect(await ids("whoever@alias.test")).toEqual([ann]);
    expect(await ids("ben@main.test")).toEqual([ben]); // real addresses win
    await expect(setCatchAll(ctx, alias, ann)).rejects.toThrow(/target domain's catch-all/);
    await expect(setDomainAlias(ctx, main, spare)).rejects.toThrow(); // primary, and has a catch-all
  });

  it("never sends a turned-off address or mailbox to the catch-all", async () => {
    await getDb().update(schema.mailboxes).set({ disabledAt: new Date() }).where(eq(schema.mailboxes.id, ben));
    expect(await ids("ben@main.test")).toBeNull();
    expect(await ids("sales@main.test")).toBeNull();
    await expect(setCatchAll(ctx, spare, ben)).rejects.toThrow(/turned off/);
    await getDb().update(schema.mailboxes).set({ disabledAt: null }).where(eq(schema.mailboxes.id, ben));
    await setCatchAll(ctx, spare, ben);
    await getDb().update(schema.mailboxes).set({ disabledAt: new Date() }).where(eq(schema.mailboxes.id, ben));
    expect(await ids("x@spare.test")).toBeNull();
    await getDb().update(schema.mailboxes).set({ disabledAt: null }).where(eq(schema.mailboxes.id, ben));
  });

  it("ignores the catch-all of an unverified domain and can be turned off", async () => {
    await getDb().update(schema.domains).set({ verifiedAt: null }).where(eq(schema.domains.id, spare));
    expect(await ids("x@spare.test")).toBeNull();
    await setCatchAll(ctx, main, null);
    expect(await ids("whoever@main.test")).toBeNull();
  });

  it("refuses another organization's mailbox", async () => {
    const other = await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: PW }, client);
    await expect(setCatchAll(ctx, main, await mailboxOf(other.user.id))).rejects.toThrow(/not found/i);
  });
});

describe("unverified domains of other organizations", () => {
  it("send mail out instead of catching it locally, until the domain is verified", async () => {
    const sentOut: string[] = [];
    setTransport({ async send(_raw, env) { sentOut.push(...env.to); return { accepted: env.to, rejected: [] }; } });
    // Another tenant adds a domain it hasn't proven it owns.
    const squat = await register({ orgName: "Squatter", domain: "bigmail.test", localPart: "boss", displayName: "Squatter", password: PW }, client);
    const squatBox = await mailboxOf(squat.user.id);
    expect(await ids("boss@bigmail.test")).toEqual([squatBox]); // inbound SMTP is still accepted
    expect(await resolveRecipient("boss@bigmail.test", { senderOrgId: orgId })).toBeNull();
    expect(await resolveRecipient("boss@bigmail.test", { senderOrgId: squat.org.id })).not.toBeNull(); // its own people still reach it
    expect(await resolveRecipient("boss@bigmail.test", { senderOrgId: null })).toBeNull();

    const annCtx = await requireMailbox(benUser, ben, "send");
    const send = (subject: string) => sendMessage(annCtx, { from: annCtx.address, to: "boss@bigmail.test", cc: "", bcc: "", subject, html: "<p>hi</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false }, { undoSeconds: 0 });
    const caught = async (subject: string) => Boolean(await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, squatBox), eq(schema.messages.subject, subject)) }));

    await send("Not for squatters");
    await drainJobs();
    expect(await caught("Not for squatters")).toBe(false);
    expect(sentOut).toContain("boss@bigmail.test");

    await getDb().update(schema.domains).set({ verifiedAt: new Date() }).where(eq(schema.domains.id, squat.domain.id));
    await send("Verified now");
    await drainJobs();
    expect(await caught("Verified now")).toBe(true);
  });
});

describe("sending from alias-domain addresses", () => {
  it("lets people send as name@alias for their own addresses only, signed by the alias domain", async () => {
    const allowed = await allowedFromAddresses(getDb(), ben, "ben@main.test");
    expect(allowed).toEqual(expect.arrayContaining(["ben@main.test", "ben@alias.test", "sales@alias.test"]));
    expect(allowed).not.toContain("ann@alias.test");
    const benCtx = await requireMailbox(benUser, ben, "send");
    await sendMessage(benCtx, { from: "ben@alias.test", to: "ann@main.test", cc: "", bcc: "", subject: "From the alias domain", html: "<p>hi</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false }, { undoSeconds: 0 });
    await drainJobs();
    const got = await getDb().query.messages.findFirst({ where: and(eq(schema.messages.mailboxId, ann), eq(schema.messages.subject, "From the alias domain")) });
    expect(got?.fromAddress).toBe("ben@alias.test");
    await expect(sendMessage(benCtx, { from: "ann@alias.test", to: "ann@main.test", cc: "", bcc: "", subject: "Spoof", html: "<p>x</p>", plainText: false, priority: "normal", requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false }, { undoSeconds: 0 })).rejects.toThrow();
  });

  it("recognises the alias spelling as a group member", async () => {
    const g = await createGroup(ctx, { name: "Members only", localPart: "inner", domainId: main, access: "members" }, [ann, ben]);
    const { groupAllowsSender } = await import("@/server/mail/ingest");
    expect(await groupAllowsSender({ id: g.id, orgId, access: "members" }, "ben@alias.test", true)).toBe(true);
    expect(await groupAllowsSender({ id: g.id, orgId, access: "members" }, "nobody@alias.test", true)).toBe(false);
  });
});
