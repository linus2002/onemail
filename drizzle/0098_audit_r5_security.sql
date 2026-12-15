-- Who last saved a mailbox's automatic reply: a delegate's reply is switched off when they lose access or are
-- suspended (auth/authz.ts dropDelegatedForwarding). Replies saved before this have no one recorded and stay as they are.
ALTER TABLE "vacation_responders" ADD COLUMN IF NOT EXISTS "updated_by" uuid REFERENCES "users"("id") ON DELETE SET NULL;
--> statement-breakpoint
-- Anyone with admin access signs in with their Relaymail password, never the directory's (directory/sync.ts
-- checkDirectoryPassword): whoever can change the directory settings could otherwise point it at their own server
-- and sign in as them. Administrators and custom-role holders linked to the directory before are unlinked. An
-- account the directory created has no Relaymail password yet: the super admin sets one with "Reset password".
UPDATE "users" SET "directory_managed" = false, "directory_suspended" = false
WHERE "directory_managed" AND "id" IN (SELECT "user_id" FROM "org_members" WHERE "role" <> 'user' OR "custom_role_id" IS NOT NULL);
