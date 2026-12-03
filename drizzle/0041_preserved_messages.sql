CREATE TABLE "preserved_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"mailbox_id" uuid NOT NULL,
	"mailbox_address" text NOT NULL,
	"message_id_header" text,
	"subject" text DEFAULT '' NOT NULL,
	"from_address" text,
	"to_list" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"raw_blob_key" text NOT NULL,
	"size_bytes" integer DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "preserved_messages" ADD CONSTRAINT "preserved_messages_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "preserved_messages_org_idx" ON "preserved_messages" USING btree ("org_id","deleted_at");--> statement-breakpoint
-- Keep a copy of permanently deleted mail when the organization turned it on
-- (policies.retention.preserveDeletedDays). A trigger catches every deletion path.
-- Drafts, templates and unsent mail aren't kept; neither is mail of a mailbox that is already gone.
CREATE OR REPLACE FUNCTION preserve_deleted_message() RETURNS trigger AS $$
DECLARE
  v_org uuid; v_addr text; v_days int; v_kind text;
BEGIN
  IF OLD.raw_blob_key IS NULL THEN RETURN OLD; END IF;
  SELECT m.org_id, m.address INTO v_org, v_addr FROM mailboxes m WHERE m.id = OLD.mailbox_id;
  IF v_org IS NULL THEN RETURN OLD; END IF;
  SELECT NULLIF(o.policies->'retention'->>'preserveDeletedDays', '')::int INTO v_days FROM organizations o WHERE o.id = v_org;
  IF v_days IS NULL OR v_days <= 0 THEN RETURN OLD; END IF;
  SELECT f.kind INTO v_kind FROM folders f WHERE f.id = OLD.folder_id;
  IF v_kind IN ('drafts', 'templates', 'outbox') THEN RETURN OLD; END IF;
  INSERT INTO preserved_messages (org_id, mailbox_id, mailbox_address, message_id_header, subject, from_address, to_list, received_at, raw_blob_key, size_bytes, expires_at)
  VALUES (v_org, OLD.mailbox_id, v_addr, OLD.message_id_header, OLD.subject, OLD.from_address, OLD.to_list, OLD.received_at, OLD.raw_blob_key, OLD.size_bytes, now() + make_interval(days => v_days));
  RETURN OLD;
END
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER messages_preserve_deleted BEFORE DELETE ON messages FOR EACH ROW EXECUTE FUNCTION preserve_deleted_message();
