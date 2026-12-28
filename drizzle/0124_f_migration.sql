-- Migration from other providers (Microsoft 365 / Exchange Online and Google Workspace / Gmail over IMAP with
-- XOAUTH2), people importing their own mailbox, and more options for POP and IMAP accounts people fetch from.
-- Written to be safe to apply twice. Constant defaults only: no table rewrites.

-- One sign-in app per organization and provider (admin console, Migration). Secrets are encrypted with
-- APP_ENCRYPTION_KEY (security/crypto.ts encryptSecret) and never returned by the API.
CREATE TABLE IF NOT EXISTS "migration_oauth_apps" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "provider" text NOT NULL,
  "client_id" text DEFAULT '' NOT NULL,
  "client_secret_enc" text,
  "tenant_id" text,
  "service_account_enc" text,
  "service_account_email" text,
  "allow_user_import" boolean DEFAULT false NOT NULL,
  "created_by" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "migration_oauth_apps_org_provider" ON "migration_oauth_apps" ("org_id", "provider");

-- Sign-ins in progress: the state parameter (stored hashed), who started it and for what, the PKCE verifier
-- (encrypted). Used once, and only until expires_at (a few minutes).
CREATE TABLE IF NOT EXISTS "migration_oauth_states" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "state_hash" text NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "provider" text NOT NULL,
  "purpose" text NOT NULL,
  "target" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "verifier_enc" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "migration_oauth_states_hash" ON "migration_oauth_states" ("state_hash");
CREATE INDEX IF NOT EXISTS "migration_oauth_states_expires" ON "migration_oauth_states" ("expires_at");

-- Admin migrations: imap (any server, passwords), microsoft or google. auth_mode: password, consent (each account
-- signs in once) or service (the organization's app reads every mailbox: Microsoft application access, Google
-- service account with domain-wide delegation).
ALTER TABLE "migrations" ADD COLUMN IF NOT EXISTS "provider" text DEFAULT 'imap' NOT NULL;
ALTER TABLE "migrations" ADD COLUMN IF NOT EXISTS "auth_mode" text DEFAULT 'password' NOT NULL;
-- Consent sign-ins: the encrypted token set ({ accessToken, refreshToken, expiresAt }).
ALTER TABLE "migration_accounts" ADD COLUMN IF NOT EXISTS "oauth_enc" text;

-- Accounts people fetch from: password or oauth sign-in, one-time import or periodic fetch, POP3 leave-on-server,
-- and backoff after repeated failures (fail_count).
ALTER TABLE "external_accounts" ADD COLUMN IF NOT EXISTS "auth_kind" text DEFAULT 'password' NOT NULL;
ALTER TABLE "external_accounts" ADD COLUMN IF NOT EXISTS "oauth_provider" text;
ALTER TABLE "external_accounts" ADD COLUMN IF NOT EXISTS "oauth_enc" text;
ALTER TABLE "external_accounts" ADD COLUMN IF NOT EXISTS "mode" text DEFAULT 'periodic' NOT NULL;
ALTER TABLE "external_accounts" ADD COLUMN IF NOT EXISTS "leave_on_server" boolean DEFAULT true NOT NULL;
ALTER TABLE "external_accounts" ADD COLUMN IF NOT EXISTS "fail_count" integer DEFAULT 0 NOT NULL;
