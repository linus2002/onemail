import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { createEvent, updateEvent, type EventInput } from "@/server/apps/calendar-service";
import { archiveResource, createResource, listResources, resourceAvailability } from "@/server/apps/resources";
import { getDb, schema } from "@/server/db";

let ann: string, ben: string, orgId: string, annCal: string, benCal: string, room: string;
const at = (h: number, day = 10) => new Date(Date.UTC(2030, 0, day, h));
const ev = (calendarId: string, startsAt: Date, endsAt: Date, extra: Partial<EventInput> = {}): EventInput =>
  ({ calendarId, title: "Meeting", description: "", location: "", startsAt, endsAt, allDay: false, timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], ...extra });

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Rooms", domain: "rooms.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
  ann = r.user.id; orgId = r.org.id;
  const ctx = await adminContext(ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, orgId) }))!.id;
  ben = (await acceptInvitation((await createInvitation(ctx, { displayName: "Ben", localPart: "ben", domainId, role: "user" })).url.split("/").pop()!, { password: "a-very-strong-password" })).user.id;
  const cal = async (userId: string) => {
    const existing = await getDb().query.calendars.findFirst({ where: eq(schema.calendars.userId, userId) });
    return existing?.id ?? (await getDb().insert(schema.calendars).values({ userId, name: "Calendar", color: "#2563eb", isDefault: true }).returning())[0]!.id;
  };
  annCal = await cal(ann); benCal = await cal(ben);
  room = (await createResource(ctx, { name: "Boardroom", kind: "room", capacity: 12, location: "3rd floor" })).id;
});

describe("rooms and equipment", () => {
  it("can't be booked twice for the same time, and says who has it", async () => {
    await createEvent(ann, ev(annCal, at(9), at(10), { title: "Planning", resourceIds: [room] }));
    await expect(createEvent(ben, ev(benCal, at(9, 10).getTime() ? new Date(at(9).getTime() + 30 * 60_000) : at(9), at(11), { resourceIds: [room] })))
      .rejects.toThrow(/Boardroom is already booked .* by Ann \("Planning"\)/);
    // Nothing was saved for the refused event.
    expect(await getDb().select().from(schema.events).where(eq(schema.events.calendarId, benCal))).toHaveLength(0);
    // Right after is fine.
    await createEvent(ben, ev(benCal, at(10), at(11), { resourceIds: [room] }));
  });

  it("checks every date of a repeating event", async () => {
    // Weekly from the 3rd: its 2nd occurrence (the 10th, 9:00) hits Ann's booking.
    await expect(createEvent(ben, ev(benCal, at(9, 3), at(10, 3), { rrule: "FREQ=WEEKLY;COUNT=4", resourceIds: [room] }))).rejects.toThrow(/already booked/);
  });

  it("moves with the event, and refuses a move into a booked time", async () => {
    const e = await createEvent(ann, ev(annCal, at(14), at(15), { title: "Review", resourceIds: [room] }));
    await updateEvent(ann, e.id, ev(annCal, at(15), at(16), { title: "Review" })); // bookings kept when not given
    const avail = await resourceAvailability(orgId, at(0), at(23));
    expect(avail[0]!.busy.map((b) => b.startsAt)).toEqual([at(9), at(10), at(15)].map((d) => d.toISOString()));
    expect(JSON.stringify(avail)).not.toContain("Review"); // the picker sees times, not titles
    await expect(updateEvent(ann, e.id, ev(annCal, at(10), at(11), { title: "Review" }))).rejects.toThrow(/already booked/);
  });

  it("archived ones can't be booked any more", async () => {
    const ctx = await adminContext(ann);
    const projector = (await createResource(ctx, { name: "Projector", kind: "equipment" })).id;
    await archiveResource(ctx, projector);
    expect((await listResources(orgId)).map((r) => r.name)).toEqual(["Boardroom"]);
    await expect(createEvent(ann, ev(annCal, at(18), at(19), { resourceIds: [projector] }))).rejects.toThrow(/isn't available/);
  });
});
