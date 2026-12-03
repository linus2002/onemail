import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { dispatch } from "@/server/api/router";
import { getPool } from "@/server/db";

let cookie = "", otherCookie = "";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
async function call(path: string, init: { method?: string; body?: unknown; form?: FormData; as?: string } = {}) {
  const url = `http://localhost:3000/api/${path}`;
  const headers: Record<string, string> = { cookie: init.as ?? cookie, origin: "http://localhost:3000" };
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await dispatch(new NextRequest(url, { method: init.method ?? (init.body !== undefined || init.form ? "POST" : "GET"), headers, body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined) }), path.split("?")[0]!.split("/"));
  return { status: res.status, json: async () => res.json() };
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Con", domain: "con.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  cookie = `rm_session=${(await createSession(r.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
  const o = await register({ orgName: "O", domain: "o-con.test", localPart: "zed", displayName: "Zed", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  otherCookie = `rm_session=${(await createSession(o.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
});

describe("contacts trash and photos", () => {
  it("deleting moves contacts to Trash, out of the list and autocomplete, and they can be restored", async () => {
    const c = await (await call("contacts", { body: { displayName: "Bea Bright", emails: ["bea@far.example"] } })).json() as { id: string };
    await call("contacts/delete", { body: { ids: [c.id] } });
    expect(await (await call("contacts")).json()).toEqual([]);
    expect(((await (await call("contacts?trash=1")).json()) as { id: string }[]).map((x) => x.id)).toEqual([c.id]);
    const sugg = await (await call("contacts/suggest?q=bea")).json() as { address: string }[];
    expect(sugg.map((s) => s.address)).not.toContain("bea@far.example");
    expect((await call(`contacts/${c.id}`, { method: "PUT", body: { displayName: "x" } })).status).toBe(404); // can't edit in Trash
    await call("contacts/restore", { body: { ids: [c.id] } });
    expect(((await (await call("contacts")).json()) as { id: string }[]).map((x) => x.id)).toEqual([c.id]);
  });

  it("empties the Trash for good, and maintenance purges after 30 days", async () => {
    const a = await (await call("contacts", { body: { displayName: "Old" } })).json() as { id: string };
    const b = await (await call("contacts", { body: { displayName: "Older" } })).json() as { id: string };
    await call("contacts/delete", { body: { ids: [a.id, b.id] } });
    await call("contacts/purge", { body: { ids: [a.id] } });
    expect(((await (await call("contacts?trash=1")).json()) as { id: string }[]).map((x) => x.id)).toEqual([b.id]);
    await getPool().query(`update contacts set deleted_at = now() - interval '31 days' where id = $1`, [b.id]);
    await getPool().query(`delete from contacts where deleted_at < now() - interval '30 days'`); // as maintenance does
    expect(await (await call("contacts?trash=1")).json()).toEqual([]);
  });

  it("stores a real image as the photo, only for the owner", async () => {
    const c = await (await call("contacts", { body: { displayName: "Pic" } })).json() as { id: string };
    const bad = new FormData(); bad.append("file", new Blob(["<svg/>"]), "x.svg");
    expect((await call(`contacts/${c.id}/photo`, { method: "PUT", form: bad })).status).toBe(400);
    const good = new FormData(); good.append("file", new Blob([PNG]), "p.png");
    expect((await call(`contacts/${c.id}/photo`, { method: "PUT", form: good })).status).toBe(200);
    const res = await dispatch(new NextRequest(`http://localhost:3000/api/contacts/${c.id}/photo`, { headers: { cookie } }), ["contacts", c.id, "photo"]);
    expect(res.headers.get("content-type")).toBe("image/png");
    const other = await dispatch(new NextRequest(`http://localhost:3000/api/contacts/${c.id}/photo`, { headers: { cookie: otherCookie } }), ["contacts", c.id, "photo"]);
    expect(other.status).toBe(404);
  });
});
