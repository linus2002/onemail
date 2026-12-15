import { describe, expect, it } from "vitest";
import { parseCommand } from "@/server/access/imap";
import { recurrenceFromData } from "@/server/access/eas/items";
import { el } from "@/server/access/eas/wbxml";
import { expand, overrideUid, parseRRule, seriesOfOverride } from "@/server/apps/recurrence";
import { isConnectionError } from "@/server/access/process-guard";

describe("IMAP literals (round 5)", () => {
  it("waits for the closing CRLF of a large APPEND instead of calling the line too long", () => {
    const body = Buffer.alloc(200 * 1024, 0x61);
    const head = Buffer.from(`a1 APPEND INBOX {${body.length}}\r\n`, "latin1");
    // The literal ends exactly at the end of what has arrived so far.
    const partial = parseCommand(Buffer.concat([head, body]), 1024 * 1024);
    expect("toks" in partial).toBe(false);
    const whole = parseCommand(Buffer.concat([head, body, Buffer.from("\r\n")]), 1024 * 1024);
    expect("toks" in whole && whole.toks.length).toBe(4);
  });

  it("still refuses an overlong line after the literal", () => {
    const head = Buffer.from("a1 APPEND INBOX {3}\r\nabc ", "latin1");
    expect(() => parseCommand(Buffer.concat([head, Buffer.alloc(70 * 1024, 0x61)]), 1024)).toThrow(/Line too long/);
  });
});

describe("week starts (round 5)", () => {
  it("a phone's 'every 2 weeks on one day' keeps Sunday weeks", () => {
    const rule = recurrenceFromData(el("Calendar:Recurrence", [el("Calendar:Type", 1), el("Calendar:Interval", 2), el("Calendar:DayOfWeek", 1)]));
    expect(rule).toBe("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU;WKST=SU");
  });

  it("one day starting on another weekday depends on the week start", () => {
    const start = new Date("2026-12-16T10:00:00Z"); // a Wednesday
    const from = start, to = new Date("2027-01-20T00:00:00Z");
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const sunday = expand(start, parseRRule("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU;WKST=SU"), from, to).map(day);
    const monday = expand(start, parseRRule("FREQ=WEEKLY;INTERVAL=2;BYDAY=SU"), from, to).map(day);
    expect(sunday).not.toEqual(monday);
    expect(sunday).toContain("2026-12-27");
    expect(monday).toContain("2026-12-20");
  });
});

describe("changed-date UIDs (round 5)", () => {
  it("recognises only Relaymail's exact override UIDs", () => {
    const uid = overrideUid("abc@device", new Date("2027-07-12T09:00:00Z"));
    expect(seriesOfOverride(uid)).toBe("abc@device");
    expect(seriesOfOverride("abc@device#not-a-date")).toBeNull();
    expect(seriesOfOverride("abc@device")).toBeNull();
    expect(seriesOfOverride("a#b#2027-07-12T09:00:00.000Z")).toBe("a#b");
  });
});

describe("process guard (round 5)", () => {
  it("tells one connection's failure from the process's own", () => {
    expect(isConnectionError(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(true);
    expect(isConnectionError(new Error("pool ended"))).toBe(false);
  });
});
