CREATE TABLE "eas_client_ids" (
	"user_id" uuid NOT NULL,
	"device_id" text NOT NULL,
	"collection_id" text NOT NULL,
	"client_id" text NOT NULL,
	"server_id" text NOT NULL,
	"sync_key" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eas_client_ids_user_id_device_id_collection_id_client_id_pk" PRIMARY KEY("user_id","device_id","collection_id","client_id")
);
--> statement-breakpoint
CREATE TABLE "eas_items" (
	"user_id" uuid NOT NULL,
	"device_id" text NOT NULL,
	"collection_id" text NOT NULL,
	"item_id" text NOT NULL,
	"version" text NOT NULL,
	"key_added" integer NOT NULL,
	"key_removed" integer,
	CONSTRAINT "eas_items_user_id_device_id_collection_id_item_id_key_added_pk" PRIMARY KEY("user_id","device_id","collection_id","item_id","key_added")
);
--> statement-breakpoint
ALTER TABLE "eas_client_ids" ADD CONSTRAINT "eas_client_ids_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eas_items" ADD CONSTRAINT "eas_items_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Collection states kept whole snapshots before; they now live in eas_items. Devices with an old state get
-- "invalid sync key" and start the collection over (the folder list's state is kept as it was).
DELETE FROM "eas_sync_states" WHERE "collection_id" <> 'folders';--> statement-breakpoint
-- Same as 0059, plus: a draft saved again in place (new subject, body, recipients, files: saving always sets a new
-- received_at) gets a new mod-sequence, so IMAP, JMAP and ActiveSync see the change. Only cheap columns are compared.
CREATE OR REPLACE FUNCTION rm_bump_imap_modseq() RETURNS trigger AS $$
DECLARE v bigint;
BEGIN
  IF NEW.imap_modseq IS NOT DISTINCT FROM OLD.imap_modseq AND (
       NEW.is_read IS DISTINCT FROM OLD.is_read OR NEW.is_answered IS DISTINCT FROM OLD.is_answered
    OR NEW.flag IS DISTINCT FROM OLD.flag OR NEW.imap_deleted IS DISTINCT FROM OLD.imap_deleted
    OR NEW.is_forwarded IS DISTINCT FROM OLD.is_forwarded OR NEW.folder_id IS DISTINCT FROM OLD.folder_id
    OR NEW.received_at IS DISTINCT FROM OLD.received_at OR NEW.subject IS DISTINCT FROM OLD.subject
    OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes OR NEW.has_attachments IS DISTINCT FROM OLD.has_attachments
    OR NEW.raw_blob_key IS DISTINCT FROM OLD.raw_blob_key) THEN
    NEW.imap_modseq := nextval('imap_modseq_seq');
  END IF;
  IF NEW.folder_id IS DISTINCT FROM OLD.folder_id THEN
    v := nextval('imap_modseq_seq');
    UPDATE folders SET modseq_floor = v WHERE id = OLD.folder_id;
    IF OLD.imap_uid IS NOT NULL THEN
      INSERT INTO imap_vanished (folder_id, uid, modseq) VALUES (OLD.folder_id, OLD.imap_uid, v)
      ON CONFLICT (folder_id, uid) DO UPDATE SET modseq = excluded.modseq, created_at = now();
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;