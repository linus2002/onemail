import { afterEach, describe, expect, it, vi } from "vitest";
import { SlidingWindow } from "@/server/platform/rate-limit";
import { guardProcess, isConnectionError } from "@/server/access/process-guard";

describe("SlidingWindow", () => {
  it("allows the limit inside the window, refuses without counting, and allows again once hits age out", () => {
    const w = new SlidingWindow(60_000);
    const t0 = 1_000_000;
    expect([1, 2, 3].map((i) => w.take("k", 3, t0 + i))).toEqual([true, true, true]);
    expect(w.take("k", 3, t0 + 10)).toBe(false);
    expect(w.take("k", 3, t0 + 20)).toBe(false);
    // The refused attempts weren't counted: as soon as the first three hits leave the window, there is room again.
    expect(w.take("k", 3, t0 + 60_002)).toBe(true);
    expect(w.take("other", 3, t0 + 10)).toBe(true); // keys are separate
  });

  it("a flood of new keys can't reset a chosen key's count", () => {
    const w = new SlidingWindow(60_000, 5);
    const t0 = 2_000_000;
    expect(w.take("victim", 2, t0)).toBe(true);
    expect(w.take("victim", 2, t0 + 1)).toBe(true);
    expect(w.take("victim", 2, t0 + 2)).toBe(false);
    for (let i = 0; i < 50; i++) w.take(`junk-${i}`, 2, t0 + 3 + i);
    expect(w.size).toBeLessThanOrEqual(6); // the table doesn't grow past its size (plus the shared overflow counter)
    expect(w.take("victim", 2, t0 + 100)).toBe(false); // still limited
  });

  it("new keys share an overflow counter while the table is full of live keys, and get their own once room frees", () => {
    const w = new SlidingWindow(1_000, 2);
    const t0 = 3_000_000;
    expect(w.take("a", 1, t0)).toBe(true);
    expect(w.take("b", 1, t0)).toBe(true);
    // Full: "c" and "d" count against one overflow counter with 10× the limit.
    let allowed = 0;
    for (let i = 0; i < 15; i++) if (w.take(i % 2 ? "c" : "d", 1, t0 + 1)) allowed++;
    expect(allowed).toBe(10);
    // After the window, "a" and "b" are pruned to make room, and "c" is tracked on its own again.
    expect(w.take("c", 1, t0 + 5_000)).toBe(true);
    expect(w.take("c", 1, t0 + 5_001)).toBe(false);
  });
});

describe("process guard", () => {
  afterEach(() => vi.restoreAllMocks());

  it("tells a client's socket and TLS errors from other failures", () => {
    expect(isConnectionError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    expect(isConnectionError(Object.assign(new Error("tls"), { code: "ERR_SSL_WRONG_VERSION_NUMBER" }))).toBe(true);
    expect(isConnectionError(Object.assign(new Error("tls"), { library: "SSL routines" }))).toBe(true);
    expect(isConnectionError(new Error("pool ended"))).toBe(false);
    expect(isConnectionError(null)).toBe(false);
    expect(isConnectionError("ECONNRESET")).toBe(false);
  });

  it("keeps running after a connection error, and exits on anything else (exceptions and rejections)", () => {
    const handlers: Record<string, (err: unknown) => void> = {};
    vi.spyOn(process, "on").mockImplementation(((event: string, fn: (err: unknown) => void) => { handlers[event] = fn; return process; }) as never);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    guardProcess("test");
    expect(Object.keys(handlers).sort()).toEqual(["uncaughtException", "unhandledRejection"]);

    handlers.uncaughtException!(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
    handlers.unhandledRejection!(Object.assign(new Error("pipe"), { code: "EPIPE" }));
    expect(exit).not.toHaveBeenCalled();

    handlers.uncaughtException!(new TypeError("x is undefined"));
    expect(exit).toHaveBeenCalledWith(1);
    exit.mockClear();
    handlers.unhandledRejection!(new Error("database pool ended"));
    expect(exit).toHaveBeenCalledWith(1);

    // Installing twice doesn't add a second set of handlers.
    const before = Object.keys(handlers).length;
    guardProcess("again");
    expect(Object.keys(handlers).length).toBe(before);
  });
});
