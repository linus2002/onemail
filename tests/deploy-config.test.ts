import "./helpers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resetDb } from "./helpers";
import { wellKnownDavRedirect } from "@/server/dav/well-known";
import { loadTlsFiles } from "@/server/access/tls-files";

describe("/.well-known/caldav and carddav (read per request, not at build time)", () => {
  it("redirects with 307 to DAV_PUBLIC_URL", () => {
    for (const p of ["/.well-known/caldav", "/.well-known/carddav", "/.well-known/caldav/"]) {
      const r = wellKnownDavRedirect(p, "https://dav.example.com/dav/");
      expect(r?.status).toBe(307);
      expect(r?.headers.get("location")).toBe("https://dav.example.com/dav/");
    }
  });
  it("leaves the path alone when DAV_PUBLIC_URL is unset, blank or not a web address", () => {
    for (const v of [undefined, "", "  ", "not a url", "ftp://dav.example.com/"]) expect(wellKnownDavRedirect("/.well-known/caldav", v)).toBeNull();
  });
  it("only answers the two discovery paths", () => {
    expect(wellKnownDavRedirect("/.well-known/jmap", "https://dav.example.com/dav/")).toBeNull();
    expect(wellKnownDavRedirect("/.well-known/caldavx", "https://dav.example.com/dav/")).toBeNull();
  });
  it("the proxy reads DAV_PUBLIC_URL at request time", async () => {
    const { proxy } = await import("@/proxy");
    const { NextRequest } = await import("next/server");
    const req = () => new NextRequest("https://mail.example.com/.well-known/carddav", { method: "PROPFIND" });
    const before = process.env.DAV_PUBLIC_URL;
    try {
      delete process.env.DAV_PUBLIC_URL;
      expect(proxy(req()).headers.get("location")).toBeNull();
      process.env.DAV_PUBLIC_URL = "https://dav.example.org/dav/";
      const r = proxy(req());
      expect(r.status).toBe(307);
      expect(r.headers.get("location")).toBe("https://dav.example.org/dav/");
    } finally {
      if (before === undefined) delete process.env.DAV_PUBLIC_URL; else process.env.DAV_PUBLIC_URL = before;
    }
  });
});

describe("TLS files", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rm-tls-"));
  writeFileSync(path.join(dir, "key.pem"), "KEY");
  writeFileSync(path.join(dir, "cert.pem"), "CERT");

  it("no paths: no TLS, nothing logged", () => {
    const log = vi.fn();
    expect(loadTlsFiles("smtp", undefined, undefined, log)).toBeNull();
    expect(loadTlsFiles("smtp", "", path.join(dir, "cert.pem"), log)).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });
  it("reads both files", () => {
    const t = loadTlsFiles("smtp", path.join(dir, "key.pem"), path.join(dir, "cert.pem"));
    expect(t?.key.toString()).toBe("KEY");
    expect(t?.cert.toString()).toBe("CERT");
  });
  it("an unreadable file logs an error and continues without TLS instead of throwing", () => {
    const log = vi.fn();
    expect(loadTlsFiles("mail-access", path.join(dir, "missing.pem"), path.join(dir, "cert.pem"), log)).toBeNull();
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toMatch(/\[mail-access\] ERROR: .*file not found.*WITHOUT TLS/);
  });
});

describe("env(): an empty value means unset", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    vi.resetModules();
  });

  it("VAR= falls back to the default; empty NODE_ENV means development", async () => {
    Object.assign(process.env, { SMTP_RELAY_PORT: "", SMTP_RELAY_SECURE: "", OUTBOUND_MODE: "", SMTP_HOSTNAME: "", TRUST_PROXY: "", NODE_ENV: "", APP_ORIGIN: "" });
    vi.resetModules();
    const { env, trustProxyHops, outboundUnconfigured } = await import("@/server/env");
    const e = env();
    expect(e.SMTP_RELAY_PORT).toBe(587);
    expect(e.SMTP_RELAY_SECURE).toBe(false);
    expect(e.OUTBOUND_MODE).toBe("relay");
    expect(e.SMTP_HOSTNAME).toBe("mx.localhost");
    expect(e.NODE_ENV).toBe("development");
    expect(e.APP_ORIGIN).toBe("http://localhost:3000");
    expect(trustProxyHops()).toBe(0);
    process.env.SMTP_RELAY_HOST = "";
    expect(outboundUnconfigured()).toBe(true);
  });
});

describe("GET /api/health", () => {
  afterEach(() => {
    vi.doUnmock("@/server/db");
    vi.resetModules();
  });

  it("200 when the database answers", async () => {
    vi.resetModules();
    const { GET } = await import("@/app/api/health/route");
    const r = await GET();
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it("503 when the database fails, and no timer is left behind", async () => {
    vi.resetModules();
    vi.doMock("@/server/db", () => ({ getPool: () => ({ query: () => Promise.reject(new Error("connection refused")) }) }));
    const clear = vi.spyOn(globalThis, "clearTimeout");
    const { GET } = await import("@/app/api/health/route");
    const r = await GET();
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ ok: false, error: "database unavailable" });
    expect(clear).toHaveBeenCalled();
    clear.mockRestore();
  });

  it("503 when the database doesn't answer in time", async () => {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      vi.doMock("@/server/db", () => ({ getPool: () => ({ query: () => new Promise(() => undefined) }) }));
      const { GET } = await import("@/app/api/health/route");
      const pending = GET();
      await vi.advanceTimersByTimeAsync(3500);
      expect((await pending).status).toBe(503);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("create-org (first organization from the command line)", () => {
  beforeAll(async () => { await resetDb(); });

  it("reads its settings from the environment", async () => {
    const { firstOrgInputFromEnv } = await import("@/server/admin/first-org");
    expect(firstOrgInputFromEnv({ ORG_NAME: "Acme", ORG_DOMAIN: "acme.test", ADMIN_PASSWORD: "pw", ADMIN_LOCAL_PART: "" }))
      .toEqual({ orgName: "Acme", domain: "acme.test", localPart: "admin", displayName: "Administrator", password: "pw" });
  });

  it("validates, creates the first organization once, then refuses", async () => {
    const { createFirstOrganization } = await import("@/server/admin/first-org");
    await expect(createFirstOrganization({ orgName: "Acme", domain: "not a domain", localPart: "admin", displayName: "Admin", password: "a-very-strong-password" })).rejects.toThrow();
    const r = await createFirstOrganization({ orgName: "Acme", domain: "acme.test", localPart: "admin", displayName: "Admin", password: "a-very-strong-password" });
    expect(r.email).toBe("admin@acme.test");
    await expect(createFirstOrganization({ orgName: "Other", domain: "other.test", localPart: "admin", displayName: "Admin", password: "a-very-strong-password" }))
      .rejects.toThrow(/already exists/);
    const more = await createFirstOrganization({ orgName: "Other", domain: "other.test", localPart: "admin", displayName: "Admin", password: "a-very-strong-password" }, { allowMore: true });
    expect(more.email).toBe("admin@other.test");
  });
});
