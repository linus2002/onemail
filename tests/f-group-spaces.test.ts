import "./helpers";
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNotNull } from "drizzle-orm";
import { resetDb } from "./helpers";
import { register } from "@/server/auth/service";
import { getDb, schema } from "@/server/db";
import { hashPassword } from "@/server/security/crypto";
import { createGroup, feed } from "@/server/apps/streams";
import {
  addTaskComment, createGroupEvent, createGroupNote, createGroupTask, deleteGroupEvent, deleteGroupNote, deleteGroupTask, deleteTaskComment,
  getGroupNote, groupCalendarOverlay, listGroupEvents, listGroupNotes, listGroupTasks, myGroupTasks, rsvpGroupEvent, setGroupCalendarShown,
  taskComments, updateGroupEvent, updateGroupNote, updateGroupTask,
} from "@/server/apps/group-spaces";

let orgId: string;
let ann: string, ben: string, cat: string, dan: string, zed: string;
let groupId: string;

async function colleague(local: string, name: string) {
  const [u] = await getDb().insert(schema.users).values({ email: `${local}@space.test`, displayName: name, passwordHash: await hashPassword("a-very-strong-password") }).returning();
  await getDb().insert(schema.orgMembers).values({ orgId, userId: u!.id, role: "user" });
  return u!.id;
}
const notesFor = (userId: string) => getDb().select().from(schema.notifications).where(eq(schema.notifications.userId, userId));
const activities = async () => (await getDb().select().from(schema.streamPosts).where(and(eq(schema.streamPosts.groupId, groupId), isNotNull(schema.streamPosts.activity))).orderBy(schema.streamPosts.createdAt)).map((p) => p.activity!);

beforeAll(async () => {
  await resetDb();
  const r = await register({ orgName: "Space", domain: "space.test", localPart: "ann", displayName: "Ann Lee", password: "a-very-strong-password" }, { ip: null, userAgent: null });
  orgId = r.org.id; ann = r.user.id;
  ben = await colleague("ben", "Ben Ito");
  cat = await colleague("cat", "Cat Roy");
  dan = await colleague("dan", "Dan Wu");
  zed = (await register({ orgName: "Other", domain: "other-space.test", localPart: "zed", displayName: "Zed", password: "a-very-strong-password" }, { ip: null, userAgent: null })).user.id;
  groupId = (await createGroup(ann, { name: "Launch", description: "", memberEmails: ["ben@space.test", "dan@space.test"] })).group.id;
});

describe("group tasks", () => {
  let taskId: string;

  it("members create and assign tasks; assignees are notified and see them in their ToDo", async () => {
    const t = await createGroupTask(ben, groupId, { title: "Write the brief", priority: "high", dueAt: "2030-01-10T17:00:00Z", assignees: [ann, dan] });
    taskId = t.id;
    const list = await listGroupTasks(ann, groupId);
    expect(list).toHaveLength(1);
    expect(list[0]!.assignees.map((a) => a.name).sort()).toEqual(["Ann Lee", "Dan Wu"]);
    expect(list[0]!.createdByName).toBe("Ben Ito");
    expect((await notesFor(ann)).some((n) => n.title.includes('assigned you "Write the brief"') && n.link === `todo:${taskId}`)).toBe(true);
    expect((await notesFor(ben)).some((n) => n.title.includes("assigned you"))).toBe(false); // not their own assignment
    expect((await myGroupTasks(dan)).map((x) => x.title)).toEqual(["Write the brief"]);
    expect(await myGroupTasks(ben)).toEqual([]); // not assigned
    expect((await activities()).at(-1)).toMatchObject({ kind: "task", action: "created", title: "Write the brief" });
  });

  it("assignees must be members of the group (not other colleagues, not other organizations)", async () => {
    await expect(createGroupTask(ann, groupId, { title: "x", assignees: [cat] })).rejects.toThrow(/members of the group/);
    await expect(createGroupTask(ann, groupId, { title: "x", assignees: [zed] })).rejects.toThrow(/members of the group/);
    await expect(updateGroupTask(ann, taskId, { assignees: [ann, cat] })).rejects.toThrow(/members of the group/);
  });

  it("status changes post an activity entry and set the completion time", async () => {
    const done = await updateGroupTask(dan, taskId, { status: "done" });
    expect(done.completedAt).not.toBeNull();
    expect((await activities()).at(-1)).toMatchObject({ kind: "task", action: "status", status: "done" });
    const reopened = await updateGroupTask(dan, taskId, { status: "in_progress" });
    expect(reopened.completedAt).toBeNull();
    // The entry is in the group's feed, for every member.
    const posts = (await feed(ann, { groupId })).posts;
    expect(posts.some((p) => p.activity?.kind === "task" && p.activity.action === "status")).toBe(true);
  });

  it("comments notify the creator and assignees; only the author or a moderator deletes one", async () => {
    const c = await addTaskComment(dan, taskId, "Draft is in the shared folder");
    expect((await notesFor(ben)).some((n) => n.title.includes('commented on "Write the brief"'))).toBe(true);
    expect((await taskComments(ann, taskId)).map((x) => x.text)).toEqual(["Draft is in the shared folder"]);
    await expect(deleteTaskComment(ben, c.id)).rejects.toThrow(/Only the author or a moderator/);
    await deleteTaskComment(ann, c.id); // Ann moderates the group
    expect(await taskComments(ann, taskId)).toEqual([]);
  });

  it("non-members and other organizations can neither see nor change anything", async () => {
    await expect(listGroupTasks(cat, groupId)).rejects.toThrow(/Group not found/);
    await expect(listGroupTasks(zed, groupId)).rejects.toThrow(/Group not found/);
    await expect(updateGroupTask(cat, taskId, { status: "done" })).rejects.toThrow(/Task not found/);
    await expect(createGroupTask(zed, groupId, { title: "x" })).rejects.toThrow(/Group not found/);
    await expect(taskComments(zed, taskId)).rejects.toThrow(/Task not found/);
  });

  it("only the creator or a moderator deletes a task", async () => {
    const t = await createGroupTask(ben, groupId, { title: "Book the room" });
    await expect(deleteGroupTask(dan, t.id)).rejects.toThrow(/Only the person who added it or a moderator/);
    await deleteGroupTask(ann, t.id);
    expect((await listGroupTasks(ben, groupId)).some((x) => x.id === t.id)).toBe(false);
    expect((await activities()).at(-1)).toMatchObject({ kind: "task", action: "deleted", title: "Book the room" });
  });
});

describe("group events", () => {
  let eventId: string;

  it("creates a repeating event; members answer and see it in their Calendar overlay", async () => {
    const e = await createGroupEvent(ben, groupId, { title: "Standup", startsAt: "2030-03-04T09:00:00Z", endsAt: "2030-03-04T09:15:00Z", rrule: "FREQ=WEEKLY;COUNT=4" });
    eventId = e.id;
    await rsvpGroupEvent(ann, eventId, "accepted");
    await rsvpGroupEvent(dan, eventId, "tentative");
    const list = await listGroupEvents(ann, groupId, new Date("2030-03-01T00:00:00Z"));
    expect(list[0]!.next?.startsAt).toBe("2030-03-04T09:00:00.000Z");
    expect(list[0]!.myRsvp).toBe("accepted");
    expect(list[0]!.rsvps.map((r) => r.status).sort()).toEqual(["accepted", "tentative"]);
    expect(list[0]!.canEdit).toBe(true); // a moderator
    expect((await listGroupEvents(dan, groupId))[0]!.canEdit).toBe(false);
    const overlay = await groupCalendarOverlay(dan, new Date("2030-03-01T00:00:00Z"), new Date("2030-04-01T00:00:00Z"));
    expect(overlay.events.map((x) => x.startsAt)).toEqual(["2030-03-04T09:00:00.000Z", "2030-03-11T09:00:00.000Z", "2030-03-18T09:00:00.000Z", "2030-03-25T09:00:00.000Z"]);
    expect(overlay.events[0]).toMatchObject({ streamGroupId: groupId, myRsvp: "tentative", groupName: "Launch" });
    expect((await activities()).at(-1)).toMatchObject({ kind: "event", action: "created", title: "Standup" });
  });

  it("each member can turn a group's events off in their own Calendar", async () => {
    const range = [new Date("2030-03-01T00:00:00Z"), new Date("2030-04-01T00:00:00Z")] as const;
    await setGroupCalendarShown(dan, groupId, false);
    const off = await groupCalendarOverlay(dan, ...range);
    expect(off.events).toEqual([]);
    expect(off.groups).toEqual([expect.objectContaining({ id: groupId, visible: false })]);
    expect((await groupCalendarOverlay(ann, ...range)).events).toHaveLength(4); // not for anyone else
    await setGroupCalendarShown(dan, groupId, true);
    expect((await groupCalendarOverlay(dan, ...range)).events).toHaveLength(4);
    expect((await groupCalendarOverlay(cat, ...range)).events).toEqual([]);
    await expect(setGroupCalendarShown(cat, groupId, false)).rejects.toThrow(/Group not found/);
  });

  it("only its author or a moderator changes or deletes an event; times are checked", async () => {
    await expect(updateGroupEvent(dan, eventId, { title: "Mine now" })).rejects.toThrow(/Only the person who added this event/);
    await expect(updateGroupEvent(ben, eventId, { endsAt: "2030-03-04T08:00:00Z" })).rejects.toThrow(/End must be after start/);
    const moved = await updateGroupEvent(ben, eventId, { location: "Room 2" });
    expect(moved).toMatchObject({ location: "Room 2", rrule: "FREQ=WEEKLY;COUNT=4", title: "Standup" }); // the rest kept
    await expect(rsvpGroupEvent(cat, eventId, "accepted")).rejects.toThrow(/Event not found/);
    await expect(deleteGroupEvent(dan, eventId)).rejects.toThrow(/Only the person who added it or a moderator/);
  });
});

describe("group notes", () => {
  let noteId: string;

  it("members edit shared notes with conflict protection and an edit history line", async () => {
    const n = await createGroupNote(ann, groupId, { title: "Plan", html: "<p>v1</p><script>x()</script>" });
    noteId = n.id;
    expect(n.html).not.toContain("<script");
    const benCopy = await getGroupNote(ben, noteId);
    const danCopy = await getGroupNote(dan, noteId);
    const saved = await updateGroupNote(ben, noteId, { html: "<p>v2 by Ben</p>", baseUpdatedAt: benCopy.updatedAt.toISOString() });
    expect(saved.updatedByName).toBe("Ben Ito");
    expect(saved.createdByName).toBe("Ann Lee");
    // Dan's copy is older than Ben's save: refused, not overwritten.
    await expect(updateGroupNote(dan, noteId, { html: "<p>v2 by Dan</p>", baseUpdatedAt: danCopy.updatedAt.toISOString() })).rejects.toThrow(/changed somewhere else/);
    expect((await getGroupNote(ann, noteId)).text).toContain("v2 by Ben");
    const list = await listGroupNotes(dan, groupId);
    expect(list[0]).toMatchObject({ id: noteId, updatedByName: "Ben Ito", canDelete: false });
    // Autosaves make one activity entry, not one each.
    const noteEntries = (await activities()).filter((a) => a.kind === "note" && a.id === noteId);
    expect(noteEntries.map((a) => a.action)).toEqual(["created"]);
  });

  it("only the author or a moderator deletes a note; non-members get nothing", async () => {
    await expect(getGroupNote(cat, noteId)).rejects.toThrow(/Note not found/);
    await expect(getGroupNote(zed, noteId)).rejects.toThrow(/Note not found/);
    await expect(updateGroupNote(cat, noteId, { html: "x" })).rejects.toThrow(/Note not found/);
    await expect(deleteGroupNote(ben, noteId)).rejects.toThrow(/Only the person who added it or a moderator/);
    await deleteGroupNote(ann, noteId);
    expect(await listGroupNotes(ann, groupId)).toEqual([]);
  });
});

describe("leaving and organization isolation", () => {
  it("leaving the group ends access at once, including assigned tasks", async () => {
    const t = await createGroupTask(ann, groupId, { title: "Leaver's task", assignees: [dan] });
    const note = await createGroupNote(ann, groupId, { title: "Secret plan" });
    expect((await myGroupTasks(dan)).some((x) => x.id === t.id)).toBe(true);
    await getDb().delete(schema.streamMembers).where(and(eq(schema.streamMembers.groupId, groupId), eq(schema.streamMembers.userId, dan)));
    expect(await myGroupTasks(dan)).toEqual([]);
    await expect(listGroupTasks(dan, groupId)).rejects.toThrow(/Group not found/);
    await expect(getGroupNote(dan, note.id)).rejects.toThrow(/Note not found/);
    await expect(updateGroupTask(dan, t.id, { status: "done" })).rejects.toThrow(/Task not found/);
    expect((await groupCalendarOverlay(dan, new Date("2030-03-01T00:00:00Z"), new Date("2030-04-01T00:00:00Z"))).events).toEqual([]);
    // And the leaver no longer shows as an assignee.
    expect((await listGroupTasks(ann, groupId)).find((x) => x.id === t.id)!.assignees).toEqual([]);
  });

  it("someone no longer active in the group's organization loses access even if still listed as a member", async () => {
    await getDb().update(schema.orgMembers).set({ status: "suspended" }).where(eq(schema.orgMembers.userId, ben));
    await expect(listGroupTasks(ben, groupId)).rejects.toThrow(/Group not found/);
    await expect(createGroupNote(ben, groupId, { title: "x" })).rejects.toThrow(/Group not found/);
    await getDb().update(schema.orgMembers).set({ status: "active" }).where(eq(schema.orgMembers.userId, ben));
    expect((await listGroupTasks(ben, groupId)).length).toBeGreaterThan(0);
  });

  it("limits how fast one person creates items", async () => {
    let refused: unknown = null;
    for (let i = 0; i < 40 && !refused; i++) await createGroupNote(ann, groupId, { title: `n${i}` }).catch((e: unknown) => { refused = e; });
    expect(String(refused)).toMatch(/too often/);
  });
});
