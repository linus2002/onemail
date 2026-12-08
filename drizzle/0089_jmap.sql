CREATE TABLE "jmap_destroyed" (
	"mailbox_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	"conversation_id" uuid,
	"modseq" bigint DEFAULT nextval('imap_modseq_seq') NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "jmap_destroyed_mailbox_modseq_idx" ON "jmap_destroyed" USING btree ("mailbox_id","modseq");--> statement-breakpoint
-- Deleting mail is recorded for JMAP clients (Email/changes "destroyed").
CREATE OR REPLACE FUNCTION rm_jmap_destroyed() RETURNS trigger AS $$
BEGIN
  INSERT INTO jmap_destroyed (mailbox_id, message_id, conversation_id) SELECT mailbox_id, id, conversation_id FROM gone;
  RETURN NULL;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER messages_jmap_destroyed AFTER DELETE ON "messages" REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION rm_jmap_destroyed();
