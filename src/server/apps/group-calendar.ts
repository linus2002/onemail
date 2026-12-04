/**
 * Group calendars: an admin gives a group a calendar that every member sees in
 * Calendar, next to their own and shared calendars.
 *
 * - The calendar belongs to the group (calendars.group_id; user_id is null), so it
 *   doesn't depend on any one person and is deleted with the group.
 * - Members (also through groups inside the group, people who join later) can view it
 *   or add and change events, as the admin chooses; the group's moderators always can.
 *   Access is computed from membership, so changes from the console, SCIM or directory
 *   sync apply at once.
 * - Nobody "owns" it: guests can't be invited to its events, it can't be shared further,
 *   and it sends no reminders (reminders are personal). Turning it off hides it from
 *   everyone; turning it on again brings the events back.
 * - Each person can hide it from their own list.
 */
import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError, notFound } from "../platform/errors";
import { audit } from "../platform/audit";
import { memberGroupsSql } from "../mail/group-archive";
import type { AdminCtx } from "../admin/admin";

export type GroupCalendarRow = {
  calendar: typeof schema.calendars.$inferSelect; permission: "view" | "edit"; visible: boolean; ownerName: string; ownerEmail: string;
};

/** Group calendars the person can see, with what they may do, in the shape of calendars shared with them. */
export async function groupCalendarsFor(userId: string): Promise<GroupCalendarRow[]> {
  const db = getDb();
  const res = await db.execute<{ id: string; access: "view" | "edit"; moderator: boolean; name: string; address: string; hidden: boolean }>(sql`${memberGroupsSql(userId)}
    select c.id, g.calendar_access as access, g.name, g.address::text as address,
      exists (select 1 from mail_group_members gm join mailbox_access ma on ma.mailbox_id = gm.mailbox_id and ma.permission = 'owner'
        join mailboxes own on own.id = gm.mailbox_id and own.disabled_at is null
        where gm.group_id = g.id and gm.role = 'moderator' and ma.user_id = ${userId}) as moderator,
      exists (select 1 from group_calendar_hidden h where h.calendar_id = c.id and h.user_id = ${userId}) as hidden
    from calendars c join mail_groups g on g.id = c.group_id
    where g.calendar_access is not null and g.id in (select group_id from mine)
    order by g.name`);
  if (!res.rows.length) return [];
  const cals = await db.select().from(schema.calendars).where(sql`${schema.calendars.id} in (${sql.join(res.rows.map((r) => sql`${r.id}`), sql`, `)})`);
  return res.rows.flatMap((r) => {
    const calendar = cals.find((c) => c.id === r.id);
    return calendar ? [{ calendar, permission: r.moderator ? "edit" as const : r.access, visible: !r.hidden, ownerName: r.name, ownerEmail: r.address }] : [];
  });
}

/** What the person may do with a group calendar, or null when they can't see it. */
export async function groupCalendarLevel(userId: string, calendarId: string): Promise<"view" | "edit" | null> {
  return (await groupCalendarsFor(userId)).find((c) => c.calendar.id === calendarId)?.permission ?? null;
}

export async function setGroupCalendarHidden(userId: string, calendarId: string, hidden: boolean) {
  if (!(await groupCalendarLevel(userId, calendarId))) throw notFound("Calendar");
  const H = schema.groupCalendarHidden;
  if (hidden) await getDb().insert(H).values({ calendarId, userId }).onConflictDoNothing();
  else await getDb().delete(H).where(and(eq(H.calendarId, calendarId), eq(H.userId, userId)));
  return { ok: true };
}

/** Admin: off, or on with members viewing or editing. */
export async function setGroupCalendar(ctx: AdminCtx, groupId: string, access: "off" | "view" | "edit") {
  const db = getDb();
  const g = await db.query.mailGroups.findFirst({ where: and(eq(schema.mailGroups.id, groupId), eq(schema.mailGroups.orgId, ctx.orgId)) });
  if (!g) throw notFound("Group");
  await db.transaction(async (tx) => {
    if (access !== "off" && !(await tx.query.calendars.findFirst({ where: eq(schema.calendars.groupId, g.id) }))) {
      await tx.insert(schema.calendars).values({ groupId: g.id, name: g.name, color: "#0891b2" });
    }
    await tx.update(schema.mailGroups).set({ calendarAccess: access === "off" ? null : access }).where(eq(schema.mailGroups.id, g.id));
  });
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.group.calendar", targetType: "group", targetId: g.id, meta: { address: g.address, access } });
  return { calendar: access };
}

/** Keeps the calendar's name in step with the group's. */
export async function renameGroupCalendar(groupId: string, name: string) {
  await getDb().update(schema.calendars).set({ name }).where(eq(schema.calendars.groupId, groupId));
}

export const notOwnerOfGroupCalendar = () => new AppError("forbidden", "Group calendars are managed by an admin in the group's settings");
