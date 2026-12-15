-- Side effects of handling one message that must happen once even when the message is handled again (an SMTP
-- client resending after a temporary failure, a job retried after a crash): relaying a group's mail to outside
-- members, holding it for moderators, posting it to a stream, storing a report, journaling, a system message's
-- Sent copy. Each is claimed by a key (mail/once.ts); rows are pruned after 30 days.
CREATE TABLE IF NOT EXISTS "mail_once" (
	"key" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mail_once_created_idx" ON "mail_once" USING btree ("created_at");
