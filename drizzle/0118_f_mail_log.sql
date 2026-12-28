-- Admin console mail log / message trace (src/server/mail/mail-log.ts, src/server/admin/mail-log.ts).
-- Written to be safe to apply twice.
--
-- mail_log_events keeps what is not stored anywhere else: what happened to each recipient of incoming mail (accepted,
-- spam, quarantined, refused, mailbox full ...) with the connecting address and sender checks, refusals while the
-- sending server was still connected (unknown recipient, message too large), and each attempt to hand outgoing mail
-- to a remote server with its answer. Outgoing mail itself is traced from messages and deliveries.
-- Rows older than MAIL_LOG_RETENTION_DAYS (30 by default) are deleted by the hourly maintenance job.
CREATE TABLE IF NOT EXISTS "mail_log_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "trace_id" uuid NOT NULL,
  "event" text NOT NULL,
  "status" text NOT NULL,
  "mail_from" citext,
  "from_address" citext,
  "recipient" citext,
  "subject" text DEFAULT '' NOT NULL,
  "message_id_header" text,
  "remote_ip" text,
  "helo" text,
  "message_id" uuid,
  "mailbox_id" uuid,
  "delivery_id" uuid,
  "detail" jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS "mail_log_events_org_time_idx" ON "mail_log_events" ("org_id", "created_at" DESC, "id" DESC);
CREATE INDEX IF NOT EXISTS "mail_log_events_org_recipient_idx" ON "mail_log_events" ("org_id", "recipient", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mail_log_events_org_from_idx" ON "mail_log_events" ("org_id", "from_address", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "mail_log_events_org_msgid_idx" ON "mail_log_events" ("org_id", "message_id_header") WHERE "message_id_header" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "mail_log_events_delivery_idx" ON "mail_log_events" ("delivery_id") WHERE "delivery_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "mail_log_events_trace_idx" ON "mail_log_events" ("trace_id");
-- Retention prune walks the oldest rows.
CREATE INDEX IF NOT EXISTS "mail_log_events_time_idx" ON "mail_log_events" ("created_at");

-- Outgoing mail in the mail log: an organization's sent messages by time (only outbound mail that was sent).
CREATE INDEX IF NOT EXISTS "messages_outbound_sent_idx" ON "messages" ("mailbox_id", "sent_at" DESC) WHERE "direction" = 'outbound' AND "sent_at" IS NOT NULL;
