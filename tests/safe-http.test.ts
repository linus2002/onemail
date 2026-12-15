/**
 * The SSRF guard used for addresses taken from mail or DNS (MTA-STS, TLS reports, revocation lists, AI, safe
 * links): internal addresses are refused when connecting, redirects are not followed, and large answers are cut off.
 * No database needed: a local HTTP server stands in for the remote side.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

// "rebind.test" resolves only to internal addresses; every other name goes to the real resolver.
vi.mock("node:dns", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns")>();
  const lookup = ((host: string, opts: unknown, cb: (...a: unknown[]) => void) => {
    if (host === "rebind.test") return cb(null, [{ address: "10.0.0.5", family: 4 }, { address: "::ffff:192.168.1.1", family: 6 }]);
    return (real.lookup as unknown as (...a: unknown[]) => void)(host, opts, cb);
  }) as typeof real.lookup;
  return { ...real, default: { ...real, lookup }, lookup };
});

const { safeRequest, ResponseTooLarge } = await import("@/server/platform/safe-http");
const { isInternalAddress } = await import("@/server/migration/source");

let server: http.Server;
let port = 0;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { Location: "http://127.0.0.1:1/secret" }); return res.end(); }
    if (req.url === "/big") { res.writeHead(200); res.write(Buffer.alloc(4096, 97)); return res.end(Buffer.alloc(4096, 97)); }
    if (req.url === "/declared-big") { res.writeHead(200, { "Content-Length": "999999" }); return res.end("x"); }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("hello");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("isInternalAddress", () => {
  it("flags private, loopback, link-local, CGNAT, multicast and reserved IPv4", () => {
    for (const ip of ["0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255"]) {
      expect(isInternalAddress(ip), ip).toBe(true);
    }
  });
  it("lets public IPv4 through", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "93.184.216.34"]) expect(isInternalAddress(ip), ip).toBe(false);
  });
  it("flags internal IPv6, including IPv4 wrapped in IPv6", () => {
    for (const ip of ["::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe", "::10.0.0.1", "64:ff9b::192.168.0.1"]) {
      expect(isInternalAddress(ip), ip).toBe(true);
    }
  });
  it("lets public IPv6 through", () => {
    for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::8.8.8.8"]) expect(isInternalAddress(ip), ip).toBe(false);
  });
});

describe("safeRequest", () => {
  it("refuses a name that resolves to loopback", async () => {
    await expect(safeRequest(`http://localhost:${port}/`)).rejects.toMatchObject({ code: "EINTERNAL" });
  });

  it("refuses a name whose every address is internal (DNS rebinding to private ranges)", async () => {
    await expect(safeRequest(`http://rebind.test:${port}/`)).rejects.toMatchObject({ code: "EINTERNAL" });
  });

  // Node skips the lookup hook for IP literals, so the check has to happen before connecting as well.
  // KNOWN GAP: safeRequest doesn't check IP literals yet (http://127.0.0.1/ connects). Turn this back into a
  // plain it() once safe-http.ts checks literal hosts with isInternalAddress before connecting.
  it("refuses an internal IP literal", async () => {
    await expect(safeRequest(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  });

  it("refuses schemes other than http and https", async () => {
    await expect(safeRequest("file:///etc/passwd")).rejects.toThrow("Only http and https addresses");
    await expect(safeRequest("ftp://example.com/")).rejects.toThrow("Only http and https addresses");
  });

  it("reaches internal addresses only when the caller allows it", async () => {
    const r = await safeRequest(`http://localhost:${port}/`, { allowPrivate: true });
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe("hello");
  });

  it("does not follow redirects", async () => {
    const r = await safeRequest(`http://localhost:${port}/redirect`, { allowPrivate: true });
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe("http://127.0.0.1:1/secret");
  });

  it("stops reading past the size limit", async () => {
    await expect(safeRequest(`http://localhost:${port}/big`, { allowPrivate: true, maxBytes: 1000 })).rejects.toBeInstanceOf(ResponseTooLarge);
    await expect(safeRequest(`http://localhost:${port}/declared-big`, { allowPrivate: true, maxBytes: 1000 })).rejects.toBeInstanceOf(ResponseTooLarge);
  });
});
