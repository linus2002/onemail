ALTER TABLE "login_events" ADD COLUMN "channel" text DEFAULT 'web' NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_logs_action_ip_idx" ON "audit_logs" USING btree ("action","ip","created_at");--> statement-breakpoint
CREATE INDEX "login_events_email_idx" ON "login_events" USING btree ("email","created_at");--> statement-breakpoint
CREATE INDEX "login_events_ip_idx" ON "login_events" USING btree ("ip","created_at");--> statement-breakpoint
UPDATE "login_events" SET "channel" = 'mail' WHERE "reason" ~ '^(imap|pop|smtp):';
