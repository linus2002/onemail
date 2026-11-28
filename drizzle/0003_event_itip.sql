ALTER TABLE "events" ADD COLUMN "organizer" "citext";--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "sequence" integer DEFAULT 0 NOT NULL;