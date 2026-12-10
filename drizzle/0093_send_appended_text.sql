ALTER TABLE "messages" ADD COLUMN "send_appended_text" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "returned_at" timestamp with time zone;
