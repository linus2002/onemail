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

async function call(who: string, method: string, url: string, body?: unknown, form?: FormData) {
  const req = new NextRequest(`http://localhost:3000/api/${url}`, {
    method, headers: { cookie: `rm_session=${tok[who]}`, origin: "http://localhost:3000", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
  });
  const res = await dispatch(req, url.split("?")[0]!.split("/"));
  const type = res.headers.get("content-type") ?? "";
  return { status: res.status, headers: res.headers, json: type.includes("json") ? await res.json() : null, bytes: type.includes("json") ? null : Buffer.from(await res.arrayBuffer()) };
}
const upload = (who: string, postId: string, name: string, type: string, data: string) => {
  const form = new FormData();
  form.append("file", new File([data], name, { type }));
  return call(who, "POST", `streams/posts/${postId}/files`, undefined, form);
};

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Sf", domain: "sf.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  const ids: Record<string, string> = { ann: r.user.id };
  const ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  for (const who of ["ben", "cy"]) {
    const inv = await createInvitation(ctx, { displayName: who, localPart: who, domainId, role: "user" });
    ids[who] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  }
  for (const k of Object.keys(ids)) tok[k] = (await createSession(ids[k]!, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token;
});

describe("files on Streams posts", () => {
  it("the author attaches files; members open them; others can't", async () => {
    const g0 = await call("ann", "POST", "streams/groups", { name: "Team", description: "", memberEmails: ["ben@sf.test"] });
    const g = { status: g0.status, json: g0.json.group };
    expect(g.status).toBe(200);
    const post = (await call("ann", "POST", "streams/posts", { groupId: g.json.id, text: "", withFiles: true })).json; // files only
    expect((await call("ann", "POST", "streams/posts", { groupId: g.json.id, text: "" })).status).toBe(400);
    const up = await upload("ann", post.id, "plan.txt", "text/plain", "the plan");
    expect(up.json?.error?.message ?? "ok").toBe("ok");
    expect(up.status).toBe(200);
    expect((await upload("ann", post.id, "pic.png", "image/png", "\x89PNG fake")).status).toBe(200);
    expect((await upload("ben", post.id, "mine.txt", "text/plain", "x")).status).toBe(403); // not the author
    expect((await upload("cy", post.id, "x.txt", "text/plain", "x")).status).toBe(404); // not a member

    const feed = (await call("ben", "GET", `streams/feed?groupId=${g.json.id}`)).json;
    const files = feed.posts[0].files as { id: string; filename: string; contentType: string }[];
    expect(files.map((f) => f.filename)).toEqual(["plan.txt", "pic.png"]);
    const txt = await call("ben", "GET", `streams/posts/${post.id}/files/${files[0]!.id}`);
    expect(txt.status).toBe(200);
    expect(txt.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(txt.bytes!.toString()).toBe("the plan");
    expect((await call("ben", "GET", `streams/posts/${post.id}/files/${files[1]!.id}`)).headers.get("content-disposition")).toMatch(/^inline/);
    expect((await call("cy", "GET", `streams/posts/${post.id}/files/${files[0]!.id}`)).status).toBe(404);

    // Deleting the post deletes its files.
    expect((await call("ann", "DELETE", `streams/posts/${post.id}`)).status).toBe(200);
    expect((await getDb().select().from(schema.appFiles).where(eq(schema.appFiles.ownerKind, "post"))).length).toBe(0);
  });
});

describe("subtasks of assigned tasks", () => {
  it("the assignee sees the subtasks and ticks them off, but can't change or add them", async () => {
    const task = (await call("ann", "POST", "tasks", { title: "Launch", assignee: "ben@sf.test" })).json;
    const sub = (await call("ann", "POST", "tasks", { title: "Write notes", parentId: task.id })).json;
    const benTasks = (await call("ben", "GET", "tasks")).json as { id: string; parentId: string | null; mine: boolean }[];
    expect(benTasks.map((t) => t.id).sort()).toEqual([task.id, sub.id].sort());
    expect((await call("ben", "PATCH", `tasks/${sub.id}`, { status: "completed" })).status).toBe(200);
    expect((await call("ben", "PATCH", `tasks/${sub.id}`, { title: "Renamed" })).status).toBe(403);
    expect((await call("ben", "POST", "tasks", { title: "Extra", parentId: task.id })).status).toBe(404);
    expect((await call("cy", "GET", "tasks")).json).toEqual([]);
    expect((await call("cy", "PATCH", `tasks/${sub.id}`, { status: "open" })).status).toBe(404);
    const annSub = ((await call("ann", "GET", "tasks")).json as { id: string; status: string }[]).find((t) => t.id === sub.id)!;
    expect(annSub.status).toBe("completed");
    // Unassigning hides them again.
    await call("ann", "PATCH", `tasks/${task.id}`, { assignee: null });
    expect((await call("ben", "GET", "tasks")).json).toEqual([]);
  });
});
