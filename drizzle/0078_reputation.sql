CREATE TABLE "reputation_checks" (
	"target" text NOT NULL,
	"list" text NOT NULL,
	"kind" text NOT NULL,
	"listed" boolean NOT NULL,
	"detail" text,
	"listed_since" timestamp with time zone,
	"checked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reputation_checks_target_list_pk" PRIMARY KEY("target","list")
);
--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "warmup" jsonb;