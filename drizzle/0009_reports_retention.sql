CREATE TABLE "mail_stats_daily" (
	"org_id" uuid NOT NULL,
	"day" text NOT NULL,
	"metric" text NOT NULL,
	"mailbox_id" uuid,
	"count" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "retention_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"folder_kinds" jsonb NOT NULL,
	"days" integer NOT NULL,
	"applies_to_all" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_deleted" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "retention_policy_members" (
	"policy_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	CONSTRAINT "retention_policy_members_policy_id_mailbox_id_pk" PRIMARY KEY("policy_id","mailbox_id")
);
--> statement-breakpoint
ALTER TABLE "mailboxes" ADD COLUMN "legal_hold_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mailboxes" ADD COLUMN "legal_hold_note" text;--> statement-breakpoint
ALTER TABLE "mail_stats_daily" ADD CONSTRAINT "mail_stats_daily_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_stats_daily" ADD CONSTRAINT "mail_stats_daily_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retention_policies" ADD CONSTRAINT "retention_policies_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retention_policy_members" ADD CONSTRAINT "retention_policy_members_policy_id_retention_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."retention_policies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retention_policy_members" ADD CONSTRAINT "retention_policy_members_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mail_stats_daily_key" ON "mail_stats_daily" USING btree ("org_id","day","metric",coalesce("mailbox_id", '00000000-0000-0000-0000-000000000000'::uuid));--> statement-breakpoint
CREATE INDEX "mail_stats_daily_org_day" ON "mail_stats_daily" USING btree ("org_id","day");--> statement-breakpoint
CREATE INDEX "retention_policies_org_idx" ON "retention_policies" USING btree ("org_id");