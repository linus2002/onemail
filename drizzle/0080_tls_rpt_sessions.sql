CREATE TABLE "tls_rpt_sessions" (
	"day" text NOT NULL,
	"domain" "citext" NOT NULL,
	"policy_type" text NOT NULL,
	"policy_strings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"mx_hosts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"success" integer DEFAULT 0 NOT NULL,
	"failures" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reported_at" timestamp with time zone,
	CONSTRAINT "tls_rpt_sessions_day_domain_policy_type_pk" PRIMARY KEY("day","domain","policy_type")
);
