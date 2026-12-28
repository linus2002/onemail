-- Tenth audit, sending and smart views. Small changes only; written to be safe to apply twice.
--
-- The server's relay refusing our login (535): one row says until when nobody tries it again (mail/relay-breaker.ts).
-- Held deliveries wait without connecting; one probe tries the relay when the time is up, with a growing pause
-- (5, 10, 20, 40 minutes, then every hour) while it keeps refusing.
CREATE TABLE IF NOT EXISTS "relay_breaker" (
  "id" integer PRIMARY KEY DEFAULT 1 CHECK ("id" = 1),
  "failures" integer NOT NULL DEFAULT 0,
  "refused_until" timestamp with time zone,
  "probe_at" timestamp with time zone,
  "detail" text,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- A delivery to a local recipient (their copy put in their mailbox here), set when the delivery is created, so the
-- sender's "Sending..." notice no longer looks through the jobs for it (mail/compose-service.ts sendState). Rows made
-- before this stay null: not known.
ALTER TABLE "deliveries" ADD COLUMN IF NOT EXISTS "local" boolean;
--> statement-breakpoint
-- The one-off newsletter re-check walks newsletters in id order (mail/smart-views.ts recheckNewsletters): a partial
-- index of just those, instead of the whole table in id order. Building it reads the messages table once.
CREATE INDEX IF NOT EXISTS "messages_newsletter_id_idx" ON "messages" USING btree ("id") WHERE "category" = 'newsletter';
