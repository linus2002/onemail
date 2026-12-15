import "./helpers";
import { describe, expect, it } from "vitest";
import net from "node:net";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createPop3Server } from "@/server/access/pop3";
import { isConnectionError } from "@/server/access/process-guard";
import { acceptedRRule, expand, formatRRule, parseRRule, safeRRule } from "@/server/apps/recurrence";
import { buildItip, fold, parseIcs } from "@/server/apps/formats";
import { freeBusyView } from "@/server/apps/routes";
import { readCalendarObject } from "@/server/dav/ical";
import { recurrenceFromData } from "@/server/access/eas/items";
import { el } from "@/server/access/eas/wbxml";
import { parseQuery } from "@/server/access/eas/server";
import { renderPostHtml } from "@/server/apps/streams";

const days = (ds: Date[]) => ds.map((d) => d.toISOString().slice(0, 10));

describe("POP3 STLS", () => {
  it("survives a client that sends junk instead of a TLS handshake", async () => {
    const fx = (f: string) => readFileSync(path.join(__dirname, "fixtures", f));
    const server = createPop3Server({ tls: { key: fx("saml-idp.key"), cert: fx("saml-idp.crt") } });
    const port = await new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as net.AddressInfo).port)));
    try {
      const sock = net.connect(port, "127.0.0.1");
      let got = "";
      sock.on("data", (d) => { got += d.toString("latin1"); });
      // Waits for the server's words rather than a fixed time (a busy test machine can take longer than 100 ms).
      const seen = async (text: string) => { for (let i = 0; i < 100 && !got.includes(text); i++) await new Promise((r) => setTimeout(r, 50)); };
      await seen("POP3 ready");
      sock.write("STLS\r\n");
      await seen("+OK Begin TLS");
      expect(got).toContain("+OK Begin TLS");
      sock.write("hello this is not TLS\r\n");
      await new Promise<void>((r) => { sock.on("close", () => r()); sock.on("error", () => r()); setTimeout(r, 1000); });
      sock.destroy();
      // Still serving: a new connection gets a greeting.
      const again = net.connect(port, "127.0.0.1");
      const greeting = await new Promise<string>((r) => again.once("data", (d) => r(d.toString("latin1"))));
      expect(greeting).toMatch(/^\+OK/);
      again.destroy();
    } finally {
      server.close();
    }
  });

  it("tells connection errors from the process's own", () => {
    expect(isConnectionError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    expect(isConnectionError(Object.assign(new Error("x"), { code: "ERR_SSL_WRONG_VERSION_NUMBER" }))).toBe(true);
    expect(isConnectionError(new TypeError("cannot read properties of undefined"))).toBe(false);
  });
});

describe("repeat rules", () => {
  it("an unreadable rule is no rule, never a thrown error", () => {
    expect(safeRRule("FREQ=HOURLY")).toBeNull();
    expect(safeRRule("FREQ=WEEKLY;UNTIL=garbage")).toBeNull();
    expect(acceptedRRule("FREQ=HOURLY")).toBeNull();
    expect(acceptedRRule("FREQ=WEEKLY;BYDAY=MO")).toBe("FREQ=WEEKLY;BYDAY=MO");
  });

  it("an invitation's RRULE we can't read is dropped when the file is read", () => {
    const text = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x1", "DTSTART:20260105T090000Z", "DTEND:20260105T100000Z", "RRULE:FREQ=HOURLY", "SUMMARY:Bad", "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    expect(parseIcs(text)[0]!.rrule).toBeNull();
  });

  it("WKST: weeks start on Monday unless the rule says otherwise (RFC 5545)", () => {
    const start = new Date("2026-01-05T09:00:00Z"); // a Monday
    const from = new Date(start.getTime() - 1);
    const to = new Date("2026-02-02T00:00:00Z");
    const monday = expand(start, parseRRule("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU"), from, to);
    expect(days(monday)).toEqual(["2026-01-05", "2026-01-11", "2026-01-19", "2026-01-25"]);
    const sunday = expand(start, parseRRule("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=SU"), from, to);
    expect(days(sunday)).toEqual(["2026-01-05", "2026-01-18", "2026-01-19", "2026-02-01"]);
    expect(formatRRule(parseRRule("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,SU;WKST=SU"))).toContain("WKST=SU");
  });

  it("an UNTIL without Z is read on the event's own clock", () => {
    const start = new Date("2026-12-03T14:00:00Z"); // 09:00 in New York, a Thursday
    const to = new Date("2027-01-10T00:00:00Z");
    const floating = expand(start, parseRRule("FREQ=WEEKLY;UNTIL=20261231T090000"), new Date(start.getTime() - 1), to, 0, [], 100, "America/New_York");
    expect(days(floating).at(-1)).toBe("2026-12-31");
    const date = expand(start, parseRRule("FREQ=WEEKLY;UNTIL=20261231"), start, to, 0, [], 100, "America/New_York");
    expect(days(date).at(-1)).toBe("2026-12-31");
    const utc = expand(start, parseRRule("FREQ=WEEKLY;UNTIL=20261231T090000Z"), start, to, 0, [], 100, "America/New_York");
    expect(days(utc).at(-1)).toBe("2026-12-24");
  });

  it("phones' every-n-weeks rules keep ActiveSync's Sunday weeks", () => {
    const rec = el("Calendar:Recurrence", [el("Calendar:Type", 1), el("Calendar:Interval", 2), el("Calendar:DayOfWeek", 1 | 2)]);
    expect(recurrenceFromData(rec)).toContain("WKST=SU");
  });
});

describe("invitations and calendar files", () => {
  it("keeps every r in guests' names", () => {
    const ics = buildItip("REQUEST", {
      uid: "u1", title: "T", description: "", location: "", startsAt: new Date("2026-01-05T09:00:00Z"), endsAt: new Date("2026-01-05T10:00:00Z"),
      allDay: false, rrule: null, recurrenceId: null, exdates: [], timeZone: "UTC", sequence: 0,
      organizer: { email: "a@x.com", name: "Peter Parker" }, attendees: [{ email: "b@x.com", name: "Ann\r\nX:evil", partstat: "NEEDS-ACTION" }],
    });
    expect(ics).toContain('CN="Peter Parker"');
    expect(ics).toContain('CN="AnnXevil"');
  });

  it("folds long lines without splitting emoji", () => {
    const line = `SUMMARY:${"🎉".repeat(40)}`;
    const folded = fold(line);
    expect(folded).not.toContain("�");
    for (const l of folded.split("\r\n")) expect(Buffer.byteLength(l)).toBeLessThanOrEqual(75);
    expect(folded.split("\r\n").map((l, i) => (i ? l.slice(1) : l)).join("")).toBe(line);
  });
});

describe("free/busy sharing", () => {
  it("shows when, and nothing else", () => {
    const row = {
      id: "e1", calendarId: "c1", uid: "secret-uid", title: "Board meeting", description: "Layoffs", location: "Room 1", startsAt: new Date(), endsAt: new Date(),
      allDay: false, timezone: "UTC", rrule: "FREQ=DAILY", exdates: [], reminderMinutes: 10, showAs: "busy", attendees: [{ email: "x@y.com", status: "accepted" as const }],
      organizer: "boss@x.com", sequence: 3, proposals: [{ email: "z@y.com", startsAt: "", endsAt: "", receivedAt: "", comment: "hi" }],
      davName: "x.ics", davRaw: "BEGIN:VCALENDAR\r\nSUMMARY:Board meeting", davRawVersion: 1, davVersion: 1, createdAt: new Date(), updatedAt: new Date(),
    };
    const v = freeBusyView(row as unknown as Parameters<typeof freeBusyView>[0]);
    const text = JSON.stringify(v);
    for (const secret of ["Board meeting", "Layoffs", "Room 1", "secret-uid", "x@y.com", "z@y.com", "boss@x.com", "BEGIN:VCALENDAR"]) expect(text).not.toContain(secret);
    expect(v.title).toBe("Busy");
  });
});

describe("CalDAV", () => {
  it("reads a moved single occurrence as its own date", () => {
    const text = ["BEGIN:VCALENDAR", "VERSION:2.0",
      "BEGIN:VEVENT", "UID:s1", "DTSTART;TZID=Europe/Berlin:20260105T100000", "DTEND;TZID=Europe/Berlin:20260105T110000", "RRULE:FREQ=WEEKLY", "SUMMARY:Weekly", "END:VEVENT",
      "BEGIN:VEVENT", "UID:s1", "RECURRENCE-ID;TZID=Europe/Berlin:20260112T100000", "DTSTART;TZID=Europe/Berlin:20260112T150000", "DTEND;TZID=Europe/Berlin:20260112T160000", "SUMMARY:Weekly (moved)", "END:VEVENT",
      "END:VCALENDAR"].join("\r\n");
    const ev = readCalendarObject(text, "UTC");
    expect(ev.overrides).toHaveLength(1);
    expect(ev.overrides[0]!.startsAt.toISOString()).toBe("2026-01-12T14:00:00.000Z");
    expect(ev.overrides[0]!.title).toBe("Weekly (moved)");
    expect(ev.exdates).toContain("2026-01-12T09:00:00.000Z");
  });

  it("resolves Mozilla and Windows time zone names", () => {
    const mk = (tz: string) => ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:t", `DTSTART;TZID=${tz}:20260601T100000`, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    expect(readCalendarObject(mk("/mozilla.org/20070129_1/Europe/Berlin"), "UTC").startsAt.toISOString()).toBe("2026-06-01T08:00:00.000Z");
    expect(readCalendarObject(mk("Arab Standard Time"), "UTC").startsAt.toISOString()).toBe("2026-06-01T07:00:00.000Z");
  });
});

describe("ActiveSync", () => {
  it("a query with bad %-escapes is a bad request, not a crash", () => {
    expect(parseQuery("%E0%A4%A").cmd).toBe("");
  });
});

describe("Streams mentions", () => {
  it("are highlighted in text only, never inside a link's address or code", () => {
    const html = renderPostHtml("Hi @Ann see https://x.example/@Ann and `@Ann` @Ann Lee", [{ displayName: "Ann" }, { displayName: "Ann Lee" }]);
    expect(html).not.toMatch(/href="[^"]*<span/);
    expect(html).not.toMatch(/<code>[^<]*<span/);
    expect(html).toContain('Hi <span class="mention">@Ann</span>');
    expect(html).toContain('<span class="mention">@Ann Lee</span>');
  });
});
