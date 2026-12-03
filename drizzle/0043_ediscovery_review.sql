CREATE TABLE "ediscovery_review" (
	"case_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"tag" text NOT NULL,
	"tagged_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ediscovery_review_case_id_message_id_pk" PRIMARY KEY("case_id","message_id")
);
--> statement-breakpoint
ALTER TABLE "ediscovery_review" ADD CONSTRAINT "ediscovery_review_tagged_by_users_id_fk" FOREIGN KEY ("tagged_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;