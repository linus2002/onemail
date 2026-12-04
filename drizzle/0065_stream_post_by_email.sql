ALTER TABLE "stream_groups" ADD COLUMN "post_address" text;--> statement-breakpoint
ALTER TABLE "stream_groups" ADD CONSTRAINT "stream_groups_post_address_unique" UNIQUE("post_address");