import "./helpers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation, updateUser } from "@/server/admin/admin";
import { createGroup } from "@/server/admin/groups";
import { orgDirectory } from "@/server/mail/directory";
import { dispatch } from "@/server/api/router";
import { getDb, getPool, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ctx: Awaited<ReturnType<typeof adminContext>>;
let domainId: string;
let ann: string, ben: string, cat: string, outsider: string;
let benMailbox: string, catMailbox: string;
let teamOrg: string, otherOrg: string;
let annCookie = "";

async function invite(local: string, name: string) {
  const inv = await createInvitation(ctx, { displayName: name, localPart: local, domainId, role: "user" });
  return (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
}

/** GET contacts/suggest as Ann. */
async function suggest(q: string) {
  const path = `contacts/suggest?q=${encodeURIComponent(q)}`;
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${path}`, { headers: { cookie: annCookie, origin: "http://localhost:3000" } }), ["contacts", "suggest"]);
  expect(res.status).toBe(200);
  return (await res.json()) as { address: string; name: string | null; kind: string }[];
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Team", domain: "team.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ann = r.user.id;
  teamOrg = r.org.id;
  ctx = await adminContext(ann);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  ben = await invite("ben", "Ben Ito");
  cat = await invite("cat", "Cat Roy");
  benMailbox = (await listAccessibleMailboxes(ben))[0]!.id;
  catMailbox = (await listAccessibleMailboxes(cat))[0]!.id;
  await createGroup(ctx, { localPart: "sales", domainId, name: "Sales team", access: "org" });
  await createGroup(ctx, { localPart: "board", domainId, name: "Board", access: "members" }, [benMailbox]);
  const o = await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed Ward", password: PW }, client);
  outsider = o.user.id;
  otherOrg = o.org.id;
  annCookie = `rm_session=${(await createSession(ann, client, false)).token}`;
});

describe("organization directory for addressing mail", () => {
  it("lists colleagues and open groups by name, leaving out the person asking and other organizations", async () => {
    const all = await orgDirectory(ann, "");
    expect(all).toEqual([
      { name: "Ben Ito", address: "ben@team.test", kind: "person" },
      { name: "Cat Roy", address: "cat@team.test", kind: "person" },
      { name: "Sales team", address: "sales@team.test", kind: "group" },
    ]);
    expect((await orgDirectory(outsider, "")).map((e) => e.address)).toEqual([]);
  });

  it("finds by part of a name or of the address before the @, names starting with it first", async () => {
    expect((await orgDirectory(ann, "ro")).map((e) => e.address)).toEqual(["cat@team.test"]);
    expect((await orgDirectory(ann, "SAL")).map((e) => e.address)).toEqual(["sales@team.test"]);
    // The organization's own domain matches nobody in particular, unless typed with the @.
    expect(await orgDirectory(ann, "team.test")).toEqual([]);
    expect((await orgDirectory(ann, "ben@team")).map((e) => e.address)).toEqual(["ben@team.test"]);
    expect(await orgDirectory(ann, "%")).toEqual([]);
  });

  it("keeps to the limit asked for", async () => {
    expect((await orgDirectory(ann, "", 1)).map((e) => e.address)).toEqual(["ben@team.test"]);
    expect(await orgDirectory(ann, "", 2)).toHaveLength(2);
  });

  it("offers members-only groups to their members", async () => {
    expect((await orgDirectory(ben, "")).map((e) => e.address)).toContain("board@team.test");
    expect((await orgDirectory(cat, "")).map((e) => e.address)).not.toContain("board@team.test");
  });

  it("offers moderators-only groups to their moderators only", async () => {
    const g = await createGroup(ctx, { localPart: "mods", domainId, name: "Mods", access: "moderators" }, [benMailbox, catMailbox]);
    const groupId = g.id;
    await getDb().update(schema.mailGroupMembers).set({ role: "moderator" })
      .where(and(eq(schema.mailGroupMembers.groupId, groupId), eq(schema.mailGroupMembers.mailboxId, benMailbox)));
    expect((await orgDirectory(ben, "")).map((e) => e.address)).toContain("mods@team.test");
    expect((await orgDirectory(cat, "")).map((e) => e.address)).not.toContain("mods@team.test");
    expect((await orgDirectory(ann, "")).map((e) => e.address)).not.toContain("mods@team.test");
    await getDb().delete(schema.mailGroups).where(eq(schema.mailGroups.id, groupId));
  });

  it("leaves out suspended colleagues", async () => {
    await updateUser(ctx, cat, { status: "suspended" });
    expect((await orgDirectory(ann, "")).map((e) => e.address)).not.toContain("cat@team.test");
    await updateUser(ctx, cat, { status: "active" });
  });

  it("leaves out deleted people even while their membership is still active", async () => {
    await getDb().update(schema.users).set({ status: "deleted" }).where(eq(schema.users.id, cat));
    expect((await orgDirectory(ann, "")).map((e) => e.address)).not.toContain("cat@team.test");
    await getDb().update(schema.users).set({ status: "active" }).where(eq(schema.users.id, cat));
  });

  it("leaves out disabled mailboxes", async () => {
    await getDb().update(schema.mailboxes).set({ disabledAt: new Date() }).where(eq(schema.mailboxes.id, catMailbox));
    expect((await orgDirectory(ann, "")).map((e) => e.address)).not.toContain("cat@team.test");
    await getDb().update(schema.mailboxes).set({ disabledAt: null }).where(eq(schema.mailboxes.id, catMailbox));
    expect((await orgDirectory(ann, "")).map((e) => e.address)).toContain("cat@team.test");
  });
});

describe("someone in two organizations", () => {
  let dan: string;
  beforeAll(async () => {
    dan = await invite("dan", "Dan Poe");
    // Dan also belongs to the other organization, with a mailbox there.
    const db = getDb();
    await db.insert(schema.orgMembers).values({ orgId: otherOrg, userId: dan, status: "active" });
    const [mb] = await db.insert(schema.mailboxes).values({ orgId: otherOrg, address: "dan@other.test", displayName: "Dan Poe", quotaBytes: 1024 ** 3 }).returning();
    await db.insert(schema.mailboxAccess).values({ mailboxId: mb!.id, userId: dan, permission: "owner" });
  });
  afterAll(async () => {
    await getPool().query(`delete from mailboxes where address = 'dan@other.test'`);
    await getPool().query(`delete from org_members where user_id = $1 and org_id = $2`, [dan, otherOrg]);
  });

  it("is shown to each organization only with that organization's address", async () => {
    expect((await orgDirectory(ann, "dan")).map((e) => e.address)).toEqual(["dan@team.test"]);
    expect((await orgDirectory(outsider, "")).map((e) => e.address)).toEqual(["dan@other.test"]);
    expect((await orgDirectory(outsider, "dan")).map((e) => e.address)).toEqual(["dan@other.test"]);
  });

  it("isn't offered to the organization through contacts/suggest either", async () => {
    const list = await suggest("@dan");
    expect(list.map((s) => s.address)).toEqual(["dan@team.test"]);
    expect((await suggest("@zed")).map((s) => s.address)).toEqual([]);
  });
});

describe("contacts/suggest", () => {
  beforeAll(async () => {
    await getDb().insert(schema.recipientStats).values([
      // Written to often: someone outside, and Ben under another spelling and name.
      { userId: ann, address: "bena@ext.test", name: "Bena Outside", useCount: 50 },
      { userId: ann, address: "BEN@TEAM.TEST", name: "Benny", useCount: 5 },
    ]);
  });

  it('"@" puts colleagues first; without it, people written to come first', async () => {
    const at = await suggest("@ben");
    expect(at[0]).toEqual({ address: "ben@team.test", name: "Ben Ito", kind: "person" });
    const plain = await suggest("ben");
    expect(plain[0]).toEqual({ address: "bena@ext.test", name: "Bena Outside", kind: "recent" });
  });

  it("shows a colleague once, under their directory name, whatever the case of the address written to", async () => {
    const list = await suggest("ben");
    const bens = list.filter((s) => s.address.toLowerCase() === "ben@team.test");
    expect(bens).toEqual([{ address: "ben@team.test", name: "Ben Ito", kind: "person" }]);
  });

  it('"@" alone lists the organization by name', async () => {
    expect((await suggest("@")).map((s) => s.name)).toEqual(["Ben Ito", "Cat Roy", "Dan Poe", "Sales team"]);
  });
});

describe("a big organization", () => {
  beforeAll(async () => {
    // 205 people whose names only match "zo" in a later word, at addresses that sort before Zoe's.
    await getPool().query(`
      with u as (
        insert into users (email, password_hash, display_name)
        select 'bulk' || g || '@bulk.test', 'x', 'Xavier Zoltan ' || g from generate_series(1, 205) g returning id, email
      ), m as (
        insert into org_members (org_id, user_id, status) select $1, id, 'active' from u returning user_id
      ), b as (
        insert into mailboxes (org_id, address, display_name, quota_bytes)
        select $1, replace(u.email, '@bulk.test', '@team.test'), 'bulk', 1024 from u returning id, address
      )
      insert into mailbox_access (mailbox_id, user_id, permission)
      select b.id, u.id, 'owner' from b join u on replace(u.email, '@bulk.test', '@team.test') = b.address::text`, [teamOrg]);
    const zoe = await invite("zz", "Zoe Young");
    expect(zoe).toBeTruthy();
  });
  afterAll(async () => {
    await getPool().query(`delete from mailboxes where address::text like 'bulk%@team.test'`);
    await getPool().query(`delete from users where email::text like 'bulk%@bulk.test'`);
  });

  it("ranks by name before the limit, so a name starting with the query is found among hundreds", async () => {
    const found = await orgDirectory(ann, "zo", 5);
    expect(found[0]).toEqual({ name: "Zoe Young", address: "zz@team.test", kind: "person" });
    expect(found).toHaveLength(5);
    expect(found.slice(1).every((e) => e.name.startsWith("Xavier Zoltan"))).toBe(true);
  });

  it('"@" alone is by name across the whole organization', async () => {
    const all = await orgDirectory(ann, "", 3);
    expect(all.map((e) => e.name)).toEqual(["Ben Ito", "Cat Roy", "Dan Poe"]);
  });
});
