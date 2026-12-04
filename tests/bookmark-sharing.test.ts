import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const tok: Record<string, string> = {};

async function call(who: string, method: string, url: string, body?: unknown) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, {
    method, headers: { cookie: `rm_session=${tok[who]}`, origin: "http://localhost:3000", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const res = await dispatch(req, url.split("?")[0]!.split("/"));
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const add = (who: string, title: string, collection: string, extra: Record<string, unknown> = {}) => call(who, "POST", "bookmarks", { url: `https://${title.toLowerCase().replace(/\W/g, "")}.example`, title, collection, ...extra });

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Bk", domain: "bk.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  const ids: Record<string, string> = { ann: r.user.id };
  const ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  for (const who of ["ben", "cy"]) {
    const inv = await createInvitation(ctx, { displayName: who === "ben" ? "Ben" : "Cy", localPart: who, domainId, role: "user" });
    ids[who] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  }
  const other = await register({ orgName: "Other", domain: "other.test", localPart: "zed", displayName: "Zed", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ids.zed = other.user.id;
  for (const k of Object.keys(ids)) tok[k] = (await createSession(ids[k]!, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
  await add("ann", "Wiki", "Work", { favorite: true });
  await add("ann", "Client portal", "Work/Clients");
  await add("ann", "Recipes", "Home");
});

describe("sharing bookmark collections", () => {
  let viewShare = "", editShare = "";

  it("shares a collection and the collections inside it, only within the organization", async () => {
    expect((await call("ann", "POST", "bookmarks/collection-shares", { collection: "Work", email: "zed@other.test" })).status).toBe(400);
    expect((await call("ann", "POST", "bookmarks/collection-shares", { collection: "Work", email: "ann@bk.test" })).status).toBe(400);
    expect((await call("ann", "POST", "bookmarks/collection-shares", { collection: "Work", email: "ben@bk.test" })).status).toBe(200);
    expect((await call("ann", "POST", "bookmarks/collection-shares", { collection: "Work/Clients", email: "cy@bk.test", canEdit: true })).status).toBe(200);
    expect((await call("ann", "GET", "bookmarks/my-shared-collections")).json.sort()).toEqual(["Work", "Work/Clients"]);
    expect((await call("ann", "GET", "bookmarks/collection-shares?collection=Work")).json).toMatchObject([{ email: "ben@bk.test", canEdit: false }]);

    const ben = (await call("ben", "GET", "bookmarks/shared")).json;
    expect(ben).toMatchObject([{ collection: "Work", canEdit: false, ownerName: "Ann" }]);
    viewShare = ben[0].id;
    const items = (await call("ben", "GET", `bookmarks/shared/${viewShare}`)).json as { title: string }[];
    expect(items.map((b) => b.title).sort()).toEqual(["Client portal", "Wiki"]);
    editShare = (await call("cy", "GET", "bookmarks/shared")).json[0].id;
    expect((await call("cy", "GET", `bookmarks/shared/${editShare}`)).json.map((b: { title: string }) => b.title)).toEqual(["Client portal"]);
    // Not theirs in their own list, and nothing shared with Zed.
    expect((await call("ben", "GET", "bookmarks")).json).toEqual([]);
    expect((await call("zed", "GET", `bookmarks/shared/${viewShare}`)).status).toBe(404);
    expect((await getDb().select().from(schema.notifications)).filter((n) => n.kind === "bookmarks.shared")).toHaveLength(2);
  });

  it("viewers only look; editors add, change and delete inside the collection", async () => {
    expect((await call("ben", "POST", `bookmarks/shared/${viewShare}`, { url: "https://x.example", collection: "Work" })).status).toBe(403);
    const created = await call("cy", "POST", `bookmarks/shared/${editShare}`, { url: "https://crm.example", title: "CRM", collection: "Work/Clients/Big", favorite: true });
    expect(created.status).toBe(200);
    expect(created.json.favorite).toBe(false); // favourites are the owner's
    expect((await call("cy", "POST", `bookmarks/shared/${editShare}`, { url: "https://x.example", collection: "Home" })).json.error.message).toMatch(/stay in "Work\/Clients"/);
    const annItems = (await call("ann", "GET", "bookmarks")).json as { id: string; title: string; collection: string; favorite: boolean }[];
    expect(annItems.find((b) => b.title === "CRM")).toMatchObject({ collection: "Work/Clients/Big" });

    const wiki = annItems.find((b) => b.title === "Wiki")!;
    const portal = annItems.find((b) => b.title === "Client portal")!;
    expect((await call("cy", "PUT", `bookmarks/shared/${editShare}/${wiki.id}`, { url: "https://wiki.example", collection: "Work/Clients" })).status).toBe(404); // outside cy's collection
    expect((await call("cy", "PUT", `bookmarks/shared/${editShare}/${portal.id}`, { url: "https://portal.example", title: "Portal", collection: "Work/Clients" })).status).toBe(200);
    expect((await call("cy", "DELETE", `bookmarks/shared/${editShare}/${created.json.id}`)).status).toBe(200);
    expect((await call("ann", "GET", "bookmarks")).json.map((b: { title: string }) => b.title).sort()).toEqual(["Portal", "Recipes", "Wiki"]);
    expect((await call("ann", "GET", "bookmarks")).json.find((b: { title: string }) => b.title === "Wiki").favorite).toBe(true);
  });

  it("follows a rename, and can be removed by the owner or the recipient", async () => {
    expect((await call("ann", "POST", "bookmarks/collections/rename", { from: "Work", to: "Office" })).status).toBe(200);
    expect((await call("ben", "GET", "bookmarks/shared")).json[0].collection).toBe("Office");
    expect((await call("cy", "GET", "bookmarks/shared")).json[0].collection).toBe("Office/Clients");
    expect((await call("cy", "GET", `bookmarks/shared/${editShare}`)).json.map((b: { title: string }) => b.title)).toEqual(["Portal"]);

    expect((await call("zed", "DELETE", `bookmarks/collection-shares/${viewShare}`)).status).toBe(404);
    expect((await call("ben", "DELETE", `bookmarks/collection-shares/${viewShare}`)).status).toBe(200);
    expect((await call("ben", "GET", "bookmarks/shared")).json).toEqual([]);
    expect((await call("ann", "DELETE", `bookmarks/collection-shares/${editShare}`)).status).toBe(200);
    expect((await call("cy", "GET", `bookmarks/shared/${editShare}`)).status).toBe(404);
  });
});
