/**
 * Background worker: polls the jobs table (SKIP LOCKED) and is woken early by
 * NOTIFY. Run one or more instances: `npm run worker`. Safe to scale horizontally.
 *
 * Jobs run independently, up to WORKER_CONCURRENCY at a time: a free slot is
 * filled as soon as any job finishes, so one long job (an import, a slow
 * remote server) never holds up sending. Running jobs refresh their lock every
 * minute, so only jobs of a worker that died are taken as stale. On SIGTERM /
 * SIGINT the worker stops claiming, waits up to WORKER_SHUTDOWN_SECONDS (30)
 * for running jobs, and hands any still running back to the queue.
 */
import "../load-env";
import { startHeartbeat } from "../../src/server/platform/heartbeat";
import { hostname } from "node:os";
import pg from "pg";
import { abandonedRuns, claimJobs, isLongQueue, recoverStaleJobs, releaseJobs, runJob, touchJobs, type ClaimedJob } from "../../src/server/platform/jobs";
import { ensurePeriodicJobs, handlers } from "../../src/server/jobs/handlers";
import { getPool } from "../../src/server/db";
import { env, numEnv } from "../../src/server/env";
import { relayConfigProblem, resumePausedDeliveries } from "../../src/server/mail/delivery";

const workerId = `${hostname()}:${process.pid}`;
const queues = Object.keys(handlers);
const CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY || 8));
// Long jobs (imports, syncs, exports, migrations, maintenance) get at most WORKER_LONG_SLOTS (half by default) and never
// every slot, so sending and delivery always find a free one however many accounts are syncing; and they are claimed
// before quick jobs, into their own slots, so a steady stream of quick jobs (a big mail merge) can't starve them.
// With WORKER_CONCURRENCY=1 there is no slot to set aside: quick jobs go first and a long job runs only when no quick
// job is waiting (it then holds the one slot until it finishes; run 2 or more for sending to stay responsive).
const quickQueues = queues.filter((q) => !isLongQueue(q));
const longQueues = queues.filter((q) => isLongQueue(q));
const LONG_SLOTS = CONCURRENCY === 1 ? 1 : Math.min(CONCURRENCY - 1, Math.max(1, Number(process.env.WORKER_LONG_SLOTS || Math.floor(CONCURRENCY / 2))));
const longRunning = new Set<string>();
const SHUTDOWN_MS = numEnv("WORKER_SHUTDOWN_SECONDS", 30, { min: 0 }) * 1000;
const HEARTBEAT_MS = 60_000;
let stopping = false;
let wake: (() => void) | null = null;
const inFlight = new Map<string, Promise<void>>();

function startupChecks() {
  const e = env();
  const relay = relayConfigProblem();
  if (relay) console.warn(`[worker] WARNING: ${relay}. Outgoing mail to other servers stays queued (and shows this error) until then.`);
  const badName = !process.env.SMTP_HOSTNAME || /(^|\.)localhost$/i.test(e.SMTP_HOSTNAME);
  if (badName && (e.NODE_ENV === "production" || e.OUTBOUND_MODE === "direct")) {
    console.warn(`[worker] WARNING: SMTP_HOSTNAME is "${e.SMTP_HOSTNAME}"; set it to this server's public host name (used to greet other mail servers and in bounces)`);
  }
}

function start(job: ClaimedJob) {
  const handler = handlers[job.queue];
  const run = (async () => {
    if (!handler) return;
    const outcome = await runJob(job, handler);
    if (outcome !== "done") console.warn(`[worker] ${job.queue} ${job.id} → ${outcome} (attempt ${job.attempts})`);
  })()
    .catch((e: unknown) => console.error(`[worker] ${job.queue} ${job.id} crashed`, e))
    .finally(() => {
      inFlight.delete(job.id);
      longRunning.delete(job.id);
      wake?.(); // a slot is free
    });
  inFlight.set(job.id, run);
  if (isLongQueue(job.queue)) longRunning.add(job.id);
}

async function loop() {
  let lastRecover = 0, lastEnsure = Date.now(), lastBeat = Date.now();
  while (!stopping) {
    const now = Date.now();
    if (now - lastRecover > 60_000) {
      await recoverStaleJobs().catch((e: unknown) => console.error("[worker] recover failed", e));
      lastRecover = now;
    }
    if (now - lastEnsure > 10 * 60_000) {
      // Re-creates the hourly maintenance (and daily blob cleanup) chain if it was ever lost.
      await ensurePeriodicJobs().catch((e: unknown) => console.error("[worker] periodic job check failed", e));
      lastEnsure = now;
    }
    if (now - lastBeat > HEARTBEAT_MS) {
      await touchJobs([...inFlight.keys()], workerId).catch((e: unknown) => console.error("[worker] heartbeat failed", e));
      lastBeat = now;
    }
    // Runs that timed out but are still working (platform/jobs.ts) keep counting against the slots during their grace
    // period: a queue whose jobs hang can't pile up work behind freed slots.
    const stuck = abandonedRuns();
    const free = CONCURRENCY - inFlight.size - stuck.quick - stuck.long;
    let claimed = 0;
    if (free > 0) {
      try {
        const longRoom = Math.min(free, LONG_SLOTS - longRunning.size - stuck.long);
        let quick: ClaimedJob[] = [], long: ClaimedJob[] = [];
        if (CONCURRENCY === 1) {
          quick = await claimJobs(quickQueues, workerId, free);
          if (!quick.length) long = await claimJobs(longQueues, workerId, longRoom);
        } else {
          long = await claimJobs(longQueues, workerId, longRoom);
          quick = await claimJobs(quickQueues, workerId, free - long.length);
        }
        for (const job of [...long, ...quick]) start(job);
        claimed = quick.length + long.length;
      } catch (e) {
        console.error("[worker] claim failed", e);
      }
    }
    // Claim again right away while there was work and room; otherwise sleep until a job is enqueued, a slot frees up, or 2 s pass.
    if (claimed === 0 || claimed === free) {
      await new Promise<void>((resolve) => { wake = resolve; setTimeout(resolve, 2000); });
      wake = null;
    }
  }
}

async function main() {
  startupChecks();
  await ensurePeriodicJobs();
  // Mail held by relay settings that are fixed now goes out at once, not at its next 5-minute check.
  await resumePausedDeliveries().then((n) => { if (n) console.log(`[worker] resuming ${n} delivery job(s) held by the relay settings`); })
    .catch((e: unknown) => console.error("[worker] could not resume held deliveries", e));
  // Wake immediately when a job is enqueued (trigger defined in migration 0001).
  // It is only a speed-up (the loop also polls every 2 s), so a dropped connection is logged and re-opened.
  let listener: pg.Client | null = null;
  const listen = async () => {
    const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
    let lost = false;
    const reconnect = () => {
      if (lost) return; // several errors from one connection: one reconnect
      lost = true;
      if (listener === c) listener = null;
      void c.end().catch(() => undefined); // the old connection (and its LISTEN) is closed, not leaked
      if (!stopping) setTimeout(() => void listen().catch((e: unknown) => { console.error("[worker] job listener reconnect failed:", (e as Error).message); }), 2000);
    };
    c.on("error", (err) => {
      console.error("[worker] job listener connection lost (reconnecting):", err.message);
      reconnect();
    });
    c.on("end", reconnect);
    try {
      await c.connect();
      await c.query("LISTEN rm_jobs");
    } catch (e) {
      reconnect(); // tries again in 2 s (the loop polls meanwhile)
      throw e;
    }
    c.on("notification", () => wake?.());
    listener = c;
  };
  await listen().catch((e: unknown) => console.error("[worker] job listener unavailable (polling meanwhile):", (e as Error).message));
  console.log(`[worker] ${workerId} processing queues: ${queues.join(", ")} (up to ${CONCURRENCY} at a time)`);
  let looping: Promise<void> = Promise.resolve();
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    wake?.();
    console.log(`[worker] stopping: waiting for ${inFlight.size} running job(s)`);
    await looping.catch(() => undefined);
    const all = Promise.allSettled([...inFlight.values()]);
    await Promise.race([all, new Promise((r) => setTimeout(r, SHUTDOWN_MS).unref())]);
    if (inFlight.size) {
      console.warn(`[worker] ${inFlight.size} job(s) still running after ${SHUTDOWN_MS / 1000}s; returning them to the queue`);
      await releaseJobs([...inFlight.keys()], workerId).catch((e: unknown) => console.error("[worker] could not release jobs", e));
    }
    await (listener as pg.Client | null)?.end().catch(() => undefined);
    await getPool().end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  looping = loop();
  await looping;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});

// Admin console → Status sees this process (src/server/platform/heartbeat.ts).
// It also reports whether its relay settings hold outgoing mail: the web app tells senders what the worker sees.
startHeartbeat("worker", () => ({ outgoingPaused: Boolean(relayConfigProblem()) }));
