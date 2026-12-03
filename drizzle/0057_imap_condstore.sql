-- IMAP CONDSTORE (RFC 7162): one mod-sequence counter for all mail; messages carry the value of their last change.
CREATE SEQUENCE IF NOT EXISTS "imap_modseq_seq";--> statement-breakpoint
ALTER TABLE "folders" ADD COLUMN "modseq_floor" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "imap_modseq" bigint DEFAULT nextval('imap_modseq_seq') NOT NULL;--> statement-breakpoint
CREATE INDEX "messages_folder_modseq_idx" ON "messages" USING btree ("folder_id", "imap_modseq");--> statement-breakpoint
-- A change mail apps can see (read, answered, flagged, deleted mark, forwarded, folder) gets a new mod-sequence.
-- Setting imap_modseq directly (tag changes, below) is kept as is.
CREATE OR REPLACE FUNCTION rm_bump_imap_modseq() RETURNS trigger AS $$
BEGIN
  IF NEW.imap_modseq IS NOT DISTINCT FROM OLD.imap_modseq AND (
       NEW.is_read IS DISTINCT FROM OLD.is_read OR NEW.is_answered IS DISTINCT FROM OLD.is_answered
    OR NEW.flag IS DISTINCT FROM OLD.flag OR NEW.imap_deleted IS DISTINCT FROM OLD.imap_deleted
    OR NEW.is_forwarded IS DISTINCT FROM OLD.is_forwarded OR NEW.folder_id IS DISTINCT FROM OLD.folder_id) THEN
    NEW.imap_modseq := nextval('imap_modseq_seq');
  END IF;
  -- Leaving a folder is an expunge there.
  IF NEW.folder_id IS DISTINCT FROM OLD.folder_id THEN
    UPDATE folders SET modseq_floor = nextval('imap_modseq_seq') WHERE id = OLD.folder_id;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER messages_imap_modseq BEFORE UPDATE ON "messages" FOR EACH ROW EXECUTE FUNCTION rm_bump_imap_modseq();--> statement-breakpoint
-- Deleting mail is an expunge in its folders (one update per folder, not per message).
CREATE OR REPLACE FUNCTION rm_expunge_imap_modseq() RETURNS trigger AS $$
BEGIN
  UPDATE folders SET modseq_floor = nextval('imap_modseq_seq') WHERE id IN (SELECT DISTINCT folder_id FROM gone);
  RETURN NULL;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER messages_imap_expunge AFTER DELETE ON "messages" REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION rm_expunge_imap_modseq();--> statement-breakpoint
-- Tags are keywords: adding or removing one changes the message's flags.
CREATE OR REPLACE FUNCTION rm_tag_imap_modseq() RETURNS trigger AS $$
BEGIN
  UPDATE messages SET imap_modseq = nextval('imap_modseq_seq') WHERE id IN (SELECT DISTINCT message_id FROM changed);
  RETURN NULL;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER message_tags_imap_added AFTER INSERT ON "message_tags" REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION rm_tag_imap_modseq();--> statement-breakpoint
CREATE TRIGGER message_tags_imap_removed AFTER DELETE ON "message_tags" REFERENCING OLD TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION rm_tag_imap_modseq();
