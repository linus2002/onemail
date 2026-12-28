-- December 2026 features: phishing protection for people (reports, admin review) and calendar extras (files on
-- events, rooms that need approval). ASCII only; safe to apply twice.

-- Messages people reported as phishing (mail/phishing-reports.ts). One row per reporter and message; the admin
-- console groups rows with the same Message-ID, and releasing or deleting acts on every copy in the organization.
CREATE TABLE IF NOT EXISTS "phishing_reports" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "mailbox_id" uuid NOT NULL REFERENCES "mailboxes"("id") ON DELETE CASCADE,
  "message_id" uuid REFERENCES "messages"("id") ON DELETE SET NULL,
  "reporter_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "message_id_header" text,
  "from_address" text,
  "from_name" text,
  "subject" text DEFAULT '' NOT NULL,
  "snippet" text DEFAULT '' NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "resolved_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "resolved_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "phishing_reports_org_idx" ON "phishing_reports" ("org_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "phishing_reports_msgid_idx" ON "phishing_reports" ("org_id", "message_id_header");
CREATE UNIQUE INDEX IF NOT EXISTS "phishing_reports_once_idx" ON "phishing_reports" ("mailbox_id", "message_id");

-- Finding every copy of a reported message in the organization by its Message-ID (messages_msgid_idx is per mailbox).
CREATE INDEX IF NOT EXISTS "messages_msgid_header_idx" ON "messages" ("message_id_header") WHERE "message_id_header" IS NOT NULL;

-- Files attached to events (apps/event-attachments.ts): uploaded like mail attachments (quota, virus scan), kept
-- out of the unsent-upload cleanup while an event holds them.
CREATE TABLE IF NOT EXISTS "event_attachments" (
  "event_id" uuid NOT NULL REFERENCES "events"("id") ON DELETE CASCADE,
  "attachment_id" uuid NOT NULL REFERENCES "attachments"("id") ON DELETE CASCADE,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "event_attachments_pk" PRIMARY KEY ("event_id", "attachment_id")
);
CREATE INDEX IF NOT EXISTS "event_attachments_attachment_idx" ON "event_attachments" ("attachment_id");

-- Rooms and equipment that need approval (apps/resource-approvals.ts). Constant defaults: no table rewrite.
ALTER TABLE "calendar_resources" ADD COLUMN IF NOT EXISTS "requires_approval" boolean DEFAULT false NOT NULL;
ALTER TABLE "calendar_resources" ADD COLUMN IF NOT EXISTS "approver_user_ids" jsonb DEFAULT '[]'::jsonb NOT NULL;
-- A booking is confirmed, pending (waiting for an approver; holds the slot as tentative) or declined (frees it).
-- "timing" is the event's time and repeat rule the request or decision was for: a moved event asks again.
ALTER TABLE "resource_bookings" ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'confirmed' NOT NULL;
ALTER TABLE "resource_bookings" ADD COLUMN IF NOT EXISTS "timing" text;
ALTER TABLE "resource_bookings" ADD COLUMN IF NOT EXISTS "decided_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL;
ALTER TABLE "resource_bookings" ADD COLUMN IF NOT EXISTS "decided_at" timestamp with time zone;
ALTER TABLE "resource_bookings" ADD COLUMN IF NOT EXISTS "note" text DEFAULT '' NOT NULL;
CREATE INDEX IF NOT EXISTS "resource_bookings_pending_idx" ON "resource_bookings" ("resource_id") WHERE "status" = 'pending';
