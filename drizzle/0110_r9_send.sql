-- Ninth audit, sending and smart views. Small, quick changes only; written to be safe to apply twice.
--
-- A once-only claim can keep what its side effect produced: a send key keeps the message it sent, so the same send
-- request arriving again is answered with the first one's result (mail/compose-service.ts sendMessage).
ALTER TABLE "mail_once" ADD COLUMN IF NOT EXISTS "ref" text;
--> statement-breakpoint
-- One-off re-check of recent Newsletters after the rule change (mail/smart-views.ts recheckNewsletters): the hourly
-- maintenance job goes through them once, from "after", and records done_at.
INSERT INTO "smart_view_backfill" ("id") VALUES (2) ON CONFLICT ("id") DO NOTHING;
