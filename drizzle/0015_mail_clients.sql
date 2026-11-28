CREATE TABLE "app_passwords" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"password_hash" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"last_used_ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_passwords_password_hash_unique" UNIQUE("password_hash")
);
--> statement-breakpoint
ALTER TABLE "folders" ADD COLUMN "uid_validity" integer DEFAULT (floor(random() * 2000000000) + 1)::int NOT NULL;--> statement-breakpoint
ALTER TABLE "folders" ADD COLUMN "uid_next" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "folders" ADD COLUMN "subscribed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "imap_uid" integer;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "imap_deleted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "imap_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pop_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pop_delete_action" text DEFAULT 'keep' NOT NULL;--> statement-breakpoint
ALTER TABLE "app_passwords" ADD CONSTRAINT "app_passwords_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_passwords_user_idx" ON "app_passwords" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "messages_imap_idx" ON "messages" USING btree ("folder_id","imap_uid");--> statement-breakpoint
-- IMAP UIDs: number existing mail per folder in arrival order, then let a trigger assign new ones.
UPDATE "messages" m SET "imap_uid" = s.rn FROM (SELECT id, row_number() OVER (PARTITION BY folder_id ORDER BY received_at, id) AS rn FROM "messages") s WHERE s.id = m.id;--> statement-breakpoint
UPDATE "folders" f SET "uid_next" = coalesce((SELECT max(imap_uid) FROM "messages" WHERE folder_id = f.id), 0) + 1;--> statement-breakpoint
CREATE OR REPLACE FUNCTION rm_assign_imap_uid() RETURNS trigger AS $$
BEGIN
  -- A message gets a fresh UID whenever it enters a folder (insert, move, restore, snooze return...).
  IF TG_OP = 'INSERT' OR NEW.folder_id IS DISTINCT FROM OLD.folder_id THEN
    UPDATE folders SET uid_next = uid_next + 1 WHERE id = NEW.folder_id RETURNING uid_next - 1 INTO NEW.imap_uid;
    NEW.imap_deleted := false;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER messages_imap_uid BEFORE INSERT OR UPDATE OF folder_id ON "messages" FOR EACH ROW EXECUTE FUNCTION rm_assign_imap_uid();
