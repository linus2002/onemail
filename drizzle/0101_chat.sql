-- Team chat (src/server/chat): conversations (direct, group, channels), members, messages with threads, pins and presence.
-- Written to be applied more than once safely.
CREATE TABLE IF NOT EXISTS "chat_conversations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE cascade,
  "kind" text NOT NULL,
  "name" text,
  "description" text DEFAULT '' NOT NULL,
  "visibility" text DEFAULT 'private' NOT NULL,
  "dm_key" text UNIQUE,
  "created_by" uuid REFERENCES "users"("id") ON DELETE set null,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_message_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "chat_conversations_org_idx" ON "chat_conversations" ("org_id", "kind");

CREATE TABLE IF NOT EXISTS "chat_members" (
  "conversation_id" uuid NOT NULL REFERENCES "chat_conversations"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "role" text DEFAULT 'member' NOT NULL,
  "last_read_at" timestamp with time zone DEFAULT now() NOT NULL,
  "pinned_at" timestamp with time zone,
  "muted" boolean DEFAULT false NOT NULL,
  "joined_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chat_members_conversation_id_user_id_pk" PRIMARY KEY ("conversation_id", "user_id")
);
CREATE INDEX IF NOT EXISTS "chat_members_user_idx" ON "chat_members" ("user_id");

CREATE TABLE IF NOT EXISTS "chat_messages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "conversation_id" uuid NOT NULL REFERENCES "chat_conversations"("id") ON DELETE cascade,
  "sender_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "parent_id" uuid REFERENCES "chat_messages"("id") ON DELETE cascade,
  "body" text NOT NULL,
  "mentions" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "edited_at" timestamp with time zone,
  "deleted_at" timestamp with time zone
);
CREATE INDEX IF NOT EXISTS "chat_messages_conv_idx" ON "chat_messages" ("conversation_id", "created_at");
CREATE INDEX IF NOT EXISTS "chat_messages_parent_idx" ON "chat_messages" ("parent_id");

CREATE TABLE IF NOT EXISTS "chat_message_pins" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "message_id" uuid NOT NULL REFERENCES "chat_messages"("id") ON DELETE cascade,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chat_message_pins_user_id_message_id_pk" PRIMARY KEY ("user_id", "message_id")
);

CREATE TABLE IF NOT EXISTS "chat_thread_reads" (
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "parent_id" uuid NOT NULL REFERENCES "chat_messages"("id") ON DELETE cascade,
  "last_read_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chat_thread_reads_user_id_parent_id_pk" PRIMARY KEY ("user_id", "parent_id")
);

CREATE TABLE IF NOT EXISTS "chat_presence" (
  "user_id" uuid PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "status" text DEFAULT 'available' NOT NULL,
  "manual_status" text,
  "last_active_at" timestamp with time zone,
  "last_heartbeat_at" timestamp with time zone
);
