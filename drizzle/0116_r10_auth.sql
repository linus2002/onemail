-- Tenth audit, sign-in, storage, public links and search. Written to be safe to apply twice.
--
-- Rate limits shared by every app instance (platform/shared-rate-limit.ts): one row per bucket, hashed key and
-- fixed window. Rows are deleted by maintenance once expires_at has passed.
CREATE TABLE IF NOT EXISTS "rate_limit_counters" (
  "bucket" text NOT NULL,
  "key" text NOT NULL,
  "window_start" timestamp with time zone NOT NULL,
  "hits" integer NOT NULL DEFAULT 0,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "rate_limit_counters_pkey" PRIMARY KEY ("bucket", "key", "window_start")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rate_limit_counters_expires_idx" ON "rate_limit_counters" ("expires_at");
--> statement-breakpoint
-- Mail search: "subject contains" (ilike '%word%') can use an index. pg_trgm is already created by 0102.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "messages_subject_trgm_idx" ON "messages" USING gin ("subject" gin_trgm_ops);
--> statement-breakpoint
-- Unsent uploads (mail/pending-uploads.ts): attachments not in a message yet, per mailbox, by age.
CREATE INDEX IF NOT EXISTS "attachments_unattached_idx" ON "attachments" ("mailbox_id", "created_at") WHERE "message_id" IS NULL;
