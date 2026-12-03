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
let annCookie: string, benCookie: string;

const signIn = async (userId: string) => `rm_session=${(await createSession(userId, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
async function call<T = unknown>(cookie: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: T; res: Response }> {
  const init: { method: string; headers: Record<string, string>; body?: BodyInit } = { method, headers: { cookie, origin: "http://localhost:3000" } };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { init.body = JSON.stringify(body); init.headers["content-type"] = "application/json"; }
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${path}`, init), path.split("?")[0]!.split("/"));
  const data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  return { status: res.status, data: data as T, res };
}
const form = (name: string, text: string, type = "text/plain") => { const f = new FormData(); f.append("file", new File([text], name, { type })); return f; };

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Files", domain: "files.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  const ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const inv = await createInvitation(ctx, { displayName: "Ben", localPart: "ben", domainId, role: "user" });
  const benId = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  annCookie = await signIn(r.user.id);
  benCookie = await signIn(benId);
});

describe("files on notes and tasks", () => {
  it("attaches, lists, downloads and removes files on a note, only for its owner", async () => {
    const note = (await call<{ id: string }>(annCookie, "POST", "notes", { title: "Plan" })).data;
    const up = await call<{ id: string; filename: string; sizeBytes: number }>(annCookie, "POST", `notes/${note.id}/files`, form("plan.txt", "step one"));
    expect(up.status).toBe(200);
    expect(up.data).toMatchObject({ filename: "plan.txt", sizeBytes: 8 });
    expect((await call<unknown[]>(annCookie, "GET", `notes/${note.id}/files`)).data).toHaveLength(1);
    const dl = await call(annCookie, "GET", `notes/${note.id}/files/${up.data.id}`);
    expect(dl.res.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(await dl.res.text()).toBe("step one");
    // Someone else can't see or add to it.
    expect((await call(benCookie, "GET", `notes/${note.id}/files`)).status).toBe(404);
    expect((await call(benCookie, "GET", `notes/${note.id}/files/${up.data.id}`)).status).toBe(404);
    expect((await call(benCookie, "POST", `notes/${note.id}/files`, form("x.txt", "x"))).status).toBe(404);
    expect((await call(annCookie, "DELETE", `notes/${note.id}/files/${up.data.id}`)).status).toBe(200);
    expect((await call<unknown[]>(annCookie, "GET", `notes/${note.id}/files`)).data).toHaveLength(0);
  });

  it("lets a task's assignee add and open files, and deleting the task removes them", async () => {
    const task = (await call<{ id: string }>(annCookie, "POST", "tasks", { title: "Report", assignee: "ben@files.test" })).data;
    const up = await call<{ id: string }>(benCookie, "POST", `tasks/${task.id}/files`, form("draft.csv", "a,b\n1,2", "text/csv"));
    expect(up.status).toBe(200);
    expect((await call<unknown[]>(annCookie, "GET", `tasks/${task.id}/files`)).data).toHaveLength(1);
    expect((await call(annCookie, "POST", `tasks/${task.id}/files`, form("empty.txt", ""))).status).toBe(400);
    await call(annCookie, "DELETE", `tasks/${task.id}`);
    expect(await getDb().select().from(schema.appFiles).where(eq(schema.appFiles.ownerId, task.id))).toHaveLength(0);
  });
});
