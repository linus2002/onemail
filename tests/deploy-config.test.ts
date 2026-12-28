import "./helpers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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

describe("docker-compose.yml passes every setting the code reads", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const compose = readFileSync(path.join(root, "docker-compose.yml"), "utf8");
  /** Set by the image (Dockerfile ENV) or by tooling, never by an operator: STORAGE_LOCAL_DIR / BACKUP_DIR / PORT point at the mounted volumes and the exposed port. */
  const NOT_FOR_COMPOSE = new Set(["VITEST", "NEXT_PHASE", "NEXT_RUNTIME", "DEV_PG_PORT", "PORT", "STORAGE_LOCAL_DIR", "BACKUP_DIR", "STORAGE_DRIVER", "TEST_DATABASE_URL", "BISHNOI_ROLE_FILE"]);

  function namesReadByCode(): Set<string> {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = path.join(d, n);
        if (statSync(p).isDirectory()) { if (n !== "node_modules") walk(p); } else if (/\.(ts|tsx|mjs|js|sh)$/.test(n)) files.push(p);
      }
    };
    for (const d of ["src", "services", "scripts", "docker"]) walk(path.join(root, d));
    const names = new Set<string>();
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const m of text.matchAll(/process\.env\.([A-Z_][A-Z0-9_]*)|process\.env\[["']([A-Z_][A-Z0-9_]*)["']\]|numEnv\(["']([A-Z_][A-Z0-9_]*)["']/g)) names.add((m[1] ?? m[2] ?? m[3])!);
      if (f.endsWith(".sh")) for (const m of text.matchAll(/\$\{([A-Z_][A-Z0-9_]*)/g)) names.add(m[1]!);
    }
    // The validated settings (env.ts schema) are read through env(), not process.env.X.
    const envTs = readFileSync(path.join(root, "src/server/env.ts"), "utf8");
    for (const m of envTs.matchAll(/^\s+([A-Z_][A-Z0-9_]*): (?:z\.|bool)/gm)) names.add(m[1]!);
    return names;
  }

  it("lists each variable (or allowlists it as image- or test-only)", () => {
    const keys = new Set([...compose.matchAll(/^\s+([A-Z_][A-Z0-9_]*):/gm)].map((m) => m[1]!));
    const names = namesReadByCode();
    expect(names.size).toBeGreaterThan(50);
    for (const n of ["MAIL_ALLOW_PLAINTEXT", "ALLOW_UNVERIFIED_SENDING", "ALLOW_PRIVATE_MX", "DAV_TLS_KEY", "BIND_HOST", "MERGE_SEND_GAP_MS"]) expect(names).toContain(n);
    const missing = [...names].filter((n) => !keys.has(n) && !NOT_FOR_COMPOSE.has(n)).sort();
    expect(missing).toEqual([]);
  });

  it("no mapping lists a key twice (compose refuses duplicate keys)", () => {
    // Keys at the same indentation inside one block: a new block starts at any line indented less.
    const lines = compose.split(/\r?\n/);
    const stack: { indent: number; keys: Set<string> }[] = [];
    const dupes: string[] = [];
    for (const line of lines) {
      const m = /^( *)([A-Za-z_][\w.-]*|"[^"]+"|<<):(\s|$)/.exec(line);
      if (!m || /^\s*#/.test(line)) continue;
      const indent = m[1]!.length;
      while (stack.length && stack[stack.length - 1]!.indent > indent) stack.pop();
      let top = stack[stack.length - 1];
      if (!top || top.indent < indent) { top = { indent, keys: new Set() }; stack.push(top); }
      if (m[2] !== "<<" && top.keys.has(m[2]!)) dupes.push(m[2]!);
      top.keys.add(m[2]!);
    }
    expect(dupes).toEqual([]);
  });

  it("requires the database password, and tags the image per compose project", () => {
    expect(compose).toMatch(/^\s+POSTGRES_PASSWORD: "\$\{SERVICE_PASSWORD_POSTGRES:\?[^}]+\}"$/m);
    // Coolify generates SERVICE_PASSWORD_* when it finds a plain reference to it.
    expect(compose).toContain(":${SERVICE_PASSWORD_POSTGRES}@postgres:5432/");
    const images = [...compose.matchAll(/^\s+image: (bishnoi-mail:.*)$/gm)].map((m) => m[1]);
    expect(images).toHaveLength(2);
    for (const i of images) expect(i).toBe("bishnoi-mail:${IMAGE_TAG:-${COMPOSE_PROJECT_NAME:-latest}}");
  });
});

describe("numEnv: numeric settings where 0 is a value", () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  });

  it("unset or empty: the default; 0 and other numbers as given; junk or below min: the default with a warning", async () => {
    const { numEnv } = await import("@/server/env");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      delete process.env.RM_TEST_NUM;
      expect(numEnv("RM_TEST_NUM", 2000)).toBe(2000);
      process.env.RM_TEST_NUM = "";
      expect(numEnv("RM_TEST_NUM", 2000)).toBe(2000);
      process.env.RM_TEST_NUM = "0";
      expect(numEnv("RM_TEST_NUM", 2000, { min: 0 })).toBe(0);
      process.env.RM_TEST_NUM = " 1.5 ";
      expect(numEnv("RM_TEST_NUM", 2000)).toBe(1.5);
      expect(warn).not.toHaveBeenCalled();
      process.env.RM_TEST_NUM = "abc";
      expect(numEnv("RM_TEST_NUM", 2000)).toBe(2000);
      expect(warn).toHaveBeenCalledOnce();
      process.env.RM_TEST_NUM_MIN = "0";
      expect(numEnv("RM_TEST_NUM_MIN", 30, { min: 1 })).toBe(30);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally { warn.mockRestore(); }
  });

  it("MERGE_SEND_GAP_MS, WORKER_SHUTDOWN_SECONDS, DB_CONNECT_TIMEOUT_MS... go through it, and job time limits never reach 0", async () => {
    const root = path.resolve(import.meta.dirname, "..");
    const read = (f: string) => readFileSync(path.join(root, f), "utf8");
    expect(read("src/server/mail/mail-merge.ts")).toContain('numEnv("MERGE_SEND_GAP_MS", 2000');
    expect(read("services/worker/index.ts")).toContain('numEnv("WORKER_SHUTDOWN_SECONDS", 30');
    expect(read("src/server/db/index.ts")).toContain('numEnv("DB_CONNECT_TIMEOUT_MS", 15_000');
    expect(read("src/server/mail/delivery.ts")).toContain('numEnv("SMTP_SOCKET_TIMEOUT_MS", 180_000');
    expect(read("src/server/platform/blob-gc.ts")).toContain('numEnv("BLOB_GC_GRACE_HOURS", 24');
    // Tenth audit: 0 would mean "no timeout" / "collect new files at once": refused (the default is used).
    expect(read("src/server/db/index.ts")).toContain('numEnv("DB_CONNECT_TIMEOUT_MS", 15_000, { min: 1000 })');
    expect(read("src/server/mail/delivery.ts")).toContain('numEnv("SMTP_SOCKET_TIMEOUT_MS", 180_000, { min: 1000 })');
    expect(read("src/server/platform/blob-gc.ts")).toContain('numEnv("BLOB_GC_GRACE_HOURS", 24, { min: 1 })');
    expect(read("services/smtp-inbound/index.ts")).toContain('numEnv("SMTP_MAX_CLIENTS_PER_IP", 20, { min: 1 })');
    const { jobTimeoutMs } = await import("@/server/platform/jobs");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      process.env.JOB_TIMEOUT_MINUTES = "0";
      expect(jobTimeoutMs("mail.deliver")).toBe(30 * 60_000);
      process.env.JOB_TIMEOUT_MINUTES = "5";
      expect(jobTimeoutMs("mail.deliver")).toBe(5 * 60_000);
      process.env.JOB_TIMEOUT_MINUTES = "0.002";
      expect(jobTimeoutMs("mail.deliver")).toBeCloseTo(120);
      process.env.LONG_JOB_TIMEOUT_HOURS = "";
      expect(jobTimeoutMs("backup.run")).toBe(6 * 3600_000);
    } finally { warn.mockRestore(); }
  });
});

describe("the container's role for the healthcheck (docker/entrypoint.sh)", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const script = readFileSync(path.join(root, "docker/entrypoint.sh"), "utf8");

  it("is written only for long-running services started as the container's command", () => {
    expect(script).toMatch(/web\|worker\|smtp\|mail-access\|dav\)\s*\n\s*if \[ "\$PPID" = 1 \] \|\| \[ "\$\$" = 1 \]; then echo "\$role" > "\$role_file"; fi/);
    expect(script).not.toMatch(/^if \[ "\$role" != create-org \]/m);
  });

  it("a one-off run (docker exec ... migrate / web) doesn't overwrite it", async () => {
    const { spawnSync } = await import("node:child_process");
    const dir = mkdtempSync(path.join(tmpdir(), "rm-role-"));
    const roleFile = path.join(dir, "role");
    writeFileSync(roleFile, "web\n");
    for (const role of ["migrate", "web", "worker"]) {
      // Not PID 1's child: as with docker exec. No DATABASE_URL, so it stops right after the role step.
      const r = spawnSync("sh", [path.join(root, "docker/entrypoint.sh"), role], { env: { PATH: process.env.PATH ?? "", BISHNOI_ROLE_FILE: roleFile } as unknown as NodeJS.ProcessEnv, encoding: "utf8" });
      if (r.error) return; // no POSIX shell on this machine
      expect(r.status).toBe(1);
      expect(readFileSync(roleFile, "utf8")).toBe("web\n");
    }
  });
});
