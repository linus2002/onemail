ALTER TABLE "external_accounts" ADD COLUMN "email" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "external_accounts" ADD COLUMN "folder_scope" text DEFAULT 'inbox' NOT NULL;--> statement-breakpoint
ALTER TABLE "external_accounts" ADD COLUMN "interval_minutes" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "external_accounts" ADD COLUMN "initial_sync" text DEFAULT 'recent' NOT NULL;--> statement-breakpoint
ALTER TABLE "external_accounts" ADD COLUMN "messages_imported" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "external_accounts" ADD COLUMN "last_success_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "external_accounts" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "external_accounts_mailbox_idx" ON "external_accounts" USING btree ("mailbox_id");