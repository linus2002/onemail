import "./helpers";
import { describe, expect, it } from "vitest";
import { expand, formatRRule, parseRRule } from "@/server/apps/recurrence";
import { parseCsv, parseIcs, parseVcf, toCsv, toIcs, toVcf } from "@/server/apps/formats";
import { findDuplicates, listOccurrences, ensureDefaultCalendar } from "@/server/apps/routes";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { resetDb } from "./helpers";

const D = (s: string) => new Date(s);

describe("recurrence engine", () => {
  it("expands daily with interval and count", () => {
    const r = expand(D("2026-01-01T09:00:00Z"), parseRRule("FREQ=DAILY;INTERVAL=2;COUNT=4"), D("2026-01-01T00:00:00Z"), D("2026-02-01T00:00:00Z"));
    expect(r.map((d) => d.toISOString().slice(0, 10))).toEqual(["2026-01-01", "2026-01-03", "2026-01-05", "2026-01-07"]);
  });
  it("expands weekly BYDAY within the window and honours UNTIL", () => {
    // 2026-01-05 is a Monday.
    const r = expand(D("2026-01-05T10:00:00Z"), parseRRule("FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20260115T235959Z"), D("2026-01-01T00:00:00Z"), D("2026-03-01T00:00:00Z"));
    expect(r.map((d) => d.toISOString().slice(0, 10))).toEqual(["2026-01-05", "2026-01-07", "2026-01-12", "2026-01-14"]);
  });
  it("skips months without the day (31st) and applies exdates", () => {
    const r = expand(D("2026-01-31T08:00:00Z"), parseRRule("FREQ=MONTHLY;COUNT=3"), D("2026-01-01T00:00:00Z"), D("2027-01-01T00:00:00Z"));
    expect(r.map((d) => d.toISOString().slice(0, 10))).toEqual(["2026-01-31", "2026-03-31", "2026-05-31"]);
    const ex = expand(D("2026-01-01T09:00:00Z"), parseRRule("FREQ=DAILY;COUNT=3"), D("2026-01-01T00:00:00Z"), D("2026-02-01T00:00:00Z"), 0, ["2026-01-02T09:00:00.000Z"]);
    expect(ex).toHaveLength(2);
  });
  it("round-trips RRULE text and rejects unsupported rules", () => {
    expect(formatRRule(parseRRule("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH"))).toBe("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH");
    expect(() => parseRRule("FREQ=SECONDLY")).toThrow();
  });
});

describe("interchange formats", () => {
  it("round-trips iCalendar events including escaping and all-day", () => {
    const ics = toIcs([{ uid: "u1", title: "Plan, review; ship", description: "Line1\nLine2", location: "Room 4", startsAt: D("2026-03-02T00:00:00Z"), endsAt: D("2026-03-03T00:00:00Z"), allDay: true, rrule: "FREQ=YEARLY" }]);
    const [e] = parseIcs(ics);
    expect(e).toMatchObject({ uid: "u1", title: "Plan, review; ship", description: "Line1\nLine2", location: "Room 4", allDay: true, rrule: "FREQ=YEARLY" });
    expect(e!.startsAt.toISOString()).toBe("2026-03-02T00:00:00.000Z");
  });
  it("round-trips vCard and CSV, neutralising formula injection", () => {
    const c = { firstName: "Ana", lastName: "Lim", displayName: "Ana Lim", emails: ["ana@x.io", "a2@x.io"], phones: ["+63 900"], company: "Acme, Inc", jobTitle: "CTO", address: "1 Main St", birthday: "1990-01-01", notes: "=cmd()", groups: ["Team"] };
    expect(parseVcf(toVcf([c]))[0]).toMatchObject({ displayName: "Ana Lim", emails: ["ana@x.io", "a2@x.io"], company: "Acme, Inc", groups: ["Team"] });
    const csv = toCsv([c]);
    expect(csv).toContain(`"'=cmd()"`);
    expect(parseCsv(csv)[0]).toMatchObject({ displayName: "Ana Lim", emails: ["ana@x.io", "a2@x.io"], notes: "=cmd()" });
  });
  it("reads Google Contacts CSV exports (several values per cell, labels)", () => {
    const google = "First Name,Middle Name,Last Name,Organization Name,Organization Title,Birthday,Notes,Labels,E-mail 1 - Label,E-mail 1 - Value,E-mail 2 - Label,E-mail 2 - Value,Phone 1 - Label,Phone 1 - Value,Address 1 - Formatted\r\n"
      + "Ana,M,Lim,Acme,CTO,--04-15,Met at expo,* myContacts ::: Clients ::: Friends,* Work,ana@acme.io ::: ana.lim@acme.io,Home,ANA@home.example,Mobile,+63 917 000 0000 ::: +63 2 555 0000,\"1 Main St\nManila\"\r\n"
      + ",,,,,,,,,,,,,,\r\n";
    const [c, ...rest] = parseCsv(google);
    expect(rest).toEqual([]);
    expect(c).toMatchObject({ firstName: "Ana M", lastName: "Lim", displayName: "Ana M Lim", company: "Acme", jobTitle: "CTO", birthday: "--04-15", notes: "Met at expo",
      groups: ["Clients", "Friends"], emails: ["ana@acme.io", "ana.lim@acme.io", "ana@home.example"], phones: ["+63 917 000 0000", "+63 2 555 0000"], address: "1 Main St\nManila" });
  });
  it("reads Outlook CSV exports (numbered emails, phone kinds, address parts, M/D/YYYY)", () => {
    const outlook = "First Name,Last Name,Company,Job Title,Home Street,Home City,Home State,Home Postal Code,Home Country/Region,Business Fax,Business Phone,Mobile Phone,E-mail Address,E-mail Type,E-mail Display Name,E-mail 2 Address,Birthday,Categories,Notes\r\n"
      + "Bo,Reyes,Beta Inc,Engineer,5 Oak Ave,Cebu,,6000,Philippines,111,+63 32 1,+63 918 2,bo@beta.io,SMTP,Bo Reyes (bo@beta.io),bo@gmail.example,4/5/1990,VIP;Team,\r\n"
      + "Cy,,,,,,,,,,,,cy@x.io,,,,0/0/00,,\r\n";
    const [bo, cy] = parseCsv(outlook);
    expect(bo).toMatchObject({ displayName: "Bo Reyes", emails: ["bo@beta.io", "bo@gmail.example"], phones: ["+63 32 1", "+63 918 2"], address: "5 Oak Ave, Cebu, 6000, Philippines", birthday: "1990-04-05", groups: ["VIP", "Team"], company: "Beta Inc" });
    expect(cy).toMatchObject({ displayName: "Cy", emails: ["cy@x.io"], birthday: null, phones: [] });
  });
  it("finds duplicate contacts by email or name", () => {
    const groups = findDuplicates([
      { id: "1", displayName: "Ana Lim", emails: ["ana@x.io"] }, { id: "2", displayName: "A. Lim", emails: ["ANA@x.io".toLowerCase()] },
      { id: "3", displayName: "ana  lim", emails: [] }, { id: "4", displayName: "Bob", emails: ["bob@x.io"] },
    ]);
    expect(groups.map((g) => g.map((c) => c.id).sort())).toEqual([["1", "2", "3"]]);
  });
});

describe("calendar occurrences (database)", () => {
  it("expands recurring events for a user's visible calendars", async () => {
    await resetDb();
    const r = await register({ orgName: "Cal", domain: "cal.test", localPart: "cal", displayName: "Cal", password: "a-very-strong-password" }, { ip: null, userAgent: null });
    const [cal] = await ensureDefaultCalendar(r.user.id);
    await getDb().insert(schema.events).values([
      { calendarId: cal!.id, uid: "a", title: "Standup", startsAt: D("2026-11-02T01:00:00Z"), endsAt: D("2026-11-02T01:15:00Z"), rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" },
      { calendarId: cal!.id, uid: "b", title: "Offsite", startsAt: D("2026-11-20T00:00:00Z"), endsAt: D("2026-11-21T00:00:00Z"), allDay: true },
    ]);
    const occ = await listOccurrences(r.user.id, D("2026-11-16T00:00:00Z"), D("2026-11-23T00:00:00Z"));
    expect(occ.filter((o) => o.title === "Standup")).toHaveLength(5);
    expect(occ.filter((o) => o.title === "Offsite")).toHaveLength(1);
  });
});
