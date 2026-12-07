ALTER TABLE "calendars" ADD COLUMN "dav_slug" text;--> statement-breakpoint
CREATE UNIQUE INDEX "calendars_dav_slug_idx" ON "calendars" USING btree ("user_id","dav_slug");