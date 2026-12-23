-- Eighth audit, sending and the Outbox. Small, quick changes only; written to be safe to apply twice.
--
-- Jobs handed back by a worker shutting down: how many times. Only the first few give back the attempt their claim
-- counted, so a job that always outlasts a shutdown still uses up its attempts. A constant default: no table rewrite.
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "releases" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
-- The worker records whether outgoing mail is held by its own relay settings, so the web process (which may have
-- different settings) tells senders what the worker sees. Null: not known (an older worker).
ALTER TABLE "service_heartbeats" ADD COLUMN IF NOT EXISTS "outgoing_paused" boolean;
--> statement-breakpoint
-- Maintenance looks for Outbox mail well past its send time (jobs/handlers.ts returnStuckOutbox).
CREATE INDEX IF NOT EXISTS "messages_scheduled_send_idx" ON "messages" ("scheduled_send_at") WHERE "scheduled_send_at" IS NOT NULL;
