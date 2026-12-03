import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { ensureDefaultCalendar, listOccurrences } from "@/server/apps/routes";
import { createEvent, deleteEvent, updateEvent, type EventInput } from "@/server/apps/calendar-service";
import { freeBusy, shareCalendar, unshareCalendar } from "@/server/apps/calendar-sharing";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
let ann: string, ben: string, cat: string, zed: string, annCal: string;
const day = new Date(Date.UTC(2027, 2, 10, 0));
const input = (over: Partial<EventInput> = {}): EventInput => ({
  calendarId: annCal, title: "Dentist", description: "Tooth", location: "Clinic", startsAt: new Date(day.getTime() + 9 * 3600_000), endsAt: new Date(day.getTime() + 10 * 3600_000),
  allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], ...over,
});

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Cal", domain: "cal.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  const join = async (l: string) => (await acceptInvitation((await createInvitation(ctx, { displayName: l, localPart: l, domainId, role: "user" })).url.split("/").pop()!, { password: PW })).user.id;
  ben = await join("ben"); cat = await join("cat");
  zed = (await register({ orgName: "Z", domain: "z-cal.test", localPart: "zed", displayName: "Zed", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" })).user.id;
  annCal = (await ensureDefaultCalendar(ann))[0]!.id;
  await createEvent(ann, input());
});

describe("calendar sharing", () => {
  it("free/busy sharing shows 'Busy' blocks without details", async () => {
    await shareCalendar(ann, annCal, { email: "ben@cal.test", permission: "free_busy" });
    const seen = (await listOccurrences(ben, day, new Date(day.getTime() + 86400_000))).filter((e) => e.calendarId === annCal);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ title: "Busy", description: "", location: "", access: "free_busy" });
  });

  it("view lets them read but not change; edit lets them change but not invite guests", async () => {
    await shareCalendar(ann, annCal, { email: "ben@cal.test", permission: "view" });
    const ev = (await listOccurrences(ben, day, new Date(day.getTime() + 86400_000))).find((e) => e.calendarId === annCal)!;
    expect(ev.title).toBe("Dentist");
    await expect(updateEvent(ben, ev.id, input({ title: "Hacked" }))).rejects.toThrow(/only view/);
    await shareCalendar(ann, annCal, { email: "ben@cal.test", permission: "edit" });
    await updateEvent(ben, ev.id, input({ title: "Dentist (moved)" }));
    expect((await getDb().query.events.findFirst({ where: eq(schema.events.id, ev.id) }))?.title).toBe("Dentist (moved)");
    await expect(createEvent(ben, input({ attendees: [{ email: "x@far.example", status: "needs_action" }] }))).rejects.toThrow(/Only the calendar's owner can invite/);
    const own = await createEvent(ben, input({ title: "Added by Ben" }));
    await deleteEvent(ben, own.id, null);
  });

  it("only within the organization, and people can be removed", async () => {
    await expect(shareCalendar(ann, annCal, { email: "zed@z-cal.test", permission: "view" })).rejects.toThrow(/people in your organization/);
    await expect(shareCalendar(cat, annCal, { email: "cat@cal.test", permission: "edit" })).rejects.toThrow(/not found/i);
    await unshareCalendar(ann, annCal, ben);
    expect((await listOccurrences(ben, day, new Date(day.getTime() + 86400_000))).filter((e) => e.calendarId === annCal)).toEqual([]);
    await expect(updateEvent(ben, (await getDb().select().from(schema.events))[0]!.id, input())).rejects.toThrow(/not found/i);
  });

  it("free/busy lookup gives colleagues' busy times only, nothing for outsiders", async () => {
    const fb = await freeBusy(cat, ["ann@cal.test", "zed@z-cal.test", "nobody@cal.test"], day, new Date(day.getTime() + 86400_000));
    expect(fb["ann@cal.test"]).toEqual([{ start: new Date(day.getTime() + 9 * 3600_000).toISOString(), end: new Date(day.getTime() + 10 * 3600_000).toISOString() }]);
    expect(fb["zed@z-cal.test"]).toBeNull();
    expect(fb["nobody@cal.test"]).toBeNull();
    void zed;
  });
});
