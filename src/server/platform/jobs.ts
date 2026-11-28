/**
 * Background job + retry engine on PostgreSQL (FOR UPDATE SKIP LOCKED).
 * Enqueue is transactional (a job commits atomically with the business write),
 * with exponential backoff, dedupe keys, and stale-lock recovery.
 */
import { and, eq, lt, sql } from "drizzle-orm";
import { getDb, schema, type DBOrTx } from "../db";

/**
 * Return { requeueAt } to run the same job again later (periodic work). The
 * next run is queued only after this one is marked done: a handler that
 * enqueues itself would collide with its own still-running row on the
 * dedupe index and be silently dropped.
 */
export type JobResult = void | { requeueAt: Date };
export type JobHandler = (payload: Record<string, unknown>, ctx: { attempt: number; jobId: string }) => Promise<JobResult>;

/** Throw to fail a job immediately without further retries. */
export class PermanentJobError extends Error {}

export async function enqueue(
  queue: string,
  payload: Record<string, unknown>,
  opts: { runAt?: Date; maxAttempts?: number; dedupeKey?: string; tx?: DBOrTx } = {},
): Promise<void> {
  await (opts.tx ?? getDb()).insert(schema.jobs).values({
    queue,
    payload,
    runAt: opts.runAt ?? new Date(),
    maxAttempts: opts.maxAttempts ?? 8,
    dedupeKey: opts.dedupeKey,
  }).onConflictDoNothing();
}

export function backoffMs(attempt: number, random = Math.random): number {
  // 30s, 1m, 2m, 4m ... capped at 6h, with ±20% jitter
  const base = Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 6 * 3600_000);
  return Math.round(base * (0.8 + random() * 0.4));
}

export type ClaimedJob = { id: string; queue: string; payload: Record<string, unknown>; attempts: number; max_attempts: number; dedupe_key?: string | null };

export async function claimJobs(queues: string[], workerId: string, limit = 10): Promise<ClaimedJob[]> {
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
    returning id, queue, payload, attempts, max_attempts, dedupe_key`);
  return res.rows;
}

export async function runJob(job: ClaimedJob, handler: JobHandler): Promise<"done" | "retry" | "failed"> {
  const db = getDb();
  try {
    const result = await handler(job.payload, { attempt: job.attempts, jobId: job.id });
    await db.update(schema.jobs).set({ status: "done", finishedAt: new Date(), lockedAt: null }).where(eq(schema.jobs.id, job.id));
    if (result?.requeueAt) await enqueue(job.queue, job.payload, { runAt: result.requeueAt, maxAttempts: job.max_attempts, dedupeKey: job.dedupe_key ?? undefined });
    return "done";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const permanent = err instanceof PermanentJobError || job.attempts >= job.max_attempts;
    await db.update(schema.jobs).set(
      permanent
        ? { status: "failed", lastError: message, finishedAt: new Date(), lockedAt: null }
        : { status: "pending", lastError: message, runAt: new Date(Date.now() + backoffMs(job.attempts)), lockedAt: null },
    ).where(eq(schema.jobs.id, job.id));
    return permanent ? "failed" : "retry";
  }
}

/** Return jobs locked by crashed workers to the queue. */
export async function recoverStaleJobs(olderThanMs = 10 * 60_000): Promise<void> {
  await getDb().update(schema.jobs)
    .set({ status: "pending", lockedAt: null, lockedBy: null })
    .where(and(eq(schema.jobs.status, "running"), lt(schema.jobs.lockedAt, new Date(Date.now() - olderThanMs))));
}
