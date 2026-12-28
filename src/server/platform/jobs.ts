/**
 * Background job + retry engine on PostgreSQL (FOR UPDATE SKIP LOCKED).
 * Enqueue is transactional (a job commits atomically with the business write),
 * with exponential backoff, dedupe keys, and stale-lock recovery.
 */
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { getDb, schema, type DBOrTx } from "../db";
import { numEnv } from "../env";

/**
 * Return { requeueAt } to run the same job again later (periodic work). The
 * next run is queued only after this one is marked done: a handler that
 * enqueues itself would collide with its own still-running row on the
 * dedupe index and be silently dropped.
 */
export type JobResult = void | { requeueAt: Date };
export type JobContext = {
  attempt: number;
  jobId: string;
  maxAttempts?: number;
  /** This is the last attempt: an error thrown now fails the job for good, so handlers settle their state first. */
  final?: boolean;
  /** Aborted when the job runs past its time limit; long handlers can check it to stop early. */
  signal?: AbortSignal;
};

/**
 * How long a job may run before its worker slot is freed and it is retried (JOB_TIMEOUT_MINUTES, 30 by
 * default). Imports, exports, migrations, syncs and backups legitimately run for hours: LONG_JOB_TIMEOUT_HOURS (6).
 */
const LONG_QUEUES = new Set(["migration.account", "mail.import_pst", "ediscovery.export", "external.sync", "directory.sync", "backup.run", "backup.restore", "blob.gc"]);
/** Queues whose jobs run for minutes at a time (imports, syncs, exports): the worker keeps slots free of them for sending. */
export function isLongQueue(queue: string): boolean {
  return LONG_QUEUES.has(queue) || queue === "maintenance";
}
export function jobTimeoutMs(queue: string): number {
  return LONG_QUEUES.has(queue)
    // A limit of 0 (or less) would time every job out at once: the default then. Fractions are fine (tests use ~100 ms).
    ? numEnv("LONG_JOB_TIMEOUT_HOURS", 6, { min: Number.MIN_VALUE }) * 3600_000
    : numEnv("JOB_TIMEOUT_MINUTES", 30, { min: Number.MIN_VALUE }) * 60_000;
}
export class JobTimeoutError extends Error {}
export type JobHandler = (payload: Record<string, unknown>, ctx: JobContext) => Promise<JobResult>;

/** Throw to fail a job immediately without further retries. */
export class PermanentJobError extends Error {}

/**
 * Throw to put the job back in the queue without counting this attempt: it is waiting for something outside
 * itself (an administrator fixing the configuration), so retrying can't use up its attempts.
 */
export class RequeueJobError extends Error {
  constructor(message: string, readonly delayMs = 5 * 60_000) { super(message); }
}

/**
 * Runs when a job of the queue has failed for good on a path where its handler couldn't settle things itself:
 * a run past its time limit, or a worker that died during the last attempt (recoverStaleJobs).
 */
export type FinalFailureHook = (payload: Record<string, unknown>, info: { jobId: string; error: string }) => Promise<void>;
const finalFailureHooks = new Map<string, FinalFailureHook>();
export function onFinalFailure(queue: string, hook: FinalFailureHook): void {
  finalFailureHooks.set(queue, hook);
}
async function finalFailure(queue: string, payload: Record<string, unknown>, jobId: string, error: string): Promise<void> {
  const hook = finalFailureHooks.get(queue);
  if (!hook) return;
  await hook(payload, { jobId, error }).catch((e: unknown) => console.error(`[jobs] final-failure handling of ${queue} ${jobId} failed:`, e));
}

/** Queues a job. False when a job with the same dedupe key is already waiting or running (nothing was queued). */
export async function enqueue(
  queue: string,
  payload: Record<string, unknown>,
  opts: { runAt?: Date; maxAttempts?: number; dedupeKey?: string; tx?: DBOrTx } = {},
): Promise<boolean> {
  const rows = await (opts.tx ?? getDb()).insert(schema.jobs).values({
    queue,
    payload,
    runAt: opts.runAt ?? new Date(),
    maxAttempts: opts.maxAttempts ?? 8,
    dedupeKey: opts.dedupeKey,
  }).onConflictDoNothing().returning({ id: schema.jobs.id });
  return rows.length > 0;
}

export function backoffMs(attempt: number, random = Math.random): number {
  // 30s, 1m, 2m, 4m ... capped at 6h, with ±20% jitter
  const base = Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 6 * 3600_000);
  return Math.round(base * (0.8 + random() * 0.4));
}

export type ClaimedJob = { id: string; queue: string; payload: Record<string, unknown>; attempts: number; max_attempts: number; dedupe_key?: string | null; locked_by?: string | null };

export async function claimJobs(queues: string[], workerId: string, limit = 10): Promise<ClaimedJob[]> {
  if (!queues.length || limit <= 0) return [];
  const res = await getDb().execute<ClaimedJob>(sql`
    update jobs set status = 'running', locked_at = now(), locked_by = ${workerId}, attempts = attempts + 1
    where id in (
      select id from jobs
      where status = 'pending' and run_at <= now()
        and queue in (${sql.join(queues.map((q) => sql`${q}`), sql`, `)})
      order by run_at
      for update skip locked
      limit ${limit}
    )
    returning id, queue, payload, attempts, max_attempts, dedupe_key, locked_by`);
  return res.rows;
}

export async function runJob(job: ClaimedJob, handler: JobHandler): Promise<"done" | "retry" | "failed"> {
  const db = getDb();
  // Only this run's claim may record the outcome: if the job was taken as stale and claimed again
  // meanwhile, the slower run must not overwrite the other's result.
  const mine = and(eq(schema.jobs.id, job.id), eq(schema.jobs.status, "running"), ...(job.locked_by ? [eq(schema.jobs.lockedBy, job.locked_by)] : []));
  try {
    // A handler that never finishes would hold its worker slot (and keep its lock fresh) forever: past the
    // limit the job is given up for this attempt and retried. Its late outcome can't overwrite anything
    // (outcomes need this run's claim), and the signal lets handlers that check it stop.
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { ctl.abort(); reject(new JobTimeoutError(`Ran longer than ${Math.round(jobTimeoutMs(job.queue) / 60_000)} minutes`)); }, jobTimeoutMs(job.queue));
    });
    let result: JobResult;
    const running = handler(job.payload, { attempt: job.attempts, jobId: job.id, maxAttempts: job.max_attempts, final: job.attempts >= job.max_attempts, signal: ctl.signal });
    try {
      result = await Promise.race([running, limit]);
    } catch (err) {
      if (err instanceof JobTimeoutError) await afterTimeout(job, running, err.message);
      throw err;
    } finally { clearTimeout(timer); }
    await markDone(job, result);
    return "done";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof RequeueJobError) {
      // Not counted: the claim's attempt is given back.
      await db.update(schema.jobs).set({ status: "pending", lastError: message, attempts: sql`greatest(0, ${schema.jobs.attempts} - 1)`, runAt: new Date(Date.now() + err.delayMs), lockedAt: null })
        .where(mine).catch((dbErr: unknown) => console.error(`[jobs] could not record the outcome of ${job.queue} ${job.id}:`, dbErr));
      return "retry";
    }
    const permanent = err instanceof PermanentJobError || job.attempts >= job.max_attempts;
    if (err instanceof HeldTimeoutError) return permanent ? "failed" : "retry";
    try {
      await db.update(schema.jobs).set(
        permanent
          ? { status: "failed", lastError: message, finishedAt: new Date(), lockedAt: null }
          : { status: "pending", lastError: message, runAt: new Date(Date.now() + backoffMs(job.attempts)), lockedAt: null },
      ).where(mine);
    } catch (dbErr) {
      // The database is unreachable: the row stays "running" and recoverStaleJobs returns it to the queue later.
      console.error(`[jobs] could not record the outcome of ${job.queue} ${job.id}:`, dbErr);
    }
    return permanent ? "failed" : "retry";
  }
}

/** Records a finished run: done and the next run of a periodic job commit together, so a crash in between can't end the chain. */
async function markDone(job: ClaimedJob, result: JobResult): Promise<void> {
  const mine = and(eq(schema.jobs.id, job.id), eq(schema.jobs.status, "running"), ...(job.locked_by ? [eq(schema.jobs.lockedBy, job.locked_by)] : []));
  await getDb().transaction(async (tx) => {
    const done = await tx.update(schema.jobs).set({ status: "done", finishedAt: new Date(), lockedAt: null }).where(mine).returning({ id: schema.jobs.id });
    if (!done.length) return; // another run owns it now: its outcome (and the next periodic run) is its own
    if (result?.requeueAt) await enqueue(job.queue, job.payload, { runAt: result.requeueAt, maxAttempts: job.max_attempts, dedupeKey: job.dedupe_key ?? undefined, tx });
  });
}

/** Timed-out runs of this process still working (their worker slot was freed): id → queue. */
const abandoned = new Map<string, string>();

/**
 * Abandoned runs still within their grace period, by kind of queue: the worker counts them against its slots, so a
 * queue whose jobs keep hanging can't pile up unbounded work (and memory) behind freed slots.
 */
export function abandonedRuns(): { long: number; quick: number } {
  let long = 0, quick = 0;
  for (const q of abandoned.values()) if (isLongQueue(q)) long++; else quick++;
  return { long, quick };
}

/**
 * A run past its time limit frees its worker slot, but the handler can't be stopped (it is told through the signal).
 * Its retry must not run alongside it, doing the same work twice: the job stays "running" (lock kept fresh) until the
 * abandoned run settles, for up to another time limit. Finished after all, it counts as done (a periodic job's next
 * run is queued); failed, or still running at the end of the grace period, it goes back to the queue.
 */
async function afterTimeout(job: ClaimedJob, running: Promise<JobResult>, message: string): Promise<never> {
  const mine = and(eq(schema.jobs.id, job.id), eq(schema.jobs.status, "running"), ...(job.locked_by ? [eq(schema.jobs.lockedBy, job.locked_by)] : []));
  const keepAlive = setInterval(() => {
    void getDb().update(schema.jobs).set({ lockedAt: new Date() }).where(mine).catch(() => undefined);
  }, 60_000);
  keepAlive.unref?.();
  abandoned.set(job.id, job.queue);
  type Settled = { ok: true; result: JobResult } | { ok: false; error: unknown } | { ok: false; error: "grace" };
  const settled = running.then((result): Settled => ({ ok: true, result }), (error: unknown): Settled => ({ ok: false, error }));
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const grace = new Promise<Settled>((r) => { graceTimer = setTimeout(() => r({ ok: false, error: "grace" }), jobTimeoutMs(job.queue)); graceTimer.unref?.(); });
  void Promise.race([settled, grace]).then(async (s) => {
    clearInterval(keepAlive);
    clearTimeout(graceTimer);
    abandoned.delete(job.id);
    if (s.ok) {
      await markDone(job, s.result).catch((e: unknown) => console.error(`[jobs] could not record the outcome of ${job.queue} ${job.id}:`, e));
      return;
    }
    const permanent = s.error instanceof PermanentJobError || job.attempts >= job.max_attempts;
    const lastError = s.error === "grace" || !(s.error instanceof Error) ? message : `${message}; then: ${s.error.message}`.slice(0, 2000);
    const recorded = await getDb().update(schema.jobs).set(
      permanent
        ? { status: "failed", lastError, finishedAt: new Date(), lockedAt: null }
        : { status: "pending", lastError, runAt: new Date(Date.now() + backoffMs(job.attempts)), lockedAt: null },
    ).where(mine).returning({ id: schema.jobs.id }).catch((e: unknown) => { console.error(`[jobs] could not record the outcome of ${job.queue} ${job.id}:`, e); return []; });
    // Failed for good while the handler may still be running (or never settled): its own last-attempt handling
    // can't be relied on, so the queue's hook settles things (e.g. a message stuck in the Outbox back to Drafts).
    if (permanent && recorded.length) await finalFailure(job.queue, job.payload, job.id, lastError);
  });
  throw new HeldTimeoutError(message);
}

/** A timed-out run whose outcome afterTimeout records (once the abandoned run settles): runJob doesn't. */
class HeldTimeoutError extends JobTimeoutError {}

/** Heartbeat: a worker refreshes the lock of jobs it is still running, so long jobs aren't taken as stale. */
export async function touchJobs(ids: string[], workerId: string): Promise<void> {
  if (!ids.length) return;
  await getDb().update(schema.jobs).set({ lockedAt: new Date() })
    .where(and(inArray(schema.jobs.id, ids), eq(schema.jobs.status, "running"), eq(schema.jobs.lockedBy, workerId)));
}

/** Times a job may be handed back at shutdown without the attempt counting: one that always outlasts a shutdown still ends. */
export const MAX_FREE_RELEASES = 3;

/**
 * Shutdown: give jobs this worker could not finish back to the queue right away, with the attempt their claim counted
 * (the first MAX_FREE_RELEASES times; after that the attempt counts, so a job that never finishes in time still runs out).
 */
export async function releaseJobs(ids: string[], workerId: string): Promise<void> {
  if (!ids.length) return;
  const j = schema.jobs;
  await getDb().update(j).set({
    status: "pending", lockedAt: null, lockedBy: null, runAt: new Date(), releases: sql`${j.releases} + 1`,
    attempts: sql`case when ${j.releases} < ${MAX_FREE_RELEASES} then greatest(0, ${j.attempts} - 1) else ${j.attempts} end`,
  })
    .where(and(inArray(schema.jobs.id, ids), eq(schema.jobs.status, "running"), eq(schema.jobs.lockedBy, workerId)));
}

/**
 * Return jobs locked by crashed workers to the queue. Running jobs refresh their lock every minute
 * (touchJobs), so the threshold only has to cover a few missed heartbeats.
 */
export async function recoverStaleJobs(olderThanMs = 10 * 60_000): Promise<void> {
  const stale = and(eq(schema.jobs.status, "running"), lt(schema.jobs.lockedAt, new Date(Date.now() - olderThanMs)));
  // A job that has used all its attempts (for example one that crashes the worker each time) fails for good
  // instead of being retried forever.
  const failed = await getDb().update(schema.jobs)
    .set({ status: "failed", lockedAt: null, lockedBy: null, finishedAt: new Date(), lastError: sql`coalesce(${schema.jobs.lastError}, 'The worker stopped while running this job')` })
    .where(and(stale, sql`${schema.jobs.attempts} >= ${schema.jobs.maxAttempts}`))
    .returning({ id: schema.jobs.id, queue: schema.jobs.queue, payload: schema.jobs.payload, lastError: schema.jobs.lastError });
  // The handler never got to its last-attempt handling: the queue's hook does it.
  for (const j of failed) await finalFailure(j.queue, j.payload as Record<string, unknown>, j.id, j.lastError ?? "The worker stopped while running this job");
  await getDb().update(schema.jobs)
    .set({ status: "pending", lockedAt: null, lockedBy: null })
    .where(stale);
}
