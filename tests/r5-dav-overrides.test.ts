import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { ensureDefaultCalendar } from "@/server/apps/routes";
import { updateEvent } from "@/server/apps/calendar-service";
import { overrideUid } from "@/server/apps/recurrence";
import { createAppPassword } from "@/server/access/auth";
import { handleDav, type DavResponse } from "@/server/dav/server";
import { getDb, schema } from "@/server/db";

let ann: string, cal: string, auth: string;

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Ov", domain: "ov.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  cal = (await ensureDefaultCalendar(ann))[0]!.id;
  auth = `Basic ${Buffer.from(`ann@ov.test:${(await createAppPassword(ann, "Mac")).password}`).toString("base64")}`;
});

const dav = (method: string, path: string, body = ""): Promise<DavResponse> =>
  handleDav({ method, path, ip: "127.0.0.1", body: Buffer.from(body), headers: { authorization: auth, "content-type": "text/calendar; charset=utf-8" } });

/** A weekly series (Mondays 09:00 UTC from 2027-07-05) with the given dates moved an hour later. */
const series = (moved: string[]) => [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN",
  "BEGIN:VEVENT", "UID:ser-1@device", "DTSTAMP:20270101T000000Z", "DTSTART:20270705T090000Z", "DTEND:20270705T100000Z", "SUMMARY:Weekly", "RRULE:FREQ=WEEKLY;COUNT=8", "END:VEVENT",
  ...moved.flatMap((d) => ["BEGIN:VEVENT", "UID:ser-1@device", "DTSTAMP:20270101T000000Z", `RECURRENCE-ID:${d}T090000Z`, `DTSTART:${d}T100000Z`, `DTEND:${d}T110000Z`, "SUMMARY:Weekly (moved)", "END:VEVENT"]),
  "END:VCALENDAR", ""].join("\r\n");
const at = (d: string) => new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T09:00:00Z`);
const overrides = () => getDb().select().from(schema.events).where(and(eq(schema.events.calendarId, cal), like(schema.events.uid, "ser-1@device#%")));

describe("CalDAV changed dates (round 5)", () => {
  const path = () => `/dav/calendars/${ann}/${cal}/ser-1.ics`;

  it("removes only the changed dates this device made and no longer sends", async () => {
    expect((await dav("PUT", path(), series(["20270712", "20270719"]))).status).toBe(201);
    expect((await overrides()).map((e) => e.uid).sort()).toEqual([overrideUid("ser-1@device", at("20270712")), overrideUid("ser-1@device", at("20270719"))].sort());
    // A changed date the device never sent (kept by someone else: here written directly), and an unrelated event
    // whose UID merely starts with the series' UID and "#".
    await getDb().insert(schema.events).values({ calendarId: cal, uid: overrideUid("ser-1@device", at("20270802")), title: "Kept", startsAt: at("20270802"), endsAt: new Date(at("20270802").getTime() + 3600_000) });
    await getDb().insert(schema.events).values({ calendarId: cal, uid: "ser-1@device#not-a-date", title: "Unrelated", startsAt: at("20270802"), endsAt: new Date(at("20270802").getTime() + 3600_000) });

    expect((await dav("PUT", path(), series(["20270712"]))).status).toBe(204);
    const left = (await overrides()).map((e) => e.title).sort();
    expect(left).toEqual(["Kept", "Unrelated", "Weekly (moved)"]);
  });

  it("a web edit of a device's changed date makes the series served from Relaymail's text again", async () => {
    const seriesRow = (await getDb().query.events.findFirst({ where: and(eq(schema.events.calendarId, cal), eq(schema.events.uid, "ser-1@device")) }))!;
    expect(seriesRow.davRawVersion).toBe(seriesRow.davVersion); // the device's text is what is served
    const ov = (await overrides()).find((e) => e.title === "Weekly (moved)")!;
    await updateEvent(ann, ov.id, { calendarId: cal, title: "Moved on the web", description: "", location: "", startsAt: ov.startsAt, endsAt: ov.endsAt, allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [] });
    const after = (await getDb().query.events.findFirst({ where: eq(schema.events.id, seriesRow.id) }))!;
    expect(after.davVersion).toBeGreaterThan(seriesRow.davVersion);
    expect(after.davRawVersion).not.toBe(after.davVersion);
  });

  it("deleting the series removes its changed dates, not the unrelated event", async () => {
    expect((await dav("DELETE", path())).status).toBe(204);
    expect((await overrides()).map((e) => e.title)).toEqual(["Unrelated"]);
  });
});
