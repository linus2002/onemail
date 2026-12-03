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
const client = { ip: "127.0.0.1", userAgent: "vitest" };
let ann: string, ben: string, cat: string, zed: string, benId: string;

const cookieFor = async (userId: string) => `rm_session=${(await createSession(userId, client, false)).token}`;
async function call<T = unknown>(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const init: { method: string; headers: Record<string, string>; body?: BodyInit } = { method, headers: { cookie, origin: "http://localhost:3000" } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers["content-type"] = "application/json"; }
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${path}`, init), path.split("?")[0]!.split("/"));
  return { status: res.status, data: (res.headers.get("content-type")?.includes("json") ? await res.json() : null) as T };
}
const file = () => { const f = new FormData(); f.append("file", new File(["x"], "x.txt", { type: "text/plain" })); return f; };
type N = { id: string; title: string; text: string; role: string; pinned: boolean; color: string; owner?: { email: string } };

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Share", domain: "share.test", localPart: "ann", displayName: "Ann", password: PW }, client);
  const ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const invite = async (localPart: string) => (await acceptInvitation((await createInvitation(ctx, { displayName: localPart, localPart, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  benId = await invite("ben");
  const catId = await invite("cat");
  const o = await register({ orgName: "Other", domain: "other-share.test", localPart: "zed", displayName: "Zed", password: PW }, client);
  [ann, ben, cat, zed] = await Promise.all([cookieFor(r.user.id), cookieFor(benId), cookieFor(catId), cookieFor(o.user.id)]);
});

describe("sharing notes", () => {
  it("shares to view or edit within the organization, and keeps the owner's settings private", async () => {
    const note = (await call<N>(ann, "POST", "notes", { title: "Roadmap", html: "<p>Q1 goals</p>", color: "yellow", pinned: true })).data;
    expect((await call(ann, "POST", `notes/${note.id}/shares`, { email: "zed@other-share.test" })).status).toBe(400);
    expect((await call(ann, "POST", `notes/${note.id}/shares`, { email: "ben@share.test", canEdit: true })).status).toBe(200);
    expect((await call(ann, "POST", `notes/${note.id}/shares`, { email: "cat@share.test" })).status).toBe(200);
    expect((await call<unknown[]>(ann, "GET", `notes/${note.id}/shares`)).data).toHaveLength(2);
    // Ben was notified, and sees it as an editor, without Ann's pin or reminder.
    expect((await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, benId))).some((n) => n.kind === "note.shared")).toBe(true);
    const benList = (await call<N[]>(ben, "GET", "notes")).data;
    expect(benList).toHaveLength(1);
    expect(benList[0]).toMatchObject({ id: note.id, role: "editor", pinned: false, owner: { email: "ann@share.test" } });
    expect((await call<N[]>(ben, "GET", "notes?q=goals")).data).toHaveLength(1);
    // The editor changes the text, but not the owner's colour.
    const edited = await call<N>(ben, "PATCH", `notes/${note.id}`, { html: "<p>Q1 and Q2 goals</p>", color: "blue" });
    expect(edited.status).toBe(200);
    const after = (await call<N[]>(ann, "GET", "notes")).data.find((n) => n.id === note.id)!;
    expect(after.text).toContain("Q2");
    expect(after.color).toBe("yellow");
    // The viewer can read but not change, nor add files; the other organization sees nothing.
    expect((await call(cat, "PATCH", `notes/${note.id}`, { title: "Mine now" })).status).toBe(403);
    expect((await call(cat, "POST", `notes/${note.id}/files`, file())).status).toBe(403);
    expect((await call(ben, "POST", `notes/${note.id}/files`, file())).status).toBe(200);
    expect((await call<unknown[]>(cat, "GET", `notes/${note.id}/files`)).data).toHaveLength(1);
    expect((await call(zed, "GET", `notes/${note.id}/files`)).status).toBe(404);
    // Only the owner manages sharing or deletes the note.
    expect((await call(ben, "GET", `notes/${note.id}/shares`)).status).toBe(403);
    expect((await call(ben, "DELETE", `notes/${note.id}`)).status).toBe(200); // deletes nothing: not Ben's note
    expect((await call<N[]>(ann, "GET", "notes")).data.some((n) => n.id === note.id)).toBe(true);
    // A recipient can drop it from their list; the owner can stop sharing.
    expect((await call(cat, "DELETE", `notes/${note.id}/shares/me`)).status).toBe(200);
    expect((await call<N[]>(cat, "GET", "notes")).data).toHaveLength(0);
    expect((await call(ann, "DELETE", `notes/${note.id}/shares/${benId}`)).status).toBe(200);
    expect((await call(ben, "PATCH", `notes/${note.id}`, { title: "x" })).status).toBe(404);
  });
});
