CREATE TABLE "eas_devices" (
	"user_id" uuid NOT NULL,
	"device_id" text NOT NULL,
	"device_type" text DEFAULT '' NOT NULL,
	"user_agent" text,
	"info" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"policy_key" text,
	"last_ping" jsonb,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eas_devices_user_id_device_id_pk" PRIMARY KEY("user_id","device_id")
);
--> statement-breakpoint
CREATE TABLE "eas_sync_states" (
	"user_id" uuid NOT NULL,
	"device_id" text NOT NULL,
	"collection_id" text NOT NULL,
	"sync_key" integer NOT NULL,
	"snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"prev_sync_key" integer,
	"prev_snapshot" jsonb,
	"filter_type" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "eas_sync_states_user_id_device_id_collection_id_pk" PRIMARY KEY("user_id","device_id","collection_id")
);
--> statement-breakpoint
ALTER TABLE "eas_devices" ADD CONSTRAINT "eas_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "eas_sync_states" ADD CONSTRAINT "eas_sync_states_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;