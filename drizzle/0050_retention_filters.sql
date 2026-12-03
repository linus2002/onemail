ALTER TABLE "retention_policies" ADD COLUMN "tag_names" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "retention_policies" ADD COLUMN "senders" jsonb DEFAULT '[]'::jsonb NOT NULL;