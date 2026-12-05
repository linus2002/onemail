import "./helpers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { dispatch, MAX_UPLOAD_BYTES } from "@/server/api/router";
import { clientIp, readBodyLimited } from "@/server/api/http";
import { login, register } from "@/server/auth/service";
import { authenticateClient } from "@/server/access/auth";
import { MAX_FAILURES_PER_ADDRESS_IP, MAX_FAILURES_PER_IP } from "@/server/auth/throttle";
import { listAccessibleMailboxes, requireMailbox } from "@/server/auth/authz";
import { sendMessage, type ComposeInput } from "@/server/mail/compose-service";
import { setTransport } from "@/server/mail/delivery";
import { getPool } from "@/server/db";

const PW = "a-very-strong-password";
const ORIGIN = "http://localhost:3000";
const client = (ip: string | null) => ({ ip, userAgent: "vitest" });

function withEnv(vars: Record<string, string | undefined>) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return () => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
}
let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; });

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  dispatch(new NextRequest(`${ORIGIN}/api/${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", origin: ORIGIN, ...headers } }), path.split("/"));

describe("client address (TRUST_PROXY)", () => {
  const h = (xff?: string) => new Headers(xff ? { "x-forwarded-for": xff } : {});
  it("ignores X-Forwarded-For unless a proxy is trusted", () => {
    expect(clientIp(h("6.6.6.6"), 0)).toBeNull();
    expect(clientIp(new Headers({ "x-real-ip": "6.6.6.6" }), 0)).toBeNull();
  });
  it("takes the entry the trusted proxies wrote, not the client's own", () => {
    expect(clientIp(h("6.6.6.6, 198.51.100.7"), 1)).toBe("198.51.100.7");
    expect(clientIp(h("6.6.6.6, 198.51.100.7, 10.0.0.2"), 2)).toBe("198.51.100.7");
    expect(clientIp(h("198.51.100.7"), 2)).toBeNull(); // fewer hops than proxies: not trustworthy
    expect(clientIp(h("not-an-ip"), 1)).toBeNull();
    expect(clientIp(h("[2001:db8::1]:443"), 1)).toBe("2001:db8::1");
    expect(clientIp(h("203.0.113.9:5555"), 1)).toBe("203.0.113.9");
  });
});

describe("upload size limits", () => {
  it("stops reading a body past the limit, whatever Content-Length says", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { pulled++; if (pulled > 1000) c.close(); else c.enqueue(new Uint8Array(64 * 1024)); },
    });
    const req = new Request("http://x/", { method: "PUT", body, duplex: "half" } as RequestInit);
    await expect(readBodyLimited(req, 256 * 1024)).rejects.toThrow(/too large/);
    expect(pulled).toBeLessThan(10);
    const declared = new Request("http://x/", { method: "PUT", body: "x", headers: { "content-length": String(MAX_UPLOAD_BYTES * 2) } });
    await expect(readBodyLimited(declared, MAX_UPLOAD_BYTES)).rejects.toThrow(/too large/);
    expect((await readBodyLimited(new Request("http://x/", { method: "PUT", body: "hello" }), 10)).toString()).toBe("hello");
  });
});

describe("public sign-up", () => {
  beforeAll(async () => { await resetDb(); });
  const input = (n: number) => ({ orgName: `Org ${n}`, domain: `signup${n}.test`, localPart: "ann", displayName: "Ann", password: PW });

  it("is refused when ALLOW_PUBLIC_SIGNUP is off, and off by default in production", async () => {
    restore = withEnv({ ALLOW_PUBLIC_SIGNUP: "false" });
    const res = await post("auth/register", input(1));
    expect(res.status).toBe(403);
    expect((await res.json()).error.message).toMatch(/Sign-up is turned off on this server/);
    restore();
    restore = withEnv({ ALLOW_PUBLIC_SIGNUP: undefined, NODE_ENV: "production" });
    expect((await post("auth/register", input(1))).status).toBe(403);
  });

  it("is limited per client address", async () => {
    restore = withEnv({ ALLOW_PUBLIC_SIGNUP: "true", TRUST_PROXY: "1" });
    const from = (ip: string) => ({ "x-forwarded-for": ip });
    for (let i = 0; i < 5; i++) expect((await post("auth/register", input(10 + i), from("198.51.100.20"))).status).toBe(200);
    const res = await post("auth/register", input(20), from("198.51.100.20"));
    expect(res.status).toBe(429);
    // A forged left-hand entry doesn't get around it; another real address does.
    expect((await post("auth/register", input(21), from("1.2.3.4, 198.51.100.20"))).status).toBe(429);
    expect((await post("auth/register", input(22), from("198.51.100.21"))).status).toBe(200);
  }, 120_000);
});

describe("sending from an unverified domain", () => {
  let mbCtx: Awaited<ReturnType<typeof requireMailbox>>;
  const sent: string[][] = [];
  const compose = (to: string): ComposeInput => ({
    from: mbCtx.address, to, cc: "", bcc: "", subject: "Hi", html: "<p>hello</p>", plainText: false, priority: "normal",
    requestReadReceipt: false, attachmentIds: [], saveAsTemplate: false,
  });
  beforeAll(async () => {
    await resetDb();
    setTransport({ async send(_raw, env) { sent.push(env.to); return { accepted: env.to, rejected: [] }; } });
    const r = await register({ orgName: "Fresh", domain: "fresh.test", localPart: "ann", displayName: "Ann", password: PW }, client("127.0.0.1"));
    mbCtx = await requireMailbox(r.user.id, (await listAccessibleMailboxes(r.user.id))[0]!.id, "send");
  });

  it("refuses outside recipients until the domain is verified, and allows the organization's own", async () => {
    restore = withEnv({ ALLOW_UNVERIFIED_SENDING: "false" });
    await expect(sendMessage(mbCtx, compose("someone@outside.example"), { undoSeconds: 0 })).rejects.toThrow(/Verify fresh\.test in Admin console → Domains before sending to outside addresses/);
    await expect(sendMessage(mbCtx, compose("ann@fresh.test"), { undoSeconds: 0 })).resolves.toBeTruthy();
    await getPool().query("update domains set verified_at = now() where name = 'fresh.test'");
    await expect(sendMessage(mbCtx, compose("someone@outside.example"), { undoSeconds: 0 })).resolves.toBeTruthy();
  });
});

describe("sign-in throttling", () => {
  const ATTACKER = "203.0.113.66", OWNER = "198.51.100.5";
  beforeAll(async () => {
    await resetDb();
    await register({ orgName: "Locks", domain: "locks.test", localPart: "ann", displayName: "Ann", password: PW }, client(OWNER));
    await register({ orgName: "Locks2", domain: "locks2.test", localPart: "ben", displayName: "Ben", password: PW }, client(OWNER));
  });

  it("parallel guesses can't exceed the limit", async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => login("ann@locks.test", "wrong-password", client(ATTACKER))));
    const tooMany = results.filter((r) => r.status === "rejected" && /Too many/.test(String(r.reason))).length;
    expect(20 - tooMany).toBeLessThanOrEqual(MAX_FAILURES_PER_ADDRESS_IP);
    await expect(login("ann@locks.test", PW, client(ATTACKER))).rejects.toThrow(/Too many/);
    const { rows } = await getPool().query("select count(*)::int as n from login_events where email = 'ann@locks.test' and not success");
    expect(rows[0].n).toBeLessThanOrEqual(MAX_FAILURES_PER_ADDRESS_IP);
  }, 120_000);

  it("an attacker locking an address from one place doesn't lock its owner out elsewhere", async () => {
    expect((await login("ann@locks.test", PW, client(OWNER))).status).toBe("ok");
  });

  it("mail apps have their own counter", async () => {
    await getPool().query("delete from login_events");
    for (let i = 0; i < MAX_FAILURES_PER_ADDRESS_IP; i++) await authenticateClient("ann@locks.test", "wrong-password", "imap", OWNER).catch(() => undefined);
    await expect(authenticateClient("ann@locks.test", PW, "imap", OWNER)).rejects.toThrow(/Too many/);
    expect((await login("ann@locks.test", PW, client(OWNER))).status).toBe("ok");
    const { rows } = await getPool().query("select distinct channel from login_events where not success");
    expect(rows.map((r) => r.channel)).toEqual(["mail"]);
  }, 120_000);

  it("limits failures from one address across many accounts", async () => {
    await getPool().query("delete from login_events");
    // Spread over many (unknown) addresses so no per-account limit applies.
    for (let i = 0; i < MAX_FAILURES_PER_IP; i++) await login(`nobody${i}@locks.test`, "wrong-password", client(ATTACKER)).catch(() => undefined);
    await expect(login("ben@locks2.test", PW, client(ATTACKER))).rejects.toThrow(/Too many/);
    expect((await login("ben@locks2.test", PW, client(OWNER))).status).toBe("ok");
  }, 300_000);
});
