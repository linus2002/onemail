-- Recipient suggestions and "@" mentions (mail/directory.ts) look people and groups up with ILIKE '%…%'
-- on names and addresses: trigram indexes let those lookups use an index instead of scanning.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "users_display_name_trgm_idx" ON "users" USING gin ("display_name" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mailboxes_address_trgm_idx" ON "mailboxes" USING gin (("address"::text) gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_groups_name_trgm_idx" ON "mail_groups" USING gin ("name" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_groups_address_trgm_idx" ON "mail_groups" USING gin (("address"::text) gin_trgm_ops);
