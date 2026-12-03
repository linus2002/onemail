import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { dispatch } from "@/server/api/router";
import { parseBookmarkHtml, toBookmarkHtml } from "@/server/apps/bookmark-html";

let cookie = "";
async function call(path: string, method = "GET", body?: unknown) {
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${path}`, {
    method, headers: { cookie, origin: "http://localhost:3000", ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }), path.split("?")[0]!.split("/"));
  return { status: res.status, json: () => res.json() as Promise<unknown>, text: () => res.text() };
}
type Bm = { url: string; title: string; collection: string; tags: string[] };

const CHROME = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><H3 ADD_DATE="1">Work</H3>
  <DL><p>
    <DT><H3>Clients &amp; Partners</H3>
    <DL><p>
      <DT><A HREF="https://acme.example/portal" TAGS="client,acme">Acme portal</A>
      <DD>Login with SSO
    </DL><p>
    <DT><A HREF="https://wiki.example/">Team wiki</A>
  </DL><p>
  <DT><A HREF="javascript:alert(1)">Bad</A>
  <DT><A HREF="https://news.example/">News &lt;daily&gt;</A>
</DL><p>`;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Bm", domain: "bm.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  cookie = `rm_session=${(await createSession(r.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
});

describe("bookmark files", () => {
  it("parses nested folders into collection paths and drops non-web links", () => {
    const got = parseBookmarkHtml(CHROME);
    expect(got).toEqual([
      { url: "https://acme.example/portal", title: "Acme portal", description: "Login with SSO", collection: "Work/Clients & Partners", tags: ["client", "acme"] },
      { url: "https://wiki.example/", title: "Team wiki", description: "", collection: "Work", tags: [] },
      { url: "https://news.example/", title: "News <daily>", description: "", collection: "Imported", tags: [] },
    ]);
  });

  it("exports what it imports", () => {
    const items = parseBookmarkHtml(CHROME).map((b) => ({ ...b, createdAt: new Date(0) }));
    const again = parseBookmarkHtml(toBookmarkHtml(items));
    expect(again.map((b) => [b.collection, b.url, b.title])).toEqual(expect.arrayContaining(items.map((b) => [b.collection, b.url, b.title])));
    expect(toBookmarkHtml(items)).not.toContain("<daily>"); // escaped
  });
});

describe("bookmark routes", () => {
  it("imports without duplicates, nests collections, and renames a collection with everything inside", async () => {
    expect(await (await call("bookmarks/import", "POST", { html: CHROME })).json()).toEqual({ imported: 3, skipped: 0 });
    expect(await (await call("bookmarks/import", "POST", { html: CHROME })).json()).toEqual({ imported: 0, skipped: 3 });
    await call("bookmarks/collections/rename", "POST", { from: "Work", to: "Office/Work" });
    const list = await (await call("bookmarks")).json() as Bm[];
    expect(list.map((b) => b.collection).sort()).toEqual(["Imported", "Office/Work", "Office/Work/Clients & Partners"]);
    expect((await call("bookmarks/collections/rename", "POST", { from: "Office", to: "Office/Sub" })).status).toBe(400);
    const exported = await (await call("bookmarks/export")).text();
    expect(exported).toContain("<H3>Office</H3>");
  });
});
