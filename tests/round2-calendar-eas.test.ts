import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { createEvent, meaningfulChange } from "@/server/apps/calendar-service";
import { sameRecurrence } from "@/server/apps/recurrence";
import { clearEasAuthCache, handleEas } from "@/server/access/eas/server";
import { easCanRepeat, eventFromData } from "@/server/access/eas/items";
import { encodeTimeZone, rulesFor } from "@/server/access/eas/timezone";
import { child, decode, el, encode, kids, textOf, type WNode } from "@/server/access/eas/wbxml";

const PASSWORD = "a-very-strong-password";
const AUTH = `Basic ${Buffer.from(`ann@eas2.test:${PASSWORD}`).toString("base64")}`;
async function eas(cmd: string, doc: WNode | null) {
  const r = await handleEas({
    method: "POST", query: `?Cmd=${cmd}&User=ann&DeviceId=R2PHONE&DeviceType=iPhone`,
    headers: { get: (k: string) => ({ authorization: AUTH, "ms-asprotocolversion": "14.1", "content-type": "application/vnd.ms-sync.wbxml" } as Record<string, string>)[k.toLowerCase()] ?? null },
    body: doc ? encode(doc) : Buffer.alloc(0), ip: "127.0.0.1",
  });
  return r.body?.length ? decode(r.body) : null;
}
const keys: Record<string, string> = {};
async function sync(collectionId: string, commands?: WNode[]) {
  const doc = await eas("Sync", el("AirSync:Sync", [el("AirSync:Collections", [el("AirSync:Collection", [
    el("AirSync:SyncKey", keys[collectionId] ?? "0"), el("AirSync:CollectionId", collectionId), el("AirSync:GetChanges", 1), el("AirSync:WindowSize", 100),
    commands ? el("AirSync:Commands", commands) : null,
  ])])]));
  const col = child(child(doc, "AirSync:Collections"), "AirSync:Collection")!;
  if (textOf(col, "AirSync:Status") === "1") keys[collectionId] = textOf(col, "AirSync:SyncKey")!;
  return col;
}
/** The ApplicationData the phone got for an item, from a Sync answer. */
const sent = (col: WNode, id: string) => child(kids(child(col, "AirSync:Commands"), "AirSync:Add").find((a) => textOf(a, "AirSync:ServerId") === id), "AirSync:ApplicationData");
const invites = async () => (await getDb().select().from(schema.jobs).where(eq(schema.jobs.queue, "calendar.invite"))).length;

let userId: string, calFolder: string;
beforeAll(async () => {
  await resetDb();
  clearEasAuthCache();
  const r = await register({ orgName: "E", domain: "eas2.test", localPart: "ann", displayName: "Ann", password: PASSWORD }, { ip: "127.0.0.1", userAgent: "vitest" });
  userId = r.user.id;
  const doc = await eas("FolderSync", el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]));
  calFolder = kids(child(doc, "FolderHierarchy:Changes"), "FolderHierarchy:Add").find((a) => textOf(a, "FolderHierarchy:Type") === "8")!.children!.find((c) => c.tag === "FolderHierarchy:ServerId")!.text!;
  await sync(calFolder);
});

describe("repeat rules a phone sends back", () => {
  it("count the same dates written another way as the same rule", () => {
    const tue = new Date("2030-01-08T14:00:00Z");
    expect(sameRecurrence("FREQ=WEEKLY", "FREQ=WEEKLY;BYDAY=TU", tue, "America/New_York")).toBe(true);
    expect(sameRecurrence("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,MO", "BYDAY=MO,TU;FREQ=WEEKLY;WKST=SU;INTERVAL=2", tue)).toBe(true);
    expect(sameRecurrence("FREQ=WEEKLY", "FREQ=WEEKLY;BYDAY=WE", tue)).toBe(false);
    expect(sameRecurrence("FREQ=WEEKLY", "FREQ=WEEKLY;COUNT=5", tue)).toBe(false);
    const base = { title: "T", description: "", location: "", startsAt: tue, endsAt: new Date(tue.getTime() + 1_800_000), allDay: false, timezone: "America/New_York" };
    expect(meaningfulChange({ ...base, rrule: "FREQ=WEEKLY" }, { ...base, rrule: "FREQ=WEEKLY;BYDAY=TU" })).toBe(false);
    expect(meaningfulChange({ ...base, rrule: "FREQ=WEEKLY" }, { ...base, rrule: "FREQ=WEEKLY;BYDAY=TU,TH" })).toBe(true);
  });

  it("only rules that come back from the phone the same are sent to it", () => {
    const e = { startsAt: new Date("2030-01-15T14:00:00Z"), allDay: false, timezone: "America/New_York" };
    expect(easCanRepeat("FREQ=WEEKLY", e)).toBe(true);
    expect(easCanRepeat("FREQ=MONTHLY", e)).toBe(true);
    expect(easCanRepeat("FREQ=MONTHLY;BYDAY=3TU", e)).toBe(true);
    expect(easCanRepeat("FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR", e)).toBe(true);
    expect(easCanRepeat("FREQ=MONTHLY;BYMONTHDAY=-2", e)).toBe(false);
    expect(easCanRepeat("FREQ=MONTHLY;BYMONTHDAY=1,15", e)).toBe(false);
    expect(easCanRepeat("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR", e)).toBe(false);
    expect(easCanRepeat("FREQ=DAILY;INTERVAL=2;BYDAY=MO,WE,FR", e)).toBe(false);
  });
});

describe("a phone's changes to repeating events", () => {
  it("a reminder-only change on a weekly event with guests sends nothing and keeps the stored rule", async () => {
    const ev = await createEvent(userId, {
      calendarId: calFolder.replace(/^c-/, ""), title: "Weekly sync", description: "", location: "Room 1", startsAt: new Date("2030-01-08T14:00:00Z"), endsAt: new Date("2030-01-08T14:30:00Z"),
      allDay: false, timezone: "America/New_York", rrule: "FREQ=WEEKLY", reminderMinutes: 15, attendees: [{ email: "bob@far.example", status: "needs_action" }],
    });
    const got = sent(await sync(calFolder), ev.id)!;
    expect(textOf(child(got, "Calendar:Recurrence"), "Calendar:DayOfWeek")).toBe("4"); // Tuesday
    const before = await invites();
    // The phone sends back what it has, with a new reminder.
    const data = el("AirSync:ApplicationData", got.children!.map((c) => (c.tag === "Calendar:Reminder" ? el("Calendar:Reminder", 30) : c)));
    const col = await sync(calFolder, [el("AirSync:Change", [el("AirSync:ServerId", ev.id), data])]);
    expect(textOf(child(child(col, "AirSync:Responses"), "AirSync:Change"), "AirSync:Status") ?? "1").toBe("1");
    const row = await getDb().query.events.findFirst({ where: eq(schema.events.id, ev.id) });
    expect(row).toMatchObject({ reminderMinutes: 30, rrule: "FREQ=WEEKLY", sequence: 0 });
    expect(await invites()).toBe(before);
  });

  it("a rule the phone can't hold isn't sent, and isn't overwritten by a change from it", async () => {
    const ev = await createEvent(userId, {
      calendarId: calFolder.replace(/^c-/, ""), title: "Pay day", description: "", location: "", startsAt: new Date("2030-01-15T14:00:00Z"), endsAt: new Date("2030-01-15T14:30:00Z"),
      allDay: false, timezone: "America/New_York", rrule: "FREQ=MONTHLY;BYMONTHDAY=1,15", reminderMinutes: null, attendees: [],
    });
    const got = sent(await sync(calFolder), ev.id)!;
    expect(child(got, "Calendar:Recurrence")).toBeUndefined();
    // A phone still holding an approximation from before ("monthly on the 15th") changes the title.
    await sync(calFolder, [el("AirSync:Change", [el("AirSync:ServerId", ev.id), el("AirSync:ApplicationData", [
      el("Calendar:TimeZone", encodeTimeZone("America/New_York")), el("Calendar:Subject", "Pay day!"),
      el("Calendar:StartTime", "20300115T140000Z"), el("Calendar:EndTime", "20300115T143000Z"),
      el("Calendar:Recurrence", [el("Calendar:Type", 2), el("Calendar:Interval", 1), el("Calendar:DayOfMonth", 15)]),
    ])])]);
    const row = await getDb().query.events.findFirst({ where: eq(schema.events.id, ev.id) });
    expect(row).toMatchObject({ title: "Pay day!", rrule: "FREQ=MONTHLY;BYMONTHDAY=1,15" });
  });
});

describe("a phone's time zone for an event", () => {
  const data = (zone: string) => el("AirSync:ApplicationData", [el("Calendar:TimeZone", zone), el("Calendar:Subject", "X"),
    el("Calendar:StartTime", "20300108T090000Z"), el("Calendar:EndTime", "20300108T100000Z")]);
  it("takes a zone with another clock, a real UTC zone included", () => {
    expect(eventFromData(data(encodeTimeZone("Africa/Lagos")), "Europe/Berlin").timezone).toBe("Africa/Lagos");
    expect(eventFromData(data(encodeTimeZone("Atlantic/Reykjavik")), "Europe/Berlin").timezone).toBe("Atlantic/Reykjavik");
  });
  it("keeps the event's zone for the all-zero zone events were once sent with", () => {
    expect(eventFromData(data(Buffer.alloc(172).toString("base64")), "Europe/Berlin").timezone).toBe("Europe/Berlin");
    expect(eventFromData(data(encodeTimeZone("Europe/Paris")), "Europe/Berlin").timezone).toBe("Europe/Berlin");
  });
});

describe("daylight-saving rules", () => {
  it("writes the 4th weekday when it isn't the last one every year (Israel's Friday before the last Sunday)", () => {
    expect(rulesFor("Asia/Jerusalem", 2026).dst).toMatchObject({ month: 3, dow: 5, week: 4 });
    expect(rulesFor("Europe/Berlin", 2026).dst).toMatchObject({ month: 3, dow: 0, week: 5 });
  });
});
