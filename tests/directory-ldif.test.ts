import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createGroup } from "@/server/admin/groups";
import { dispatch } from "@/server/api/router";
import { parseLdif } from "@/server/apps/formats";
import { getDb, schema } from "@/server/db";

let cookie = "";
async function call(path: string, method = "GET", body?: unknown) {
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${path}`, {
    method, headers: { cookie, origin: "http://localhost:3000", ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }), path.split("/"));
  return res.json() as Promise<Record<string, unknown>>;
}

const LDIF = [
  "dn: cn=Bea Bright,mail=bea@far.example", "objectclass: person", "cn: Bea Bright", "givenName: Bea", "sn: Bright", "mail: bea@far.example",
  "mozillaSecondEmail: bea.home@far.example", "telephoneNumber: +1 555 0100", "o: Far Co", "title: CTO", "",
  "dn: cn=José", "cn:: " + Buffer.from("José Álvarez").toString("base64"), "mail: jose@far.example", "description: Met at the", " conference", "",
  "dn: cn=nobody", "objectclass: top", "",
].join("\n");

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Dir", domain: "dir.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  const ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  await acceptInvitation((await createInvitation(ctx, { displayName: "Ben", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: "a-very-strong-password" });
  await createGroup(ctx, { name: "Sales", localPart: "sales", domainId });
  await register({ orgName: "Other", domain: "other-dir.test", localPart: "zed", displayName: "Zed", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  cookie = `rm_session=${(await createSession(r.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
});

describe("organization directory", () => {
  it("lists my organization's people and groups, nobody else's", async () => {
    const d = await call("contacts/directory") as { people: { email: string }[]; groups: { email: string }[] };
    expect(d.people.map((p) => p.email).sort()).toEqual(["ann@dir.test", "ben@dir.test"]);
    expect(d.groups.map((g) => g.email)).toEqual(["sales@dir.test"]);
  });
});

describe("LDIF import", () => {
  it("reads names, emails, phones, base64 values and folded lines", () => {
    const got = parseLdif(LDIF);
    expect(got).toHaveLength(2);
    expect(got[0]).toMatchObject({ displayName: "Bea Bright", firstName: "Bea", lastName: "Bright", emails: ["bea@far.example", "bea.home@far.example"], phones: ["+1 555 0100"], company: "Far Co", jobTitle: "CTO" });
    expect(got[1]).toMatchObject({ displayName: "José Álvarez", emails: ["jose@far.example"], notes: "Met at theconference" });
  });

  it("imports through the contacts route", async () => {
    expect(await call("contacts/import", "POST", { text: LDIF, format: "ldif" })).toEqual({ imported: 2, skipped: 0 });
  });
});
