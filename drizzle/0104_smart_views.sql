-- Smart views (mail/smart-views.ts): received bulk mail is sorted into Newsletters and Notifications, decided when it
-- is stored. Older mail is classified from its stored headers by scripts/backfill-smart-views.ts.
-- Written to be safe to apply twice.
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "category" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "messages_category_idx" ON "messages" ("mailbox_id", "category", "received_at" DESC) WHERE "category" IS NOT NULL;
--> statement-breakpoint
-- Senders a mailbox said are not newsletters / notifications ("Not a newsletter" in the reader).
CREATE TABLE IF NOT EXISTS "smart_view_senders" (
  "mailbox_id" uuid NOT NULL REFERENCES "mailboxes"("id") ON DELETE CASCADE,
  "address" citext NOT NULL,
  "category" text NOT NULL,
  "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("mailbox_id", "address")
);
--> statement-breakpoint
-- The attachments browser (mail/attachment-files.ts): a mailbox's files (not inline images), joined to their messages.
CREATE INDEX IF NOT EXISTS "attachments_mailbox_files_idx" ON "attachments" ("mailbox_id", "message_id") WHERE "is_inline" = false;
