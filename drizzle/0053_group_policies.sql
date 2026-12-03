ALTER TABLE "mail_groups" ADD COLUMN "policy_id" uuid;
--> statement-breakpoint
ALTER TABLE "mail_groups" ADD COLUMN "require_mfa" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "mail_groups" ADD COLUMN "spam_threshold" double precision;
--> statement-breakpoint
ALTER TABLE "mail_groups" ADD CONSTRAINT "mail_groups_policy_id_mail_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."mail_policies"("id") ON DELETE set null ON UPDATE no action;