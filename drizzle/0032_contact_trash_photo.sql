ALTER TABLE "contacts" ADD COLUMN "photo_key" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "photo_type" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "deleted_at" timestamp with time zone;