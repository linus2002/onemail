/**
 * Groups: nested groups, members outside the organization, and moderation.
 *  - Members: the group's mailboxes plus those of groups inside it (any depth, loops ignored);
 *    outside members get the message relayed (envelope sender = the group, like a mailing list).
 *  - Moderated groups: mail from anyone but a moderator is held; moderators are notified and
 *    approve (it's delivered as if just sent) or reject it.
 */
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { getDb, schema, type DBOrTx } from "../db";
import { AppError, notFound } from "../platform/errors";
import { enqueue } from "../platform/jobs";
import { publish } from "../platform/realtime";
import { blobStore } from "../platform/storage";
import { audit } from "../platform/audit";

const MAX_DEPTH = 5;

/** Every mailbox and outside address a group reaches, through nested groups too. */
export async function expandGroup(groupId: string): Promise<{ mailboxIds: string[]; external: string[] }> {
  const db = getDb();
  const seen = new Set<string>([groupId]);
  let frontier = [groupId];
  const groups = [groupId];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length; depth++) {
    const kids = await db.select({ id: schema.mailGroupNested.memberGroupId }).from(schema.mailGroupNested).where(inArray(schema.mailGroupNested.groupId, frontier));
    frontier = kids.map((k) => k.id).filter((id) => !seen.has(id));
    for (const id of frontier) { seen.add(id); groups.push(id); }
  }
  const members = await db.select({ id: schema.mailboxes.id }).from(schema.mailGroupMembers)
    .innerJoin(schema.mailboxes, eq(schema.mailboxes.id, schema.mailGroupMembers.mailboxId))
    .where(and(inArray(schema.mailGroupMembers.groupId, groups), isNull(schema.mailboxes.disabledAt)));
  const ext = await db.select({ email: schema.mailGroupExternalMembers.email }).from(schema.mailGroupExternalMembers).where(inArray(schema.mailGroupExternalMembers.groupId, groups));
  return { mailboxIds: [...new Set(members.map((m) => m.id))], external: [...new Set(ext.map((e) => e.email.toLowerCase()))] };
}

/** Holds a message for a moderated group and tells its moderators. */
export async function holdForGroup(group: { id: string; orgId: string }, rawBlobKey: string, info: { mailFrom: string | null; from: string | null; subject: string; snippet: string }, tx?: DBOrTx) {
  const db = tx ?? getDb();
  const [held] = await db.insert(schema.mailGroupHeld).values({ groupId: group.id, rawBlobKey, mailFrom: info.mailFrom, fromAddress: info.from, subject: info.subject.slice(0, 998), snippet: info.snippet.slice(0, 300) }).returning();
  const g = await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, group.id) });
  for (const userId of await moderatorUserIds(group.id, db)) {
    const title = `Waiting for approval in ${g?.name ?? "a group"}: ${info.subject || "(no subject)"}`;
    await db.insert(schema.notifications).values({ userId, kind: "group.held", title, body: info.from ?? "", link: null });
    await publish({ type: "notification", userId, title }, tx);
  }
  return held!;
}

async function moderatorUserIds(groupId: string, db: DBOrTx = getDb()): Promise<string[]> {
  const rows = await db.select({ userId: schema.mailboxAccess.userId }).from(schema.mailGroupMembers)
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.mailboxId, schema.mailGroupMembers.mailboxId), eq(schema.mailboxAccess.permission, "owner")))
    .where(and(eq(schema.mailGroupMembers.groupId, groupId), eq(schema.mailGroupMembers.role, "moderator")));
  return [...new Set(rows.map((r) => r.userId))];
}

/** Held mail of the groups this person moderates, not decided yet. */
export async function heldForModerator(userId: string) {
  const db = getDb();
  const mine = await db.select({ groupId: schema.mailGroupMembers.groupId }).from(schema.mailGroupMembers)
    .innerJoin(schema.mailboxAccess, and(eq(schema.mailboxAccess.mailboxId, schema.mailGroupMembers.mailboxId), eq(schema.mailboxAccess.userId, userId), eq(schema.mailboxAccess.permission, "owner")))
    .where(eq(schema.mailGroupMembers.role, "moderator"));
  if (!mine.length) return [];
  return db.select({ id: schema.mailGroupHeld.id, groupName: schema.mailGroups.name, groupAddress: schema.mailGroups.address, from: schema.mailGroupHeld.fromAddress, subject: schema.mailGroupHeld.subject, snippet: schema.mailGroupHeld.snippet, createdAt: schema.mailGroupHeld.createdAt })
    .from(schema.mailGroupHeld).innerJoin(schema.mailGroups, eq(schema.mailGroups.id, schema.mailGroupHeld.groupId))
    .where(and(inArray(schema.mailGroupHeld.groupId, [...new Set(mine.map((m) => m.groupId))]), isNull(schema.mailGroupHeld.decision)))
    .orderBy(desc(schema.mailGroupHeld.createdAt)).limit(200);
}

export async function decideHeld(userId: string, heldId: string, decision: "approved" | "rejected") {
  const db = getDb();
  const held = await db.query.mailGroupHeld.findFirst({ where: eq(schema.mailGroupHeld.id, heldId) });
  if (!held || !(await moderatorUserIds(held.groupId)).includes(userId)) throw notFound("Held message");
  // Claim it first, so two moderators can't both approve (and deliver twice).
  const [claimed] = await db.update(schema.mailGroupHeld).set({ decision, decidedBy: userId, decidedAt: new Date() }).where(and(eq(schema.mailGroupHeld.id, held.id), isNull(schema.mailGroupHeld.decision))).returning();
  if (!claimed) throw new AppError("conflict", "Another moderator has already decided");
  const group = (await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, held.groupId) }))!;
  if (decision === "approved") {
    const { ingestRaw } = await import("./ingest");
    // The moderator vouches for it: no new spam or posting checks for this group.
    await ingestRaw(await blobStore().get(held.rawBlobKey), { mailFrom: held.mailFrom ?? "", rcptTo: [group.address] }, { authenticator: async () => ({}), bypassSpam: true, approvedGroupId: group.id });
  }
  await audit({ orgId: group.orgId, actorUserId: userId, action: `group.held_${decision}`, targetType: "group", targetId: group.id, meta: { subject: held.subject, from: held.fromAddress } });
  return { ok: true };
}

/** Relay to outside members (job group.relay). */
export async function queueRelay(groupAddress: string, rawBlobKey: string, to: string[], seal?: { auth: Record<string, string>; mailFrom: string | null; headerFrom: string | null; loopTag?: string }, tx?: DBOrTx) {
  if (to.length) await enqueue("group.relay", { from: groupAddress, rawKey: rawBlobKey, to, ...(seal ?? {}) }, { maxAttempts: 10, tx });
}

// ---------------------------------------------------------------- admin: settings, outside members, nested groups
export const groupExtrasSchema = z.object({
  moderated: z.boolean().optional(),
  addExternal: z.array(z.string().trim().toLowerCase().email()).max(200).optional(),
  removeExternal: z.array(z.string().trim().toLowerCase().email()).max(200).optional(),
  addGroups: z.array(z.string().uuid()).max(50).optional(),
  removeGroups: z.array(z.string().uuid()).max(50).optional(),
});

export async function updateGroupExtras(ctx: { orgId: string; userId: string }, groupId: string, raw: unknown) {
  const v = groupExtrasSchema.parse(raw);
  const db = getDb();
  const g = await db.query.mailGroups.findFirst({ where: and(eq(schema.mailGroups.id, groupId), eq(schema.mailGroups.orgId, ctx.orgId)) });
  if (!g) throw notFound("Group");
  if (v.moderated !== undefined) await db.update(schema.mailGroups).set({ moderated: v.moderated }).where(eq(schema.mailGroups.id, g.id));
  if (v.addExternal?.length) {
    const orgDomains = new Set((await db.select({ name: schema.domains.name }).from(schema.domains).where(eq(schema.domains.orgId, ctx.orgId))).map((d) => d.name.toLowerCase()));
    const inside = v.addExternal.filter((e) => orgDomains.has(e.slice(e.lastIndexOf("@") + 1)));
    if (inside.length) throw new AppError("invalid_input", `${inside[0]} is in your organization: add the person as a member instead`);
    await db.insert(schema.mailGroupExternalMembers).values(v.addExternal.map((email) => ({ groupId: g.id, email }))).onConflictDoNothing();
  }
  if (v.removeExternal?.length) await db.delete(schema.mailGroupExternalMembers).where(and(eq(schema.mailGroupExternalMembers.groupId, g.id), inArray(schema.mailGroupExternalMembers.email, v.removeExternal)));
  for (const child of v.addGroups ?? []) {
    if (child === g.id) throw new AppError("invalid_input", "A group can't include itself");
    const c = await db.query.mailGroups.findFirst({ where: and(eq(schema.mailGroups.id, child), eq(schema.mailGroups.orgId, ctx.orgId)) });
    if (!c) throw notFound("Group");
    // No loops: the child must not already (indirectly) include this group.
    const reach = await reachableGroups(child);
    if (reach.has(g.id)) throw new AppError("invalid_input", `${c.name} already includes ${g.name}, so it can't go inside it`);
    await db.insert(schema.mailGroupNested).values({ groupId: g.id, memberGroupId: child }).onConflictDoNothing();
  }
  if (v.removeGroups?.length) await db.delete(schema.mailGroupNested).where(and(eq(schema.mailGroupNested.groupId, g.id), inArray(schema.mailGroupNested.memberGroupId, v.removeGroups)));
  await audit({ orgId: ctx.orgId, actorUserId: ctx.userId, action: "admin.group.update", targetType: "group", targetId: g.id, meta: v });
  return groupExtras(g.id);
}

async function reachableGroups(from: string): Promise<Set<string>> {
  const seen = new Set<string>([from]);
  let frontier = [from];
  for (let i = 0; i < 20 && frontier.length; i++) {
    const kids = await getDb().select({ id: schema.mailGroupNested.memberGroupId }).from(schema.mailGroupNested).where(inArray(schema.mailGroupNested.groupId, frontier));
    frontier = kids.map((k) => k.id).filter((id) => !seen.has(id));
    frontier.forEach((id) => seen.add(id));
  }
  return seen;
}

export async function groupExtras(groupId: string) {
  const db = getDb();
  const g = await db.query.mailGroups.findFirst({ where: eq(schema.mailGroups.id, groupId) });
  const external = await db.select({ email: schema.mailGroupExternalMembers.email }).from(schema.mailGroupExternalMembers).where(eq(schema.mailGroupExternalMembers.groupId, groupId));
  const nested = await db.select({ id: schema.mailGroups.id, name: schema.mailGroups.name, address: schema.mailGroups.address }).from(schema.mailGroupNested)
    .innerJoin(schema.mailGroups, eq(schema.mailGroups.id, schema.mailGroupNested.memberGroupId)).where(eq(schema.mailGroupNested.groupId, groupId));
  return { moderated: Boolean(g?.moderated), external: external.map((e) => e.email), groups: nested };
}
