CREATE TABLE "imap_vanished" (
	"folder_id" uuid NOT NULL,
	"uid" integer NOT NULL,
	"modseq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "imap_vanished_folder_id_uid_pk" PRIMARY KEY("folder_id","uid")
);
--> statement-breakpoint
ALTER TABLE "folders" ADD COLUMN "vanished_floor" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "imap_vanished" ADD CONSTRAINT "imap_vanished_folder_id_folders_id_fk" FOREIGN KEY ("folder_id") REFERENCES "public"."folders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "imap_vanished_folder_modseq_idx" ON "imap_vanished" USING btree ("folder_id","modseq");--> statement-breakpoint
-- Expunges before this migration were not logged: the log is complete only from each folder's last expunge on.
UPDATE "folders" SET "vanished_floor" = "modseq_floor";--> statement-breakpoint
-- Same as 0057, plus: leaving a folder logs the old UID as vanished, with the folder's new mod-sequence.
CREATE OR REPLACE FUNCTION rm_bump_imap_modseq() RETURNS trigger AS $$
DECLARE v bigint;
BEGIN
  IF NEW.imap_modseq IS NOT DISTINCT FROM OLD.imap_modseq AND (
       NEW.is_read IS DISTINCT FROM OLD.is_read OR NEW.is_answered IS DISTINCT FROM OLD.is_answered
    OR NEW.flag IS DISTINCT FROM OLD.flag OR NEW.imap_deleted IS DISTINCT FROM OLD.imap_deleted
    OR NEW.is_forwarded IS DISTINCT FROM OLD.is_forwarded OR NEW.folder_id IS DISTINCT FROM OLD.folder_id) THEN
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
END $$ LANGUAGE plpgsql;--> statement-breakpoint
-- Deleting mail: one new mod-sequence per folder, and every UID logged as vanished.
-- Folders that are themselves being deleted (cascade) are skipped.
CREATE OR REPLACE FUNCTION rm_expunge_imap_modseq() RETURNS trigger AS $$
BEGIN
  -- x is materialized once (volatile nextval), so the floor and the log get the same value per folder.
  WITH x AS (
    SELECT d.folder_id, nextval('imap_modseq_seq') AS v
    FROM (SELECT DISTINCT g.folder_id FROM gone g JOIN folders f ON f.id = g.folder_id) d
  ), bumped AS (
    UPDATE folders SET modseq_floor = x.v FROM x WHERE folders.id = x.folder_id RETURNING folders.id
  )
  INSERT INTO imap_vanished (folder_id, uid, modseq)
    SELECT g.folder_id, g.imap_uid, x.v FROM gone g JOIN x ON x.folder_id = g.folder_id WHERE g.imap_uid IS NOT NULL
  ON CONFLICT (folder_id, uid) DO UPDATE SET modseq = excluded.modseq, created_at = now();
  RETURN NULL;
END $$ LANGUAGE plpgsql;
