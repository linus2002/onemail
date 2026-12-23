/**
 * Telling an organization's administrators that its mail can't leave: no worker running (the web process notices,
 * when someone looks at the sending status), or outgoing mail held by the relay settings (the worker notices, when a
 * delivery is held). Once a day per organization and problem, so a long outage doesn't flood their notifications.
 * Fixed English texts: client/apps/server-messages.ts FIXED translates them.
 */
import { and, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db";
import { publish } from "../platform/realtime";
import { claimOnce } from "./once";

export const ADMIN_WORKER_DOWN = "Mail can't be sent: the sending service (worker) isn't running";
export const ADMIN_RELAY_PAUSED = "Outgoing mail is paused: the server's relay settings are incomplete";
export const ADMIN_SEE_STATUS = "Check Admin console → Status for details.";

export async function alertAdminsOnce(orgId: string, problem: "worker" | "relay", now = new Date()): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  if (!(await claimOnce(`sending-alert:${problem}:${orgId}:${day}`))) return false;
  const db = getDb();
  const admins = await db.select({ userId: schema.orgMembers.userId }).from(schema.orgMembers)
    .where(and(eq(schema.orgMembers.orgId, orgId), inArray(schema.orgMembers.role, ["super_admin", "admin"]), eq(schema.orgMembers.status, "active")));
  const title = problem === "worker" ? ADMIN_WORKER_DOWN : ADMIN_RELAY_PAUSED;
  for (const a of admins) {
    await db.insert(schema.notifications).values({ userId: a.userId, kind: "admin.sending_stopped", title, body: ADMIN_SEE_STATUS, link: null });
    await publish({ type: "notification", userId: a.userId, title }).catch(() => undefined);
  }
  return true;
}
