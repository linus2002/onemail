-- Fourth December 2026 audit (security): indexes for hot lookups, and who added forwarding (addresses and filters),
-- so a delegate's forwarding stops when their access to the mailbox does.
CREATE INDEX IF NOT EXISTS "sessions_saml_idx" ON "sessions" ("saml_org_id", "saml_name_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webauthn_login_challenges_expires_idx" ON "webauthn_login_challenges" ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "auth_tokens_user_kind_idx" ON "auth_tokens" ("kind", "user_id", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "auth_tokens_org_kind_idx" ON "auth_tokens" ("org_id", "kind");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "auth_tokens_email_kind_idx" ON "auth_tokens" ("kind", "email");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "auth_tokens_expires_idx" ON "auth_tokens" ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mailbox_aliases_mailbox_idx" ON "mailbox_aliases" ("mailbox_id");
--> statement-breakpoint
ALTER TABLE "forwarding_addresses" ADD COLUMN IF NOT EXISTS "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "filters" ADD COLUMN IF NOT EXISTS "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL;
