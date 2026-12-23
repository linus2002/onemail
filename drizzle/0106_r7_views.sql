-- Smart views fixes (mail/smart-views.ts). Small, quick changes only: no table rewrite, no index build.
-- Written to be safe to apply twice.
--
-- A message the user took out of the smart views ("Not a newsletter" / "Not a notification", and every message of a
-- sender taken out): neither ingest nor the backfill categorizes it again. A constant default: no table rewrite.
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "category_locked" boolean NOT NULL DEFAULT false;
--> statement-breakpoint
-- Where the one-time backfill of older mail stands: the hourly maintenance job continues it a few batches at a time
-- from "after" (message ids in order) until it has gone through all mail once (done_at).
CREATE TABLE IF NOT EXISTS "smart_view_backfill" (
  "id" integer PRIMARY KEY,
  "after" uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
  "done_at" timestamp with time zone
);
--> statement-breakpoint
INSERT INTO "smart_view_backfill" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
-- 0104 left smart_view_senders' primary key unnamed (Postgres called it smart_view_senders_pkey); the schema
-- (drizzle) names it smart_view_senders_mailbox_id_address_pk. Renamed only when the old name is there.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'smart_view_senders_pkey' AND conrelid = '"smart_view_senders"'::regclass)
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'smart_view_senders_mailbox_id_address_pk') THEN
    ALTER TABLE "smart_view_senders" RENAME CONSTRAINT "smart_view_senders_pkey" TO "smart_view_senders_mailbox_id_address_pk";
  END IF;
END $$;
