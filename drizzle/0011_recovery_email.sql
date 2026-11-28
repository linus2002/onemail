ALTER TABLE "users" ADD COLUMN "recovery_email" "citext";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "recovery_email_verified_at" timestamp with time zone;