import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { createSession, register } from "@/server/auth/service";
import { dispatch } from "@/server/api/router";

let cookie = "";
async function call(path: string, method = "GET", body?: unknown) {
  const res = await dispatch(new NextRequest(`http://localhost:3000/api/${path}`, {
    method, headers: { cookie, origin: "http://localhost:3000", ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }), path.split("/"));
  return res.json() as Promise<unknown>;
}
type Sig = { id: string; name: string; defaultForNew: string[]; defaultForReply: string[] };

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Sig", domain: "sig.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  cookie = `rm_session=${(await createSession(r.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
});

describe("signatures per address", () => {
  it("keeps one default per address and kind, and other addresses untouched", async () => {
    const a = await call("signatures", "POST", { name: "Main", html: "<p>Ann</p>", defaultForNew: ["ann@sig.test", "sales@sig.test"], defaultForReply: ["ann@sig.test"] }) as Sig;
    const b = await call("signatures", "POST", { name: "Sales", html: "<p>Sales team</p>", defaultForNew: ["sales@sig.test"], defaultForReply: [] }) as Sig;
    let list = await call("signatures") as Sig[];
    expect(list.find((s) => s.id === a.id)).toMatchObject({ defaultForNew: ["ann@sig.test"], defaultForReply: ["ann@sig.test"] });
    expect(list.find((s) => s.id === b.id)?.defaultForNew).toEqual(["sales@sig.test"]);
    await call(`signatures/${a.id}`, "PUT", { name: "Main", html: "<p>Ann</p>", defaultForNew: ["ann@sig.test"], defaultForReply: ["ann@sig.test", "sales@sig.test"] });
    list = await call("signatures") as Sig[];
    expect(list.find((s) => s.id === b.id)?.defaultForNew).toEqual(["sales@sig.test"]); // replies don't affect new-mail defaults
  });
});
