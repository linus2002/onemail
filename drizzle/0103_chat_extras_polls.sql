-- Chat reactions (files of chat messages live in app_files, owner_kind 'chat' / 'chat-draft') and Streams polls.
-- Written to be applied more than once safely.
CREATE TABLE IF NOT EXISTS "chat_reactions" (
  "message_id" uuid NOT NULL REFERENCES "chat_messages"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "emoji" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "chat_reactions_message_id_user_id_emoji_pk" PRIMARY KEY ("message_id", "user_id", "emoji")
);

CREATE TABLE IF NOT EXISTS "stream_polls" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "post_id" uuid NOT NULL REFERENCES "stream_posts"("id") ON DELETE cascade,
  "question" text NOT NULL,
  "multiple" boolean DEFAULT false NOT NULL,
  "closes_at" timestamp with time zone,
  "closed_at" timestamp with time zone,
  "created_by" uuid REFERENCES "users"("id") ON DELETE set null,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "stream_polls_post_idx" ON "stream_polls" ("post_id");

CREATE TABLE IF NOT EXISTS "stream_poll_options" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "poll_id" uuid NOT NULL REFERENCES "stream_polls"("id") ON DELETE cascade,
  "position" integer NOT NULL,
  "label" text NOT NULL
);
CREATE INDEX IF NOT EXISTS "stream_poll_options_poll_idx" ON "stream_poll_options" ("poll_id", "position");

CREATE TABLE IF NOT EXISTS "stream_poll_votes" (
  "poll_id" uuid NOT NULL REFERENCES "stream_polls"("id") ON DELETE cascade,
  "option_id" uuid NOT NULL REFERENCES "stream_poll_options"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "stream_poll_votes_option_id_user_id_pk" PRIMARY KEY ("option_id", "user_id")
);
CREATE INDEX IF NOT EXISTS "stream_poll_votes_poll_idx" ON "stream_poll_votes" ("poll_id", "user_id");
