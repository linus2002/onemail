ALTER TABLE "directory_configs" ADD COLUMN "sync_groups" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "directory_configs" ADD COLUMN "group_filter" text;
--> statement-breakpoint
ALTER TABLE "mail_groups" ADD COLUMN "provisioned_by" text;
--> statement-breakpoint
ALTER TABLE "mail_groups" ADD COLUMN "external_id" text;
--> statement-breakpoint
CREATE UNIQUE INDEX "mail_groups_provisioned" ON "mail_groups" USING btree ("org_id","provisioned_by","external_id") WHERE "mail_groups"."provisioned_by" is not null;