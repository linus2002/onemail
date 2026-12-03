import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { and, eq, like } from "drizzle-orm";
import { drainJobs, resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { dispatch } from "@/server/api/router";
import { getDb, schema } from "@/server/db";

let cookie = "", userId = "", mailboxId = "";
async function call(path: string, method = "GET", body?: unknown) {
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${path}`, {
    method, headers: { cookie, origin: "http://localhost:3000", ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }), path.split("/"));
  return res.json() as Promise<{ id: string }>;
}

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Nr", domain: "nr.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  mailboxId = (await listAccessibleMailboxes(userId))[0]!.id;
  cookie = `rm_session=${(await createSession(userId, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
});

describe("note reminders", () => {
  it("reminds with a notification and an email; changing the time cancels the old reminder", async () => {
    const n = await call("notes", "POST", { title: "Call the bank", html: "<p>About the loan</p>", remindAt: new Date(Date.now() + 3600_000).toISOString() });
    await call(`notes/${n.id}`, "PATCH", { remindAt: new Date(Date.now() + 7200_000).toISOString() });
    await drainJobs();
    const notes = await getDb().select().from(schema.notifications).where(and(eq(schema.notifications.userId, userId), eq(schema.notifications.kind, "note.reminder")));
    expect(notes.map((x) => x.title)).toEqual(["Note reminder: Call the bank"]); // the first time was replaced: one reminder
    const mail = await getDb().select().from(schema.messages).where(and(eq(schema.messages.mailboxId, mailboxId), like(schema.messages.subject, "Note reminder:%")));
    expect(mail).toHaveLength(1);
    expect(mail[0]!.textBody).toContain("About the loan");
  });
});
