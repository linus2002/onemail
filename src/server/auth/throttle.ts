/**
 * Failed sign-in throttling, shared by web sign-in (service.ts) and mail apps (access/auth.ts).
 *
 * - Race-safe: every attempt is written to login_events *before* the password is checked, and
 *   the limits count that row too. Parallel attempts each see the others, so a burst can't slip
 *   past the limit while earlier attempts are still being checked.
 * - Three limits inside a 15-minute window:
 *     (address, client IP)  8 failures: stops guessing from one place without locking the owner out
 *                           everywhere (they can still sign in from their own network);
 *     address              50 failures from any number of places: a distributed attack locks the account;
 *     client IP            30 failures across all addresses: stops one source spraying many accounts.
 *   The first two count only failures since the address's last successful sign-in (or password reset).
 *   When the client's address isn't known (TRUST_PROXY=0, see api/http.ts) the pair limit isn't used: every
 *   unknown-address failure would count as the same "place", so anyone could lock any account with 8 wrong
 *   passwords. Those attempts get the per-address limit and a growing delay instead (UNKNOWN_IP_DELAY_MS).
 * - Web sign-in and mail apps (IMAP / POP / SMTP) are counted separately (`channel`), so a mail app
 *   with an old password doesn't lock its owner out of the web, and the reverse. A signed-in person confirming
 *   their password has a channel of its own ("confirm"): only their own sessions add to it, so anonymous wrong
 *   passwords (whose client address may be unknown too) can't block their password change or security setup.
 * - A mail app refused by a rule after giving the right password (two-factor or password expiry required by the
 *   organization, app password needed, suspended, mail-app access off, ...) is logged but not counted: phones retry
 *   such refusals constantly, and counting them locked a whole office behind one NAT address out (POLICY_REFUSAL).
 * - The delay runs after the attempt has left the address's queue, and the queue is short (MAX_QUEUED_PER_ADDRESS):
 *   a flood on one address is refused at once instead of piling up requests that each wait for the ones before.
 */
import { sql } from "drizzle-orm";
import { getDb, schema } from "../db";
import { AppError } from "../platform/errors";

export type SignInChannel = "web" | "mail" | "confirm";

export const SIGNIN_WINDOW_MS = 15 * 60_000;
export const MAX_FAILURES_PER_ADDRESS_IP = 8;
export const MAX_FAILURES_PER_ADDRESS = 50;
export const MAX_FAILURES_PER_IP = 30;
/** Per failure already counted for the address, when the client's address is unknown (capped at 5 s). */
export const UNKNOWN_IP_DELAY_MS = 250;
/** Attempts on one address waiting in this process at once; more are refused straight away. */
export const MAX_QUEUED_PER_ADDRESS = 10;
export const TOO_MANY_SIGNIN_ATTEMPTS = "Too many failed sign-in attempts. Try again in 15 minutes.";

/** In-flight attempts are recorded with this reason until they finish. */
const PENDING = "pending";

/**
 * Mail-app refusals that come after the password was checked and found right (reasons are "<protocol>:<reason>",
 * access/auth.ts): kept in the sign-in history, left out of the failure counts.
 */
export const POLICY_REFUSAL = /^[a-z]+:(app_password_required|mfa_required|password_expired|password_change_required|sso_required|ip_blocked|disabled|no_mailbox|status_[a-z_]+)$/;
const failed = sql`not l.success and coalesce(l.reason, '') !~ ${POLICY_REFUSAL.source}`;

export interface SignInAttempt {
  /** False when a limit is reached: refuse without checking the password. The attempt is not kept. */
  allowed: boolean;
  /** Records the outcome. keep = false drops the row (successful mail-app sign-ins are logged at most hourly). */
  finish(outcome: { success: boolean; reason?: string | null; userId?: string | null; keep?: boolean }): Promise<void>;
}

/**
 * Attempts on one address in this process wait their turn here, before taking a database connection: a burst
 * for one address would otherwise fill the whole connection pool with transactions queued on the lock below.
 */
const addressQueues = new Map<string, Promise<void>>();
const queued = new Map<string, number>();
async function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  queued.set(key, (queued.get(key) ?? 0) + 1);
  try { return await inTurn(key, fn); } finally {
    const n = (queued.get(key) ?? 1) - 1;
    if (n > 0) queued.set(key, n); else queued.delete(key);
  }
}
async function inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = addressQueues.get(key) ?? Promise.resolve();
  let done!: () => void;
  const mine = new Promise<void>((r) => { done = r; });
  const tail = prev.then(() => mine);
  addressQueues.set(key, tail);
  try {
    await prev;
    return await fn();
  } finally {
    done();
    if (addressQueues.get(key) === tail) addressQueues.delete(key);
  }
}

type AttemptInput = {
  email: string; ip: string | null; channel: SignInChannel; userAgent?: string | null;
  /** A signed-in person confirming their password: no address to go by, but the pair limit still applies to them. */
  signedIn?: boolean;
};

const refused: SignInAttempt = { allowed: false, finish: async () => undefined };

export async function beginSignInAttempt(a: AttemptInput): Promise<SignInAttempt> {
  const key = `${a.channel}:${a.email.toLowerCase()}`;
  // A flood on this address: refused without queueing (each queued attempt would hold its request open).
  if ((queued.get(key) ?? 0) >= MAX_QUEUED_PER_ADDRESS) return refused;
  const { attempt, delayMs } = await oneAtATime(key, async () => {
    try {
      return await recordSignInAttempt(a);
    } catch (e) {
      // 55P03: waited too long for this address's lock (a flood of attempts from other processes). Refused like any
      // attempt over the limit, rather than a server error or a raw database message in mail apps.
      if ((e as { code?: unknown })?.code === "55P03" || (e as { cause?: { code?: unknown } })?.cause?.code === "55P03") return { attempt: refused, delayMs: 0 };
      throw e;
    }
  });
  // Outside the queue: the next attempt is counted meanwhile (and refused once over the limit) instead of waiting.
  if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
  return attempt;
}

async function recordSignInAttempt(a: AttemptInput): Promise<{ attempt: SignInAttempt; delayMs: number }> {
  const db = getDb();
  const le = schema.loginEvents;
  const window = sql`now() - make_interval(secs => ${SIGNIN_WINDOW_MS / 1000})`;
  // Attempts on the same address are recorded and counted one at a time (a lock held until this transaction ends):
  // otherwise a burst of parallel attempts each counts all the others, every one is refused and dropped, and the
  // limit stops meaning a fixed number of tries.
  const { id, rows } = await db.transaction(async (tx) => {
    // Other app processes (mail access, DAV) queue on the same address here; a wait longer than this means a flood,
    // and the attempt fails rather than holding a connection.
    await tx.execute(sql`set local lock_timeout = '5s'`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"signin:" + a.email.toLowerCase()}))`);
    const [row] = await tx.insert(le).values({
      email: a.email, success: false, reason: PENDING, ip: a.ip, channel: a.channel, userAgent: a.userAgent?.slice(0, 500) ?? null,
    }).returning({ id: le.id });
    const counted = await tx.execute<{ pair: number; account: number; per_ip: number }>(sql`
    with s as (
      select greatest(${window}, coalesce((select max(created_at) from login_events where email = ${a.email} and success), '-infinity'::timestamptz)) as since
    )
    select
      (select count(*)::int from login_events l, s where l.email = ${a.email} and l.channel = ${a.channel} and ${failed} and l.created_at > s.since
         and l.ip is not distinct from ${a.ip}) as pair,
      (select count(*)::int from login_events l, s where l.email = ${a.email} and l.channel = ${a.channel} and ${failed} and l.created_at > s.since) as account,
      (select count(*)::int from login_events l where ${a.ip}::text is not null and l.ip = ${a.ip} and l.channel = ${a.channel} and ${failed}
         and l.created_at > ${window}) as per_ip`);
    const c0 = counted.rows[0] ?? { pair: 0, account: 0, per_ip: 0 };
    const ok = withinLimits(c0, a);
    // Refused attempts aren't kept (they would extend the address's lockout for everyone else): removed before the
    // lock is released, so the next attempt doesn't count them.
    if (!ok) await tx.delete(le).where(sql`${le.id} = ${row!.id}`);
    return { id: row!.id, rows: counted.rows };
  });
  const c = rows[0] ?? { pair: 0, account: 0, per_ip: 0 };
  const allowed = withinLimits(c, a);
  // Without a client address the pair limit is off: each earlier failure slows the next try down instead.
  const delayMs = allowed && !a.ip && !a.signedIn && c.account > 1 ? Math.min(5000, (c.account - 1) * UNKNOWN_IP_DELAY_MS) : 0;
  const drop = () => db.delete(le).where(sql`${le.id} = ${id}`).then(() => undefined);
  if (!allowed) return { attempt: refused, delayMs: 0 }; // already removed inside the transaction
  return {
    delayMs,
    attempt: {
      allowed,
      async finish(o) {
        if (o.success && o.keep === false) return drop();
        await db.update(le).set({ success: o.success, reason: o.reason ?? null, userId: o.userId ?? null }).where(sql`${le.id} = ${id}`);
      },
    },
  };
}

/** The counts include this attempt, hence "<=". */
function withinLimits(c: { pair: number; account: number; per_ip: number }, a: AttemptInput) {
  const pairApplies = Boolean(a.ip) || a.signedIn;
  return (!pairApplies || c.pair <= MAX_FAILURES_PER_ADDRESS_IP) && c.account <= MAX_FAILURES_PER_ADDRESS && c.per_ip <= MAX_FAILURES_PER_IP;
}

/**
 * A signed-in person re-entering their current password (to change it, or to confirm a sensitive change). Counted
 * on a channel of its own ("confirm", with the usual limits), so a stolen session can't be used to guess the password
 * without limit, and anonymous wrong passwords elsewhere don't block it. A correct
 * password isn't logged (it isn't a sign-in); a wrong one shows in the login history as a wrong password.
 */
export async function checkCurrentPassword(user: { id: string; email: string }, check: () => Promise<boolean>): Promise<boolean> {
  const attempt = await beginSignInAttempt({ email: user.email, ip: null, channel: "confirm", userAgent: "Password confirmation (signed in)", signedIn: true });
  if (!attempt.allowed) throw new AppError("rate_limited", TOO_MANY_SIGNIN_ATTEMPTS);
  let ok: boolean;
  try { ok = await check(); } catch (e) { await attempt.finish({ success: false, reason: "directory_unavailable", userId: user.id }); throw e; }
  await attempt.finish(ok ? { success: true, keep: false } : { success: false, reason: "bad_credentials", userId: user.id });
  return ok;
}

/** Sign-in history older than this is removed by purgeLoginEvents (for the maintenance job). */
export const LOGIN_EVENTS_RETENTION_DAYS = 180;

export async function purgeLoginEvents(days = LOGIN_EVENTS_RETENTION_DAYS): Promise<number> {
  const { rowCount } = await getDb().execute(sql`delete from login_events where created_at < now() - make_interval(days => ${days})`);
  return rowCount ?? 0;
}
