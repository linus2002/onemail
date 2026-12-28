-- Personal mailbox delegation (mail/delegation.ts). Written to be safe to apply twice.
--
-- mailbox_access rows now say who gave the access: 'admin' (an administrator, e.g. a shared mailbox member; every
-- row that existed before this migration) or 'owner' (the mailbox's owner, Settings -> Delegation). Owners only
-- change or remove the rows they gave. send_mode: how a delegate who may send does it ('as' the owner, or
-- 'on_behalf' with a Sender header naming the delegate); NULL follows the mailbox's own send_mode.
ALTER TABLE "mailbox_access" ADD COLUMN IF NOT EXISTS "granted_via" text DEFAULT 'admin' NOT NULL;
--> statement-breakpoint
ALTER TABLE "mailbox_access" ADD COLUMN IF NOT EXISTS "granted_by" uuid;
--> statement-breakpoint
ALTER TABLE "mailbox_access" ADD COLUMN IF NOT EXISTS "send_mode" text;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "mailbox_access" ADD CONSTRAINT "mailbox_access_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "mailbox_access" ADD CONSTRAINT "mailbox_access_granted_via_check" CHECK ("granted_via" IN ('admin', 'owner'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "mailbox_access" ADD CONSTRAINT "mailbox_access_send_mode_check" CHECK ("send_mode" IS NULL OR "send_mode" IN ('as', 'on_behalf'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mailbox_access_owner_granted_idx" ON "mailbox_access" ("mailbox_id") WHERE "granted_via" = 'owner';
