-- Ninth audit, mail-app access. Written to be safe to apply twice.
--
-- Exchange ActiveSync devices: the policy key handshake (a temporary key until the device acknowledges the
-- policy) and what an administrator or the person decided about the device (block it, wipe it).
ALTER TABLE "eas_devices" ADD COLUMN IF NOT EXISTS "pending_policy_key" text;
--> statement-breakpoint
ALTER TABLE "eas_devices" ADD COLUMN IF NOT EXISTS "status" text NOT NULL DEFAULT 'allowed';
--> statement-breakpoint
ALTER TABLE "eas_devices" ADD COLUMN IF NOT EXISTS "wipe_requested_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "eas_devices" ADD COLUMN IF NOT EXISTS "wiped_at" timestamp with time zone;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "eas_devices" ADD CONSTRAINT "eas_devices_status_check" CHECK ("status" IN ('allowed', 'blocked', 'wipe_pending', 'wiped'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
