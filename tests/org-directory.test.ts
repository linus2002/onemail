import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { acceptInvitation, adminContext, createInvitation, updateUser } from "@/server/admin/admin";
import { createGroup } from "@/server/admin/groups";
import { orgDirectory } from "@/server/mail/directory";
import { getDb, schema } from "@/server/db";

const client = { ip: "127.0.0.1", userAgent: "vitest" };
const PW = "a-very-strong-password";
let ctx: Awaited<ReturnType<typeof adminContext>>;
let domainId: string;
let ann: string, ben: string, cat: string, outsider: string;
let benMailbox: string;

async function invite(local: string, name: string) {
  const inv = await createInvitation(ctx, { displayName: name, localPart: local, domainId, role: "user" });
  return (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Team", domain: "team.test", localPart: "ann", displayName: "Ann Lee", password: PW }, client);
  ann = r.user.id;
  ctx = await adminContext(ann);
  domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  ben = await invite("ben", "Ben Ito");
  cat = await invite("cat", "Cat Roy");
  benMailbox = (await listAccessibleMailboxes(ben))[0]!.id;
  await createGroup(ctx, { localPart: "sales", domainId, name: "Sales team", access: "org" });
  await createGroup(ctx, { localPart: "board", domainId, name: "Board", access: "members" }, [benMailbox]);
  outsider = (await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed Ward", password: PW }, client)).user.id;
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

  it("finds by part of a name or address, names starting with it first", async () => {
    expect((await orgDirectory(ann, "ro")).map((e) => e.address)).toEqual(["cat@team.test"]);
    expect((await orgDirectory(ann, "SAL")).map((e) => e.address)).toEqual(["sales@team.test"]);
    expect((await orgDirectory(ann, "team.test")).map((e) => e.address)).toEqual(["ben@team.test", "cat@team.test", "sales@team.test"]);
    expect(await orgDirectory(ann, "%")).toEqual([]);
  });

  it("offers members-only groups to their members", async () => {
    expect((await orgDirectory(ben, "")).map((e) => e.address)).toContain("board@team.test");
    expect((await orgDirectory(cat, "")).map((e) => e.address)).not.toContain("board@team.test");
  });

  it("leaves out suspended colleagues", async () => {
    await updateUser(ctx, cat, { status: "suspended" });
    expect((await orgDirectory(ann, "")).map((e) => e.address)).not.toContain("cat@team.test");
    await updateUser(ctx, cat, { status: "active" });
  });
});
