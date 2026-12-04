ALTER TABLE "calendars" ADD COLUMN "feed_token_hash" text;--> statement-breakpoint
ALTER TABLE "calendars" ADD COLUMN "feed_detail" text;--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_feed_token_hash_unique" UNIQUE("feed_token_hash");