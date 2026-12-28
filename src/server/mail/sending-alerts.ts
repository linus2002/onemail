/**
 * Telling an organization's administrators that its mail can't leave: no worker running (the web process notices,
 * when someone looks at the sending status), or outgoing mail held by the server's relay (the worker notices, when a
 * delivery is held: its settings are incomplete, or the relay refused our login or sender). Once a day per
 * organization and problem, so a long outage doesn't flood their notifications.
 *
 * Relay problems are a server setting the organization's ordinary administrators can't change: only the organization
 * whose mail is held is told (deliverRemote passes the sender's organization), and only its super administrators;
 * its administrators when it has no active super administrator. On a shared server they are tenants, not the
 * operator: they get a plain note (ADMIN_RELAY_HELD), never the relay's answer or the setting names. Those go to the
 * server log and, when OPERATOR_EMAIL is set, by email to the operator (alertOperatorOnce), once a day.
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
/** What an organization's administrators are told about relay problems (the server's settings, not theirs). */
export const ADMIN_RELAY_HELD = "Outgoing mail is temporarily held by the server; the server operator has been notified";
export const ADMIN_RELAY_HELD_BODY = "Held mail is sent automatically once the server can send again. Nothing needs to be changed in your organization.";
export const ADMIN_RELAY_REFUSED_HELP = "Check the relay user name and password (SMTP_RELAY_USER, SMTP_RELAY_PASS) and which sender addresses the relay allows. Held mail is tried again every few minutes.";
/** The relay's own answer, after ADMIN_RELAY_REFUSED_HELP: for the operator (OPERATOR_EMAIL), not organizations. */
export const relayRefusedBody = (detail?: string) => (detail ? `${ADMIN_RELAY_REFUSED_HELP} The relay answered: ${detail.replace(/[\r\n]+/g, " ").slice(0, 500)}` : ADMIN_RELAY_REFUSED_HELP);

type Problem = "worker" | "relay" | "relay_refused";

/**
 * Tells the organization's administrators about a problem, once a day: true when this call told them. The daily claim
 * and the notifications commit together, so a failure leaves nobody claimed-but-untold (the next call tries again).
 */
export async function alertAdminsOnce(orgId: string, problem: Problem, now = new Date(), detail?: string): Promise<boolean> {
  const day = now.toISOString().slice(0, 10);
  const title = problem === "worker" ? ADMIN_WORKER_DOWN : ADMIN_RELAY_HELD;
  const body = problem === "worker" ? ADMIN_SEE_STATUS : ADMIN_RELAY_HELD_BODY;
  const told = await getDb().transaction(async (tx) => {
    if (!(await claimOnce(`sending-alert:${problem}:${orgId}:${day}`, tx))) return false;
    const admins = await tx.select({ userId: schema.orgMembers.userId, role: schema.orgMembers.role }).from(schema.orgMembers)
      .where(and(eq(schema.orgMembers.orgId, orgId), inArray(schema.orgMembers.role, ["super_admin", "admin"]), eq(schema.orgMembers.status, "active")));
    const supers = admins.filter((a) => a.role === "super_admin");
    const recipients = problem !== "worker" && supers.length ? supers : admins;
    if (recipients.length) await tx.insert(schema.notifications).values(recipients.map((a) => ({ userId: a.userId, kind: "admin.sending_stopped", title, body, link: null })));
    for (const a of recipients) await publish({ type: "notification", userId: a.userId, title }, tx);
    return true;
  });
  // Relay problems: the operator gets the details (log, OPERATOR_EMAIL); the organization only the plain note above.
  if (problem !== "worker") await alertOperatorOnce(problem, detail, now).catch((e: unknown) => console.error("[sending-alerts] could not tell the operator", e));
  return told;
}

/**
 * The operator (whoever runs the server; OPERATOR_EMAIL, optional) is told what holds outgoing mail, with the relay's
 * own answer, once a day per problem for the whole server: in the server log, and by email when OPERATOR_EMAIL is
 * set (deliverRemote also logs every refusal). The email goes like a password reset (system
 * mail): to a mailbox on this server it arrives even while the relay refuses us; to an outside address it waits like
 * any other mail, so a local address is the better choice. True when this call emailed.
 */
export async function alertOperatorOnce(problem: "relay" | "relay_refused", detail?: string, now = new Date()): Promise<boolean> {
  const title = problem === "relay" ? ADMIN_RELAY_PAUSED : ADMIN_RELAY_REFUSED;
  const text = problem === "relay" ? (detail ?? ADMIN_SEE_STATUS) : relayRefusedBody(detail);
  const key = `operator-alert:${problem}:${now.toISOString().slice(0, 10)}`;
  if (!(await claimOnce(key))) return false;
  console.error(`[sending-alerts] ${title}. ${text}`);
  const to = (process.env.OPERATOR_EMAIL ?? "").trim();
  if (!to) return false;
  try {
    const { queueAccountEmail } = await import("../auth/recovery");
    await queueAccountEmail(null, to, `[Bishnoi] ${title}`, [text, "", "Organizations whose mail is held were told only that it is held by the server."]);
    return true;
  } catch (e) {
    const { releaseOnce } = await import("./once");
    await releaseOnce(key).catch(() => undefined);
    throw e;
  }
}
