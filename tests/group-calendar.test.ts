import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { acceptInvitation, adminContext, createInvitation } from "@/server/admin/admin";
import { addMembers, createGroup } from "@/server/admin/groups";
import { updateGroupExtras } from "@/server/mail/group-delivery";
import { setGroupCalendar } from "@/server/apps/group-calendar";
import { calendarAccess, setSharedVisible, shareCalendar } from "@/server/apps/calendar-sharing";
import { createEvent, deleteEvent, updateEvent, type EventInput } from "@/server/apps/calendar-service";
import { listOccurrences } from "@/server/apps/routes";
import { getDb, schema } from "@/server/db";

const PW = "a-very-strong-password";
const u: Record<string, string> = {}, mbOf: Record<string, string> = {};
let teamId = "", innerId = "", calId = "";
const day = new Date(Date.UTC(2027, 0, 11, 9));
const range = [new Date(Date.UTC(2027, 0, 1)), new Date(Date.UTC(2027, 1, 1))] as const;
const ev = (title: string, extra: Partial<EventInput> = {}): EventInput => ({
  calendarId: calId, title, description: "", location: "", startsAt: day, endsAt: new Date(day.getTime() + 3600_000), allDay: false,
  timezone: "UTC", rrule: null, reminderMinutes: null, attendees: [], ...extra,
});
const titles = async (who: string) => (await listOccurrences(u[who]!, ...range)).filter((e) => e.calendarId === calId).map((e) => e.title);
const level = (who: string) => calendarAccess(u[who]!, calId).then((a) => a.level, () => null);

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Gc", domain: "gc.test", localPart: "ann", displayName: "Ann", password: PW }, { ip: "127.0.0.1", userAgent: "vitest" });
  u.ann = r.user.id;
  const ctx = await adminContext(u.ann);
  const domainId = (await getDb().query.domains.findFirst({ where: eq(schema.domains.orgId, r.org.id) }))!.id;
  for (const who of ["ben", "cy", "dee"]) {
    const inv = await createInvitation(ctx, { displayName: who, localPart: who, domainId, role: "user" });
    u[who] = (await acceptInvitation(inv.url.split("/").pop()!, { password: PW })).user.id;
  }
  for (const who of ["ann", "ben", "cy", "dee"]) mbOf[who] = (await getDb().query.mailboxAccess.findFirst({ where: and(eq(schema.mailboxAccess.userId, u[who]!), eq(schema.mailboxAccess.permission, "owner")) }))!.mailboxId;
  teamId = (await createGroup(ctx, { name: "Team", localPart: "team", domainId }, [mbOf.ben!])).id;
  await addMembers(ctx, teamId, [mbOf.dee!], "moderator");
  innerId = (await createGroup(ctx, { name: "Inner", localPart: "inner", domainId }, [mbOf.cy!])).id;
  await updateGroupExtras(ctx, teamId, { addGroups: [innerId] });
});

describe("group calendar", () => {
  it("is shown to members with the access the admin chose", async () => {
    const ctx = await adminContext(u.ann!);
    await setGroupCalendar(ctx, teamId, "edit");
    calId = (await getDb().query.calendars.findFirst({ where: eq(schema.calendars.groupId, teamId) }))!.id;
    expect(await level("ben")).toBe("edit");
    expect(await level("cy")).toBe("edit"); // through the group inside
    expect(await level("dee")).toBe("edit");
    expect(await level("ann")).toBeNull();

    await createEvent(u.ben!, ev("Planning"));
    expect(await titles("cy")).toEqual(["Planning"]);
    expect(await titles("dee")).toEqual(["Planning"]);
    expect(await titles("ann")).toEqual([]);

    // View only: members look, moderators still change things.
    await setGroupCalendar(ctx, teamId, "view");
    expect(await level("ben")).toBe("view");
    expect(await level("dee")).toBe("edit");
    await expect(createEvent(u.ben!, ev("Nope"))).rejects.toThrow(/only view/);
    const e = await createEvent(u.dee!, ev("Retro"));
    expect((await titles("ben")).sort()).toEqual(["Planning", "Retro"]);
    await updateEvent(u.dee!, e.id, ev("Retro (moved)"));
    await deleteEvent(u.dee!, e.id, null);
    expect(await titles("ben")).toEqual(["Planning"]);
  });

  it("has no owner: no guests, no sharing, no reminders", async () => {
    await setGroupCalendar(await adminContext(u.ann!), teamId, "edit");
    await expect(createEvent(u.ben!, ev("With guest", { attendees: [{ email: "x@far.example", status: "needs_action" }] }))).rejects.toThrow(/owner can invite/);
    await expect(shareCalendar(u.ben!, calId, { email: "ann@gc.test", permission: "view" })).rejects.toThrow(/Only the owner/);
    const cal = (await getDb().query.calendars.findFirst({ where: eq(schema.calendars.id, calId) }))!;
    expect(cal).toMatchObject({ userId: null, groupId: teamId, name: "Team" });
  });

  it("follows membership and each person can hide it", async () => {
    await setSharedVisible(u.ben!, calId, false);
    expect(await titles("ben")).toEqual([]);
    expect(await titles("cy")).toEqual(["Planning"]);
    await setSharedVisible(u.ben!, calId, true);
    expect(await titles("ben")).toEqual(["Planning"]);
    await expect(setSharedVisible(u.ann!, calId, false)).rejects.toThrow();

    await getDb().delete(schema.mailGroupNested).where(eq(schema.mailGroupNested.groupId, teamId));
    expect(await level("cy")).toBeNull();
    await addMembers(await adminContext(u.ann!), teamId, [mbOf.ann!], "member");
    expect(await titles("ann")).toEqual(["Planning"]);
  });

  it("turning it off hides it, on again brings it back; deleting the group removes it", async () => {
    const ctx = await adminContext(u.ann!);
    await setGroupCalendar(ctx, teamId, "off");
    expect(await level("ben")).toBeNull();
    expect(await titles("ben")).toEqual([]);
    await setGroupCalendar(ctx, teamId, "edit");
    expect(await titles("ben")).toEqual(["Planning"]);
    await getDb().delete(schema.mailGroups).where(eq(schema.mailGroups.id, teamId));
    expect(await getDb().query.calendars.findFirst({ where: eq(schema.calendars.id, calId) })).toBeUndefined();
  });
});
