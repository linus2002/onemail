ALTER TYPE "public"."filter_match" ADD VALUE 'pattern';--> statement-breakpoint
ALTER TABLE "filters" ADD COLUMN "pattern" text;