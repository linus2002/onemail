ALTER TABLE "admin_roles" ADD COLUMN "read_only" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_roles" ADD COLUMN "scope_domain_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "admin_roles" ADD COLUMN "scope_group_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;