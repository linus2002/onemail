import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { addWallDays, dayKey, formatDate, fromInputValue, fromWall, isValidLocale, isValidTimeZone, localeWeekStart, offsetMinutes, toInputValue, wallOf } from "@/lib/time";
import { expand, parseRRule } from "@/server/apps/recurrence";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { listAccessibleMailboxes, requireMailbox } from "@/server/auth/authz";
import { getPreferences, regionFor, updatePreferences } from "@/server/settings/preferences";
import { prepareReply } from "@/server/mail/compose-service";
import { ingestRaw } from "@/server/mail/ingest";
import { getDb, schema } from "@/server/db";
import { eq } from "drizzle-orm";

const iso = (d: Date) => d.toISOString();

describe("time zone math", () => {
  it("converts between instants and wall clocks", () => {
    expect(offsetMinutes(new Date("2025-07-01T12:00:00Z"), "Europe/Berlin")).toBe(120);
    expect(offsetMinutes(new Date("2025-01-01T12:00:00Z"), "Europe/Berlin")).toBe(60);
    expect(offsetMinutes(new Date("2025-01-01T12:00:00Z"), "Asia/Kolkata")).toBe(330);
    expect(wallOf(new Date("2025-07-01T22:30:00Z"), "Asia/Tokyo")).toMatchObject({ y: 2025, mo: 7, d: 2, h: 7, mi: 30, dow: 3 });
    expect(iso(fromWall("America/New_York", 2025, 7, 4, 9, 0))).toBe("2025-07-04T13:00:00.000Z");
    expect(iso(fromWall("Asia/Kolkata", 2025, 1, 1, 0, 0))).toBe("2024-12-31T18:30:00.000Z");
  });

  it("handles daylight-saving gaps and repeats", () => {
    // 2:30 doesn't exist on 9 March 2025 in New York: it moves forward to 3:30 EDT.
    expect(iso(fromWall("America/New_York", 2025, 3, 9, 2, 30))).toBe("2025-03-09T07:30:00.000Z");
    // 1:30 happens twice on 2 November 2025: the first (EDT) is used.
    expect(iso(fromWall("America/New_York", 2025, 11, 2, 1, 30))).toBe("2025-11-02T05:30:00.000Z");
    // Adding days keeps the clock time across the change.
    expect(iso(addWallDays(new Date("2025-03-08T14:00:00Z"), 1, "America/New_York"))).toBe("2025-03-09T13:00:00.000Z");
  });

  it("round-trips form inputs and day keys in a zone", () => {
    const d = new Date("2025-12-31T23:30:00Z");
    expect(toInputValue(d, "Europe/Berlin")).toBe("2026-01-01T00:30");
    expect(toInputValue(d, "America/Los_Angeles", false)).toBe("2025-12-31");
    expect(iso(fromInputValue("2026-01-01T00:30", "Europe/Berlin")!)).toBe(iso(d));
    expect(dayKey(d, "Asia/Tokyo")).toBe("2026-01-01");
    expect(fromInputValue("nonsense", "UTC")).toBeNull();
  });

  it("formats with the chosen zone, locale, date order and clock", () => {
    const d = new Date("2025-03-04T15:05:00Z");
    const base = { timeZone: "UTC", locale: "en-GB", hour12: false, dateOrder: "auto" as const };
    expect(formatDate(d, "date", base)).toBe("04/03/2025");
    expect(formatDate(d, "date", { ...base, locale: "en-US" })).toBe("03/04/2025");
    expect(formatDate(d, "date", { ...base, locale: "en-US", dateOrder: "ymd" })).toBe("2025-03-04");
    expect(formatDate(d, "time", base)).toBe("15:05");
    expect(formatDate(d, "time", { ...base, locale: "en-US", hour12: true })).toMatch(/^3:05\sPM$/);
    expect(formatDate(d, "time", { ...base, timeZone: "Asia/Kolkata" })).toBe("20:35");
    expect(formatDate(d, "dateLong", { ...base, locale: "de-DE" })).toBe("4. März 2025");
    expect(isValidTimeZone("Europe/Berlin") && !isValidTimeZone("Mars/Olympus")).toBe(true);
    expect(isValidLocale("pt-BR") && !isValidLocale("!!")).toBe(true);
    expect(localeWeekStart("en-US")).toBe(0);
    expect(localeWeekStart("de-DE")).toBe(1);
  });
});

describe("repeating events across daylight saving", () => {
  it("keeps 'every Monday 9:00' at 9:00 in the event's zone", () => {
    const start = new Date("2025-03-03T14:00:00Z"); // Monday 9:00 EST
    const occ = expand(start, parseRRule("FREQ=WEEKLY;BYDAY=MO"), new Date("2025-03-01T00:00:00Z"), new Date("2025-03-20T00:00:00Z"), 0, [], 10, "America/New_York");
    expect(occ.map(iso)).toEqual(["2025-03-03T14:00:00.000Z", "2025-03-10T13:00:00.000Z", "2025-03-17T13:00:00.000Z"]);
    expect(occ.every((d) => wallOf(d, "America/New_York").h === 9)).toBe(true);
  });

  it("monthly and daily rules follow the wall clock too; UTC events are unchanged", () => {
    const berlin = expand(new Date("2025-10-24T07:00:00Z"), parseRRule("FREQ=DAILY;COUNT=4"), new Date("2025-10-01T00:00:00Z"), new Date("2025-11-30T00:00:00Z"), 0, [], 10, "Europe/Berlin");
    expect(berlin.map((d) => wallOf(d, "Europe/Berlin").h)).toEqual([9, 9, 9, 9]);
    expect(berlin.map(iso)[3]).toBe("2025-10-27T08:00:00.000Z"); // after the change back to CET
    const utc = expand(new Date("2025-01-31T10:00:00Z"), parseRRule("FREQ=MONTHLY;COUNT=3"), new Date("2025-01-01T00:00:00Z"), new Date("2025-12-31T00:00:00Z"));
    expect(utc.map(iso)).toEqual(["2025-01-31T10:00:00.000Z", "2025-03-31T10:00:00.000Z", "2025-05-31T10:00:00.000Z"]);
  });
});

describe("Language & region preferences", () => {
  let userId: string;
  beforeAll(async () => {
    await resetDb();
    userId = (await register({ orgName: "Tz", domain: "tz.test", localPart: "kai", displayName: "Kai", password: "a-very-strong-password" }, { ip: null, userAgent: null })).user.id;
  });

  it("defaults to the device, validates input, and never breaks other settings", async () => {
    expect((await getPreferences(userId)).region).toMatchObject({ timeZone: "auto", locale: "auto", dateOrder: "auto", weekStart: "auto" });
    await updatePreferences(userId, { region: { deviceTimeZone: "Asia/Tokyo" }, appearance: { theme: "dark" } });
    expect(await regionFor(userId)).toMatchObject({ timeZone: "Asia/Tokyo", hour12: true });
    await updatePreferences(userId, { region: { timeZone: "Mars/Olympus", locale: "de-DE" }, reading: { time24h: true } });
    const p = await getPreferences(userId);
    expect(p.region).toMatchObject({ timeZone: "auto", locale: "de-DE" }); // the unknown zone falls back instead of failing
    expect(p.appearance.theme).toBe("dark");
    await updatePreferences(userId, { region: { timeZone: "America/Sao_Paulo" } });
    expect(await regionFor(userId)).toMatchObject({ timeZone: "America/Sao_Paulo", locale: "de-DE", hour12: false });
  });

  it("replaces the snooze presets as a whole and refuses unnamed or too many", async () => {
    const presets = [{ label: "In an hour", minutes: 60 }, { label: "Monday-ish", minutes: 4 * 1440 }];
    await updatePreferences(userId, { snoozePresets: presets });
    expect((await getPreferences(userId)).snoozePresets).toEqual(presets);
    await expect(updatePreferences(userId, { snoozePresets: [{ label: "  ", minutes: 60 }] })).rejects.toThrow();
    await expect(updatePreferences(userId, { snoozePresets: Array.from({ length: 8 }, (_, i) => ({ label: `P${i}`, minutes: 60 })) })).rejects.toThrow();
    expect((await getPreferences(userId)).snoozePresets).toEqual(presets);
  });

  it("writes reply headers in the replying person's zone and format", async () => {
    await updatePreferences(userId, { region: { timeZone: "Asia/Tokyo", locale: "en-GB" }, reading: { time24h: true } });
    await ingestRaw(Buffer.from("From: Ada <ada@far.example>\r\nTo: kai@tz.test\r\nSubject: Meeting\r\nMessage-ID: <tz1@far>\r\nDate: Tue, 04 Mar 2025 15:05:00 +0000\r\n\r\nhi\r\n"),
      { mailFrom: "ada@far.example", rcptTo: ["kai@tz.test"] }, { authenticator: async () => ({ spf: "pass", dkim: "pass", dmarc: "pass" }) });
    const ctx = await requireMailbox(userId, (await listAccessibleMailboxes(userId))[0]!.id, "send");
    const msg = await getDb().query.messages.findFirst({ where: eq(schema.messages.subject, "Meeting") });
    const r = await prepareReply(ctx, msg!.id, "reply", userId);
    expect(r.html).toContain("5 Mar 2025, 00:05"); // 15:05 UTC is 00:05 the next day in Tokyo
  });
});
