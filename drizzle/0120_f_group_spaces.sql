-- Group spaces in Streams: shared tasks, events and notes of a Streams group (apps/group-spaces.ts), and the
-- short activity entries they post into the group's feed. Written to be safe to apply twice.
ALTER TABLE "stream_posts" ADD COLUMN IF NOT EXISTS "activity" jsonb;

CREATE TABLE IF NOT EXISTS "stream_tasks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "group_id" uuid NOT NULL REFERENCES "stream_groups"("id") ON DELETE cascade,
  "created_by" uuid REFERENCES "users"("id") ON DELETE set null,
  "title" text NOT NULL,
  "notes" text DEFAULT '' NOT NULL,
  "priority" text DEFAULT 'none' NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "due_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "stream_tasks_priority_check" CHECK ("priority" IN ('high', 'medium', 'low', 'none')),
  CONSTRAINT "stream_tasks_status_check" CHECK ("status" IN ('open', 'in_progress', 'done'))
);
CREATE INDEX IF NOT EXISTS "stream_tasks_group_idx" ON "stream_tasks" ("group_id", "status");

CREATE TABLE IF NOT EXISTS "stream_task_assignees" (
  "task_id" uuid NOT NULL REFERENCES "stream_tasks"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  CONSTRAINT "stream_task_assignees_task_id_user_id_pk" PRIMARY KEY ("task_id", "user_id")
);
CREATE INDEX IF NOT EXISTS "stream_task_assignees_user_idx" ON "stream_task_assignees" ("user_id");

CREATE TABLE IF NOT EXISTS "stream_task_comments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "task_id" uuid NOT NULL REFERENCES "stream_tasks"("id") ON DELETE cascade,
  "author_id" uuid REFERENCES "users"("id") ON DELETE set null,
  "text" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "stream_task_comments_task_idx" ON "stream_task_comments" ("task_id", "created_at");

CREATE TABLE IF NOT EXISTS "stream_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "group_id" uuid NOT NULL REFERENCES "stream_groups"("id") ON DELETE cascade,
  "created_by" uuid REFERENCES "users"("id") ON DELETE set null,
  "uid" text NOT NULL,
  "title" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "location" text DEFAULT '' NOT NULL,
  "starts_at" timestamp with time zone NOT NULL,
  "ends_at" timestamp with time zone NOT NULL,
  "all_day" boolean DEFAULT false NOT NULL,
  "timezone" text DEFAULT 'UTC' NOT NULL,
  "rrule" text,
  "exdates" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "stream_events_group_idx" ON "stream_events" ("group_id", "starts_at");

CREATE TABLE IF NOT EXISTS "stream_event_rsvps" (
  "event_id" uuid NOT NULL REFERENCES "stream_events"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "status" text NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "stream_event_rsvps_event_id_user_id_pk" PRIMARY KEY ("event_id", "user_id"),
  CONSTRAINT "stream_event_rsvps_status_check" CHECK ("status" IN ('accepted', 'tentative', 'declined'))
);

-- Groups whose events someone has turned off in their Calendar (the overlay is on by default).
CREATE TABLE IF NOT EXISTS "stream_calendar_hidden" (
  "group_id" uuid NOT NULL REFERENCES "stream_groups"("id") ON DELETE cascade,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  CONSTRAINT "stream_calendar_hidden_group_id_user_id_pk" PRIMARY KEY ("group_id", "user_id")
);

CREATE TABLE IF NOT EXISTS "stream_notes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "group_id" uuid NOT NULL REFERENCES "stream_groups"("id") ON DELETE cascade,
  "created_by" uuid REFERENCES "users"("id") ON DELETE set null,
  "updated_by" uuid REFERENCES "users"("id") ON DELETE set null,
  "title" text DEFAULT '' NOT NULL,
  "html" text DEFAULT '' NOT NULL,
  "text" text DEFAULT '' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "stream_notes_group_idx" ON "stream_notes" ("group_id", "updated_at");
