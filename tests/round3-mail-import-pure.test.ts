import { describe, expect, it } from "vitest";
import { DrizzleQueryError } from "drizzle-orm";
import { importFailureKind, importGivenUp, importOutage, MAX_MESSAGE_ATTEMPTS, MAX_UNCOUNTED_ATTEMPTS, nextImportFailure } from "@/server/mail/ingest";

// No database: these paths decide without probing.
describe("import failure bookkeeping", () => {
  it("tallies counted and uncounted failures separately", () => {
    let f = nextImportFailure(null, "uncounted");
    expect(f).toEqual({ count: 0, tries: 1 });
    f = nextImportFailure(f, "counted");
    expect(f).toEqual({ count: 1, tries: 1 });
    expect(nextImportFailure(null, "counted")).toEqual({ count: 1, tries: 0 });
  });

  it("gives up after either cap", () => {
    expect(importGivenUp(undefined)).toBe(false);
    expect(importGivenUp({})).toBe(false);
    expect(importGivenUp({ count: MAX_MESSAGE_ATTEMPTS - 1, tries: MAX_UNCOUNTED_ATTEMPTS - 1 })).toBe(false);
    expect(importGivenUp({ count: MAX_MESSAGE_ATTEMPTS })).toBe(true);
    expect(importGivenUp({ tries: MAX_UNCOUNTED_ATTEMPTS })).toBe(true);
    expect(MAX_UNCOUNTED_ATTEMPTS).toBeGreaterThan(MAX_MESSAGE_ATTEMPTS);
  });

  it("never counts a full disk or running out of file handles against the message", async () => {
    const enospc = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    const emfile = Object.assign(new Error("EMFILE: too many open files, open"), { code: "EMFILE" });
    expect(await importFailureKind(enospc)).toBeNull();
    expect(await importFailureKind(new Error("outer", { cause: emfile }))).toBeNull();
    expect(await importOutage(enospc)).toBe(true);
    // The message's own text in a drizzle wrapper's parameters doesn't decide it.
    const wrapped = new DrizzleQueryError("insert into messages ...", ["ENOSPC in the subject"], Object.assign(new Error("value too long"), { code: "22001" }));
    expect(await importOutage(wrapped)).toBe(false);
  });
});
