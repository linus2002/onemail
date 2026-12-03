ALTER TABLE "events" ADD COLUMN "show_as" text DEFAULT 'busy' NOT NULL;
--> statement-breakpoint
ALTER TABLE "vacation_responders" ADD COLUMN "calendar_linked" boolean DEFAULT false NOT NULL;