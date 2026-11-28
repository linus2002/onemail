CREATE TYPE "public"."org_list_kind" AS ENUM('email', 'domain', 'ip');--> statement-breakpoint
CREATE TYPE "public"."org_list_type" AS ENUM('allow', 'block');--> statement-breakpoint
CREATE TABLE "mail_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"rules" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "org_sender_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"list" "org_list_type" NOT NULL,
	"kind" "org_list_kind" NOT NULL,
	"value" "citext" NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "quarantined_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"raw_blob_key" text NOT NULL,
	"mail_from" "citext",
	"from_address" "citext",
	"from_name" text,
	"subject" text DEFAULT '' NOT NULL,
	"snippet" text DEFAULT '' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"score" real,
	"remote_ip" text,
	"size_bytes" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mailboxes" ADD COLUMN "policy_id" uuid;--> statement-breakpoint
ALTER TABLE "mail_policies" ADD CONSTRAINT "mail_policies_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_sender_lists" ADD CONSTRAINT "org_sender_lists_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quarantined_messages" ADD CONSTRAINT "quarantined_messages_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quarantined_messages" ADD CONSTRAINT "quarantined_messages_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_policies_org_idx" ON "mail_policies" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mail_policies_one_default" ON "mail_policies" USING btree ("org_id") WHERE "mail_policies"."is_default";--> statement-breakpoint
CREATE UNIQUE INDEX "mail_policies_unique_name" ON "mail_policies" USING btree ("org_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "org_sender_lists_unique" ON "org_sender_lists" USING btree ("org_id","value");--> statement-breakpoint
CREATE INDEX "quarantined_org_idx" ON "quarantined_messages" USING btree ("org_id","created_at");--> statement-breakpoint
ALTER TABLE "mailboxes" ADD CONSTRAINT "mailboxes_policy_id_mail_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."mail_policies"("id") ON DELETE set null ON UPDATE no action;