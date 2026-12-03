import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { resetDb } from "./helpers";
import { login, register, resolveSession } from "@/server/auth/service";
import * as accounts from "@/server/auth/accounts";
import { SESSION_COOKIE } from "@/server/api/http";

const PW = "a-very-strong-password";
const client = { ip: "127.0.0.1", userAgent: "vitest" };
let ann: string, bob: string, cy: string;

/** A browser's cookie jar, carried between requests. */
class Jar {
  cookies = new Map<string, string>();
  req() { return new NextRequest("http://localhost/api/auth/accounts", { headers: { cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } }); }
  take(res: NextResponse) { for (const c of res.cookies.getAll()) { if (c.value) this.cookies.set(c.name, c.value); else this.cookies.delete(c.name); } }
  async signIn(email: string) { const r = await login(email, PW, client); if (r.status !== "ok") throw new Error("mfa"); this.cookies.set(SESSION_COOKIE, r.token); }
  async run<T>(fn: (req: NextRequest, res: NextResponse) => Promise<T>) { const res = NextResponse.json({}); const out = await fn(this.req(), res); this.take(res); return out; }
  async list() { return (await this.run(accounts.listAccounts)).map((a) => `${a.email}${a.active ? "*" : ""}`); }
}

beforeAll(async () => {
  await resetDb();
  ann = (await register({ orgName: "A", domain: "a.test", localPart: "ann", displayName: "Ann", password: PW }, client)).user.id;
  bob = (await register({ orgName: "B", domain: "b.test", localPart: "bob", displayName: "Bob", password: PW }, client)).user.id;
  cy = (await register({ orgName: "C", domain: "c.test", localPart: "cy", displayName: "Cy", password: PW }, client)).user.id;
});

describe("account switching", () => {
  it("adds a second account, switches between them, and keeps each session separate", async () => {
    const jar = new Jar();
    await jar.signIn("ann@a.test");
    expect(await jar.list()).toEqual(["ann@a.test*"]);
    await jar.run(accounts.beginAddAccount);
    expect(jar.cookies.has(SESSION_COOKIE)).toBe(false);
    expect(await jar.list()).toEqual(["ann@a.test"]);
    await jar.signIn("bob@b.test");
    expect(await jar.list()).toEqual(["bob@b.test*", "ann@a.test"]);
    expect((await jar.run((q, r) => accounts.switchAccount(q, r, ann))).email).toBe("ann@a.test");
    expect((await resolveSession(jar.cookies.get(SESSION_COOKIE)))?.userId).toBe(ann);
    expect(await jar.list()).toEqual(["ann@a.test*", "bob@b.test"]);
  });

  it("cancelling an added sign-in returns to the previous account", async () => {
    const jar = new Jar();
    await jar.signIn("ann@a.test");
    await jar.run(accounts.beginAddAccount);
    await jar.run((q, r) => accounts.switchAccount(q, r, null));
    expect((await resolveSession(jar.cookies.get(SESSION_COOKIE)))?.userId).toBe(ann);
    expect(await jar.list()).toEqual(["ann@a.test*"]);
  });

  it("signing in again as a parked account replaces it instead of listing it twice", async () => {
    const jar = new Jar();
    await jar.signIn("ann@a.test");
    const oldAnn = jar.cookies.get(SESSION_COOKIE)!;
    await jar.run(accounts.beginAddAccount);
    await jar.signIn("ann@a.test");
    expect(await jar.list()).toEqual(["ann@a.test*"]);
    expect(await resolveSession(oldAnn)).toBeNull(); // the duplicate session was signed out
  });

  it("cancelling a sign-in that waits for two-factor keeps the parked accounts parked", async () => {
    const jar = new Jar();
    await jar.signIn("ann@a.test");
    await jar.run(accounts.beginAddAccount);
    jar.cookies.set(SESSION_COOKIE, "pending-sign-in-token-that-does-not-resolve");
    const { next } = await jar.run(accounts.signOutActive);
    expect(next).toBeNull();
    expect(jar.cookies.has(SESSION_COOKIE)).toBe(false);
    expect(await jar.list()).toEqual(["ann@a.test"]);
  });

  it("drops accounts whose session ended elsewhere, and refuses unknown accounts", async () => {
    const jar = new Jar();
    await jar.signIn("ann@a.test");
    await jar.run(accounts.beginAddAccount);
    await jar.signIn("bob@b.test");
    const { logout } = await import("@/server/auth/service");
    const parked = jar.cookies.get(accounts.ACCOUNTS_COOKIE)!;
    await logout(parked); // e.g. "sign out everywhere" from another device
    expect(await jar.list()).toEqual(["bob@b.test*"]);
    await expect(jar.run((q, r) => accounts.switchAccount(q, r, ann))).rejects.toThrow(/no longer signed in/);
    await expect(jar.run((q, r) => accounts.switchAccount(q, r, cy))).rejects.toThrow(/no longer signed in/);
  });

  it("listing accounts doesn't count as activity for the parked ones (idle timeouts still apply)", async () => {
    const { getDb, schema } = await import("@/server/db");
    const { hashToken } = await import("@/server/security/crypto");
    const { eq } = await import("drizzle-orm");
    const jar = new Jar();
    await jar.signIn("cy@c.test");
    const parked = jar.cookies.get(SESSION_COOKIE)!;
    await jar.run(accounts.beginAddAccount);
    await jar.signIn("bob@b.test");
    const old = new Date(Date.now() - 20 * 60_000);
    await getDb().update(schema.sessions).set({ lastSeenAt: old }).where(eq(schema.sessions.tokenHash, hashToken(parked)));
    expect(await jar.list()).toEqual(["bob@b.test*", "cy@c.test"]);
    const row = await getDb().query.sessions.findFirst({ where: eq(schema.sessions.tokenHash, hashToken(parked)) });
    expect(row!.lastSeenAt.getTime()).toBe(old.getTime());
  });

  it("ignores tampered cookie values", async () => {
    const jar = new Jar();
    await jar.signIn("bob@b.test");
    jar.cookies.set(accounts.ACCOUNTS_COOKIE, "not-a-real-session-token-xxxxxx.<script>");
    expect(await jar.list()).toEqual(["bob@b.test*"]);
    expect(jar.cookies.has(accounts.ACCOUNTS_COOKIE)).toBe(false);
  });

  it("limits how many accounts are signed in at once", async () => {
    for (const local of ["dee", "eve"]) await register({ orgName: local, domain: `${local}.test`, localPart: local, displayName: local, password: PW }, client);
    const full = new Jar();
    for (const e of ["ann@a.test", "bob@b.test", "cy@c.test", "dee@dee.test"]) { await full.signIn(e); await full.run(accounts.beginAddAccount); }
    await full.signIn("eve@eve.test");
    expect(await full.list()).toHaveLength(accounts.MAX_EXTRA + 1);
    await expect(full.run(accounts.beginAddAccount)).rejects.toThrow(/at most 5 accounts/);
  });

  it("signing out moves to the next account; sign out of all ends every session", async () => {
    const jar = new Jar();
    await jar.signIn("ann@a.test");
    const annToken = jar.cookies.get(SESSION_COOKIE)!;
    await jar.run(accounts.beginAddAccount);
    await jar.signIn("bob@b.test");
    const bobToken = jar.cookies.get(SESSION_COOKIE)!;
    const { next } = await jar.run(accounts.signOutActive);
    expect(next?.userId).toBe(ann);
    expect(await resolveSession(bobToken)).toBeNull();
    expect(await jar.list()).toEqual(["ann@a.test*"]);

    await jar.run(accounts.beginAddAccount);
    await jar.signIn("bob@b.test");
    const bob2 = jar.cookies.get(SESSION_COOKIE)!;
    await jar.run(accounts.signOutAll);
    expect(await resolveSession(annToken)).toBeNull();
    expect(await resolveSession(bob2)).toBeNull();
    expect(jar.cookies.size).toBe(0);
    expect(bob).toBeTruthy();
  });
});
