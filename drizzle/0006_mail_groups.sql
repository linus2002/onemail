CREATE TYPE "public"."group_access" AS ENUM('public', 'org', 'members', 'moderators');--> statement-breakpoint
CREATE TYPE "public"."group_role" AS ENUM('moderator', 'member');--> statement-breakpoint
CREATE TABLE "mail_group_members" (
	"group_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"role" "group_role" DEFAULT 'member' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mail_group_members_group_id_mailbox_id_pk" PRIMARY KEY("group_id","mailbox_id")
);
--> statement-breakpoint
CREATE TABLE "mail_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"domain_id" uuid NOT NULL,
	"address" "citext" NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"access" "group_access" DEFAULT 'org' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mail_groups_address_unique" UNIQUE("address")
);
--> statement-breakpoint
ALTER TABLE "mail_group_members" ADD CONSTRAINT "mail_group_members_group_id_mail_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."mail_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_group_members" ADD CONSTRAINT "mail_group_members_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_groups" ADD CONSTRAINT "mail_groups_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_groups" ADD CONSTRAINT "mail_groups_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "public"."domains"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_group_members_mailbox_idx" ON "mail_group_members" USING btree ("mailbox_id");--> statement-breakpoint
CREATE INDEX "mail_groups_org_idx" ON "mail_groups" USING btree ("org_id");