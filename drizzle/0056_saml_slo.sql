ALTER TABLE "sessions" ADD COLUMN "saml_org_id" uuid;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "saml_name_id" text;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "saml_name_id_format" text;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "saml_session_index" text;
--> statement-breakpoint
ALTER TABLE "sso_configs" ADD COLUMN "idp_slo_url" text;
--> statement-breakpoint
ALTER TABLE "sso_configs" ADD COLUMN "allow_idp_initiated" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "sso_configs" ADD COLUMN "sign_requests" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "sso_configs" ADD COLUMN "sp_private_key_enc" text;
--> statement-breakpoint
ALTER TABLE "sso_configs" ADD COLUMN "sp_cert" text;