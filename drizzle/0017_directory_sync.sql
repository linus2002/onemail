CREATE TABLE "directory_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"url" text NOT NULL,
	"start_tls" boolean DEFAULT false NOT NULL,
	"bind_dn" text NOT NULL,
	"bind_password_enc" text NOT NULL,
	"base_dn" text NOT NULL,
	"user_filter" text NOT NULL,
	"attributes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"group_dn" text,
	"create_users" boolean DEFAULT true NOT NULL,
	"link_existing" boolean DEFAULT true NOT NULL,
	"on_removed" text DEFAULT 'suspend' NOT NULL,
	"interval_hours" integer DEFAULT 6 NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"last_error" text,
	"last_report" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "directory_configs_org_id_unique" UNIQUE("org_id")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "directory_managed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "directory_dn" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "directory_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "directory_suspended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "directory_configs" ADD CONSTRAINT "directory_configs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;