ALTER TABLE "domains" ADD COLUMN "dkim_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "dkim_next_selector" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "dkim_next_public_key" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "dkim_next_private_key_enc" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "dkim_retired_selector" text;--> statement-breakpoint
ALTER TABLE "domains" ADD COLUMN "dkim_retired_at" timestamp with time zone;--> statement-breakpoint
-- Domains whose DKIM record was already found in DNS keep signing.
UPDATE "domains" SET "dkim_verified_at" = now() WHERE "dkim_public_key" IS NOT NULL AND "last_dns_check"->>'dkim' = 'true';
