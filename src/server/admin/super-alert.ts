/**
 * Telling the organization's super admin about a sensitive change another administrator made (where the
 * organization's mail is copied to, where directory passwords are checked): a notification in the app and an
 * email to their own address, so a change made behind their back is noticed. Titles are fixed English texts
 * (with values) that client/apps/server-messages.ts PATTERNS translates.
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db";
import { publish } from "../platform/realtime";
import { queueAccountEmail } from "../auth/recovery";

export async function alertSuperAdmins(orgId: string, a: { kind: string; title: string; body: string; actorUserId?: string | null }) {
  const db = getDb();
  const supers = await db.select({ userId: schema.users.id, email: schema.users.email }).from(schema.orgMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.orgMembers.userId))
    .where(and(eq(schema.orgMembers.orgId, orgId), eq(schema.orgMembers.role, "super_admin"), eq(schema.orgMembers.status, "active")));
  for (const s of supers) {
    await db.insert(schema.notifications).values({ userId: s.userId, kind: a.kind, title: a.title, body: a.body, link: null });
    await publish({ type: "notification", userId: s.userId, title: a.title }).catch(() => undefined);
    // Their own change: the notification is enough.
    if (s.userId !== a.actorUserId) await queueAccountEmail(orgId, s.email, a.title, [a.title, "", a.body]).catch((e: unknown) => console.error("[super-alert] email failed:", e));
  }
}

/** The display name and address of whoever made a change, for alert texts. */
export async function actorLabel(userId: string): Promise<string> {
  const u = await getDb().query.users.findFirst({ where: eq(schema.users.id, userId), columns: { displayName: true, email: true } });
  return u ? `${u.displayName} <${u.email}>` : "an administrator";
}
