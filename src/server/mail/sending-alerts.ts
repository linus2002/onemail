/**
 * Telling an organization's administrators that its mail can't leave: no worker running (the web process notices,
 * when someone looks at the sending status), or outgoing mail held by the server's relay (the worker notices, when a
 * delivery is held: its settings are incomplete, or the relay refused our login or sender). Once a day per
 * organization and problem, so a long outage doesn't flood their notifications.
 *
 * Relay problems are a server setting the organization's ordinary administrators can't change: only the organization
 * whose mail is held is told (deliverRemote passes the sender's organization), and only its super administrators
 * (who run the server in a self-hosted setup); its administrators when it has no active super administrator.
 * Fixed English texts: client/apps/server-messages.ts FIXED / PATTERNS translates them.
 */
import { and, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db";
import { publish } from "../platform/realtime";
import { claimOnce } from "./once";

export const ADMIN_WORKER_DOWN = "Mail can't be sent: the sending service (worker) isn't running";
export const ADMIN_RELAY_PAUSED = "Outgoing mail is paused: the server's relay settings are incomplete";
export const ADMIN_RELAY_REFUSED = "Outgoing mail is paused: the mail relay refused the server's login or sender address";
export const ADMIN_SEE_STATUS = "Check Admin console → Status for details.";
export const ADMIN_RELAY_REFUSED_HELP = "Check the relay user name and password (SMTP_RELAY_USER, SMTP_RELAY_PASS) and which sender addresses the relay allows. Held mail is tried again every few minutes.";
/** The relay's own answer, after ADMIN_RELAY_REFUSED_HELP (a PATTERNS entry in server-messages.ts). */
export const relayRefusedBody = (detail?: string) => (detail ? `${ADMIN_RELAY_REFUSED_HELP} The relay answered: ${detail.replace(/[\r\n]+/g, " ").slice(0, 500)}` : ADMIN_RELAY_REFUSED_HELP);

type Problem = "worker" | "relay" | "relay_refused";

/**
 * Tells the organization's administrators about a problem, once a day: true when this call told them. The daily claim
 * and the notifications commit together, so a failure leaves nobody claimed-but-untold (the next call tries again).
 */
export async function alertAdminsOnce(orgId: string, problem: Problem, now = new Date(), detail?: string): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  const title = problem === "worker" ? ADMIN_WORKER_DOWN : problem === "relay" ? ADMIN_RELAY_PAUSED : ADMIN_RELAY_REFUSED;
  const body = problem === "relay_refused" ? relayRefusedBody(detail) : ADMIN_SEE_STATUS;
  return getDb().transaction(async (tx) => {
    if (!(await claimOnce(`sending-alert:${problem}:${orgId}:${day}`, tx))) return false;
    const admins = await tx.select({ userId: schema.orgMembers.userId, role: schema.orgMembers.role }).from(schema.orgMembers)
      .where(and(eq(schema.orgMembers.orgId, orgId), inArray(schema.orgMembers.role, ["super_admin", "admin"]), eq(schema.orgMembers.status, "active")));
    const supers = admins.filter((a) => a.role === "super_admin");
    const told = problem !== "worker" && supers.length ? supers : admins;
    if (told.length) await tx.insert(schema.notifications).values(told.map((a) => ({ userId: a.userId, kind: "admin.sending_stopped", title, body, link: null })));
    for (const a of told) await publish({ type: "notification", userId: a.userId, title }, tx);
    return true;
  });
}
