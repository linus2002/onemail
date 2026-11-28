/**
 * Background worker: polls the jobs table (SKIP LOCKED) and is woken early by
 * NOTIFY. Run one or more instances: `npm run worker`. Safe to scale horizontally.
 */
import "../load-env";
import { hostname } from "node:os";
import pg from "pg";
import { claimJobs, enqueue, recoverStaleJobs, runJob } from "../../src/server/platform/jobs";
import { handlers } from "../../src/server/jobs/handlers";
import { getPool } from "../../src/server/db";

const workerId = `${hostname()}:${process.pid}`;
const queues = Object.keys(handlers);
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY ?? 8);
let stopping = false;
let wake: (() => void) | null = null;

async function loop() {
  await enqueue("maintenance", {}, { dedupeKey: "maintenance" });
  let lastRecover = 0;
  while (!stopping) {
    if (Date.now() - lastRecover > 60_000) {
      await recoverStaleJobs().catch((e: unknown) => console.error("[worker] recover failed", e));
      lastRecover = Date.now();
    }
    let jobs: Awaited<ReturnType<typeof claimJobs>> = [];
    try {
      jobs = await claimJobs(queues, workerId, CONCURRENCY);
    } catch (e) {
      console.error("[worker] claim failed", e);
    }
    await Promise.all(jobs.map(async (job) => {
      const handler = handlers[job.queue];
      if (!handler) return;
      const outcome = await runJob(job, handler);
      if (outcome !== "done") console.warn(`[worker] ${job.queue} ${job.id} → ${outcome} (attempt ${job.attempts})`);
    }));
    if (jobs.length === 0) await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, 2000); });
    wake = null;
  }
}

async function main() {
  // Wake immediately when a job is enqueued (trigger defined in migration 0001).
  // It is only a speed-up (the loop also polls every 2 s), so a dropped connection is logged and re-opened.
  let listener: pg.Client | null = null;
  const listen = async () => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    c.on("error", (err) => {
      console.error("[worker] job listener connection lost (reconnecting):", err.message);
      listener = null;
      if (!stopping) setTimeout(() => void listen().catch(() => undefined), 2000);
    });
    await c.connect();
    await c.query("LISTEN rm_jobs");
    c.on("notification", () => wake?.());
    listener = c;
  };
  await listen();
  console.log(`[worker] ${workerId} processing queues: ${queues.join(", ")}`);
  const shutdown = async () => {
    stopping = true;
    await (listener as pg.Client | null)?.end().catch(() => undefined);
    setTimeout(() => process.exit(0), 5000).unref();
    await getPool().end().catch(() => undefined);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  await loop();
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
