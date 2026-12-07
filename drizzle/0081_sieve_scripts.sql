CREATE TABLE "sieve_scripts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"name" text NOT NULL,
	"content" text NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "filters" ADD COLUMN "sieve_script_id" uuid;--> statement-breakpoint
ALTER TABLE "sieve_scripts" ADD CONSTRAINT "sieve_scripts_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sieve_scripts_name_idx" ON "sieve_scripts" USING btree ("mailbox_id","name");--> statement-breakpoint
ALTER TABLE "filters" ADD CONSTRAINT "filters_sieve_script_id_sieve_scripts_id_fk" FOREIGN KEY ("sieve_script_id") REFERENCES "public"."sieve_scripts"("id") ON DELETE cascade ON UPDATE no action;