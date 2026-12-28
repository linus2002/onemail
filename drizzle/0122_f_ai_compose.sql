-- December 2026 features: AI extras and composer safety. Written to be safe to apply twice.
--
-- Text snippets: reusable text a person puts into a message (composer Snippets button, or "#name"). owner_user_id
-- null: shared with the whole organization (managed by administrators).
CREATE TABLE IF NOT EXISTS "text_snippets" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "owner_user_id" uuid REFERENCES "users"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "html" text NOT NULL,
  "text" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "text_snippets_owner_idx" ON "text_snippets" ("owner_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "text_snippets_org_idx" ON "text_snippets" ("org_id");
--> statement-breakpoint
-- One name per person, and one per organization among the shared ones (in any letter case).
CREATE UNIQUE INDEX IF NOT EXISTS "text_snippets_own_name_idx" ON "text_snippets" ("owner_user_id", lower("name")) WHERE "owner_user_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "text_snippets_shared_name_idx" ON "text_snippets" ("org_id", lower("name")) WHERE "owner_user_id" IS NULL;
