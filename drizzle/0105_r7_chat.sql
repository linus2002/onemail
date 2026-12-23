-- Team chat, seventh audit: indexes for mentions, message search, unread counts and chat file quotas, and
-- channel names unique per organization (case-insensitive). Written to be applied more than once safely.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
-- "Messages that mention you": mentions @> array[user].
CREATE INDEX IF NOT EXISTS "chat_messages_mentions_idx" ON "chat_messages" USING gin ("mentions");
--> statement-breakpoint
-- Chat search: body ILIKE '%…%'.
CREATE INDEX IF NOT EXISTS "chat_messages_body_trgm_idx" ON "chat_messages" USING gin ("body" gin_trgm_ops);
--> statement-breakpoint
-- Threads someone took part in, and "frequent" people: messages by sender, newest first.
CREATE INDEX IF NOT EXISTS "chat_messages_sender_idx" ON "chat_messages" ("sender_id", "created_at");
--> statement-breakpoint
-- Per-person storage of chat files (sent and drafts).
CREATE INDEX IF NOT EXISTS "app_files_chat_uploader_idx" ON "app_files" ("uploaded_by") WHERE "owner_kind" IN ('chat', 'chat-draft');
--> statement-breakpoint
-- One channel per name in an organization, whatever the case. Older data may hold duplicates (the check was in
-- code only): they are renamed "name (2)", "name (3)"… first, so the index can always be created.
DO $$
DECLARE
  r record;
  n integer;
  candidate text;
BEGIN
  FOR r IN
    SELECT id, org_id, name, row_number() OVER (PARTITION BY org_id, lower(name) ORDER BY created_at, id) AS rn
    FROM chat_conversations WHERE kind = 'channel' AND name IS NOT NULL
  LOOP
    IF r.rn > 1 THEN
      n := r.rn;
      LOOP
        candidate := left(r.name, 70) || ' (' || n || ')';
        EXIT WHEN NOT EXISTS (SELECT 1 FROM chat_conversations c WHERE c.org_id = r.org_id AND c.kind = 'channel' AND lower(c.name) = lower(candidate));
        n := n + 1;
      END LOOP;
      UPDATE chat_conversations SET name = candidate WHERE id = r.id;
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "chat_conversations_channel_name_idx" ON "chat_conversations" ("org_id", lower("name")) WHERE "kind" = 'channel';
