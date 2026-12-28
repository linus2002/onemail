-- Ninth audit, deployment. Safe to apply twice.
--
-- The inbound SMTP service reports when it runs without TLS (no readable certificate), so Admin console > Status
-- says so and published MTA-STS policies are served as "testing" meanwhile (mail/mta-sts.ts). Null: TLS is fine,
-- or not known (an older service, or another kind of service).
ALTER TABLE "service_heartbeats" ADD COLUMN IF NOT EXISTS "tls_problem" text;
