CREATE TABLE "bimi_logos" (
	"domain" "citext" PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"blob_key" text,
	"url" text,
	"note" text,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "bimi" jsonb;