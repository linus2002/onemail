import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { dispatch } from "@/server/api/router";
import { nextDue } from "@/server/apps/task-sharing";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const cookies: Record<string, string> = {};
async function call(who: string, path: string, method = "GET", body?: unknown) {
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${path}`, {
    method, headers: { cookie: cookies[who]!, origin: "http://localhost:3000", ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }), path.split("/"));
  return { status: res.status, json: () => res.json() as Promise<Record<string, unknown> & { id: string }> };
}
let benId = "";

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Tk", domain: "tk.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  const ctx = await adminContext(r.user.id);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  benId = (await acceptInvitation((await createInvitation(ctx, { displayName: "Ben", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  const z = await register({ orgName: "Z", domain: "z-tk.test", localPart: "zed", displayName: "Zed", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  for (const [who, id] of [["ann", r.user.id], ["ben", benId], ["zed", z.user.id]] as const) cookies[who] = `rm_session=${(await createSession(id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
});

describe("assigned and repeating tasks", () => {
  it("assigns to a colleague, who sees it, is notified, and may only change its status", async () => {
    const t = await (await call("ann", "tasks", "POST", { title: "Prepare report", assignee: "ben@tk.test" })).json();
    const benTasks = await (await call("ben", "tasks")).json() as unknown as { id: string; mine: boolean; owner: { name: string } }[];
    expect(benTasks.find((x) => x.id === t.id)).toMatchObject({ mine: false, owner: { name: "Ann" } });
    expect((await getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, benId)))[0]?.title).toMatch(/Ann assigned you a task: Prepare report/);
    expect((await call("ben", `tasks/${t.id}`, "PATCH", { status: "in_progress" })).status).toBe(200);
    expect((await call("ben", `tasks/${t.id}`, "PATCH", { title: "Mine now" })).status).toBe(403);
    expect((await call("ben", `tasks/${t.id}`, "DELETE")).status).toBe(200); // delete is scoped to the creator: nothing happens
    expect((await getDb().query.tasks.findFirst({ where: eq(schema.tasks.id, t.id) }))?.title).toBe("Prepare report");
    expect((await call("ann", "tasks", "POST", { title: "x", assignee: "zed@z-tk.test" })).status).toBe(400);
  });

  it("completing a repeating task creates the next one with the due date and reminder moved", async () => {
    const due = new Date(Date.UTC(2027, 0, 29, 17)); // a Friday
    const t = await (await call("ann", "tasks", "POST", { title: "Timesheet", dueAt: due.toISOString(), reminderAt: new Date(due.getTime() - 3600_000).toISOString(), repeat: "weekdays" })).json();
    const done = await (await call("ann", `tasks/${t.id}`, "PATCH", { status: "completed" })).json() as unknown as { next: { dueAt: string; reminderAt: string; status: string } };
    expect(done.next.status).toBe("open");
    expect(new Date(done.next.dueAt).toISOString()).toBe(new Date(Date.UTC(2027, 1, 1, 17)).toISOString()); // Monday
    expect(new Date(done.next.reminderAt).getTime()).toBe(Date.UTC(2027, 1, 1, 16));
    const again = await (await call("ann", `tasks/${t.id}`, "PATCH", { status: "completed" })).json() as unknown as { next: unknown };
    expect(again.next).toBeNull(); // already completed: no second copy
  });

  it("moves monthly dates to the last day of shorter months", () => {
    expect(nextDue(new Date(Date.UTC(2027, 0, 31)), "monthly").toISOString().slice(0, 10)).toBe("2027-02-28");
    expect(nextDue(new Date(Date.UTC(2027, 0, 31)), "yearly").toISOString().slice(0, 10)).toBe("2028-01-31");
  });
});
