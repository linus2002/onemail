import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Must run before any server module reads env/creates the pool.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgres://relaymail:relaymail@127.0.0.1:54329/relaymail_test";
process.env.STORAGE_LOCAL_DIR = mkdtempSync(path.join(tmpdir(), "rm-blobs-"));
process.env.SMTP_HOSTNAME = "mx.test";

export async function resetDb() {
  const { getPool } = await import("@/server/db");
  await getPool().query(`
    truncate table organizations, users, jobs, audit_logs, login_events, auth_tokens, bimi_logos restart identity cascade`);
  // Shared rate limits (migration 0116), when the test database has the table.
  await getPool().query(`do $$ begin if to_regclass('rate_limit_counters') is not null then truncate table rate_limit_counters; end if; end $$`);
  await resetRelayBreaker();
}

/** The relay's "refusing our login" pause (mail/relay-breaker.ts, migration 0114) is server-wide: a test that trips it mustn't hold the next one's mail. */
export async function resetRelayBreaker() {
  const { getPool } = await import("@/server/db");
  await getPool().query(`do $$ begin if to_regclass('relay_breaker') is not null then delete from relay_breaker; end if; end $$`);
}

/** Runs all due jobs until the queue is drained (deterministic stand-in for the worker process). */
export async function drainJobs(maxRounds = 20) {
  const { claimJobs, runJob } = await import("@/server/platform/jobs");
  const { handlers } = await import("@/server/jobs/handlers");
  const { getPool } = await import("@/server/db");
  await resetRelayBreaker();
  for (let i = 0; i < maxRounds; i++) {
    // Make delayed jobs (undo-send window, snooze) due immediately — except maintenance.
    await getPool().query(`update jobs set run_at = now() where status = 'pending' and queue <> 'maintenance'`);
    const jobs = await claimJobs(Object.keys(handlers).filter((q) => q !== "maintenance"), "test", 50);
    if (!jobs.length) return;
    for (const j of jobs) {
      const outcome = await runJob(j, handlers[j.queue]!);
      if (outcome !== "done") {
        const { rows } = await getPool().query("select last_error from jobs where id = $1", [j.id]);
        throw new Error(`job ${j.queue} ${outcome}: ${rows[0]?.last_error}`);
      }
    }
  }
}

/**
 * Marks every domain verified. Unverified domains only receive locally from their own
 * organization, so tests that send between organizations verify theirs, as a real setup would.
 */
export async function verifyDomains() {
  const { getPool } = await import("@/server/db");
  await getPool().query("update domains set verified_at = now() where verified_at is null");
}
