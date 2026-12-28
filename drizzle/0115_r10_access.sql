-- Tenth audit, mail-app access. Written to be safe to apply twice.
--
-- Exchange ActiveSync devices: when the temporary policy key was handed out (a repeated Provision phase 1 within
-- minutes gets the same key), and how the device last signed in (the app password, revoked when the device is
-- blocked or wiped; or the account password).
ALTER TABLE "eas_devices" ADD COLUMN IF NOT EXISTS "pending_policy_key_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "eas_devices" ADD COLUMN IF NOT EXISTS "app_password_id" uuid;
--> statement-breakpoint
ALTER TABLE "eas_devices" ADD COLUMN IF NOT EXISTS "signed_in_with" text;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "eas_devices" ADD CONSTRAINT "eas_devices_signed_in_with_check" CHECK ("signed_in_with" IS NULL OR "signed_in_with" IN ('app_password', 'password'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
