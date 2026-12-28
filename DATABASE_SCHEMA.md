# Database Schema

Source of truth: `src/server/db/schema.ts`; generated SQL in `drizzle/`. PostgreSQL 15+ with the `citext` extension (created by the migrator).

## Tenancy and isolation
`organizations` → `domains`, `mailboxes` (each has `org_id`) → `folders`, `messages`, `tags`, `filters`, … (each has `mailbox_id`).

Users reach mailboxes only through `mailbox_access(mailbox_id, user_id, permission ∈ owner|delegate|write|read)`; `granted_via` (admin | owner: the owner delegated it in Settings → Delegation, only counted while owner and delegate are active and the organization allows delegation), `granted_by` and `send_mode` (as | on_behalf, null = the mailbox's) say who gave it and how a delegate sends. Every mailbox route calls `requireMailbox()`, and every query after that is filtered by `mailbox_id`. A mailbox the user cannot see returns 404, never 403, so ids can't be probed. Org roles live in `org_members.role` (super_admin | admin | user).

## Tables

| Group | Tables | Key points |
|---|---|---|
| Identity | `users`, `sessions`, `login_events`, `auth_tokens`, `user_preferences` | Email is citext and unique. Session/reset tokens are stored as SHA-256. TOTP secret is AES-GCM encrypted. Preferences are a zod-validated JSON document |
| Tenancy | `organizations`, `org_members`, `domains`, `mailboxes`, `mailbox_aliases`, `mailbox_access` | Domain names are globally unique; DKIM private key is encrypted; quota and used bytes are tracked per mailbox |
| Mail | `folders`, `tags`, `conversations`, `messages`, `message_tags`, `attachments`, `deliveries` | See below |
| Automation | `filters`, `filter_runs`, `sender_lists`, `vacation_responders`, `vacation_log`, `signatures`, `saved_searches`, `external_accounts` | Filter conditions/actions are JSON validated by `filterInputSchema` |
| Contacts | `contacts`, `recipient_stats` | `owner_user_id` null means an organization contact |
| Platform | `jobs`, `audit_logs`, `notifications`, `service_heartbeats` | `jobs.releases` counts hand-backs at worker shutdown (only the first few return the attempt); `service_heartbeats.outgoing_paused` is what each worker reports about its relay settings (0107) |
| Smart views | `smart_view_senders`, `smart_view_backfill` | See below (migrations 0104, 0106) |
| Chat | `chat_conversations`, `chat_members`, `chat_messages`, `chat_message_pins`, `chat_thread_reads`, `chat_presence`, `chat_reactions` | `chat_reactions(message_id, user_id, emoji)` is the primary key: one of each emoji per person per message (0103). Channel names are unique per organization, ignoring case (`chat_conversations_channel_name_idx`); message text has a trigram index for search and `mentions` a GIN index (0105) |
| Streams polls | `stream_polls`, `stream_poll_options`, `stream_poll_votes` | One poll per post (unique `post_id`); `closed_at` set when closed early, `closes_at` optional deadline; options ordered by `position`; votes keyed `(option_id, user_id)`, indexed by `(poll_id, user_id)` (0103) |

### messages
- **Location.** `folder_id`. Archive is the `is_archived` flag. Snooze uses `snoozed_until` + `snooze_return_folder_id`. Trash uses `trashed_at` + `trashed_from_folder_id`, which powers restore.
- **Headers.** `message_id_header`, `in_reply_to`, and `references` (jsonb) for threading and dedupe. Address lists are jsonb `[{name,address}]`.
- **Bodies.** `text_body`; `html_body` (sanitized); `raw_blob_key` points to the original RFC 5322 bytes in blob storage.
- **Smart views.** `category` is `newsletter`, `notification` or null, decided from the headers when received mail is stored (`src/server/mail/smart-views.ts`; 0104). `category_locked` (0106) marks mail the user took out of the views ("Not a newsletter", and all mail already received from a sender taken out): neither ingest nor the backfill categorizes it again.
- **search_vector** is a *generated* tsvector: `setweight(subject,'A') || setweight(from,'B') || setweight(text_body,'C')`, with a GIN index.

**Indexes.**
- `(mailbox_id, folder_id, received_at desc)` for listing.
- Partial unread `(mailbox_id, folder_id) where not is_read` for counts.
- `(conversation_id, received_at)`.
- `(mailbox_id, message_id_header)` for dedupe and threading.
- Partial `snoozed_until`.
- Partial `(mailbox_id, category, received_at desc) where category is not null` for the smart views (0104).

### Smart views
- `smart_view_senders(mailbox_id, address citext, category, created_by, created_at)`: senders a mailbox took out of the smart views; their later mail is categorized in neither view. `category` only records which view they were taken out of. Primary key `smart_view_senders_mailbox_id_address_pk` (renamed from the unnamed `smart_view_senders_pkey` of 0104 by 0106).
- `smart_view_backfill(id = 1, after uuid, done_at)`: where the one-time backfill of mail stored before 0104 stands. The hourly maintenance job continues from `after` (message ids in order) a few batches per run until `done_at` is set; `npm run backfill:smart-views` does it in one go.
- `attachments_mailbox_files_idx (mailbox_id, message_id) where not is_inline` serves the attachments browser (0104).

### folders
- Unique `(mailbox_id, coalesce(parent_id), lower(name))`, plus unique `(mailbox_id, kind)` for system kinds.
- System kinds: inbox, drafts, templates, snoozed, sent, spam, trash, outbox. They are created by `createSystemFolders`, and the API forbids renaming or deleting them.

### jobs
- `status` pending | running | done | failed, plus `run_at`, `attempts`/`max_attempts`, `locked_at`/`locked_by`, `last_error`.
- `dedupe_key` is unique while pending or running. It is used for `mail.send`: the message id, which makes undo-send cancellation atomic.
- An insert trigger (`0001_job_notify.sql`) runs `pg_notify('rm_jobs')` to wake workers.

## Migrations
- `npm run db:generate` diffs `schema.ts` into a new SQL file.
- `npm run db:migrate` applies pending migrations. It is idempotent and also ensures `citext`.
- Custom SQL (triggers) uses `drizzle-kit generate --custom`.

## Scaling notes
- Keyset pagination: no OFFSET anywhere in the list path.
- The conversation view uses `DISTINCT ON (conversation_id)` over the folder slice. For very large folders, add a materialized `conversation_folder_summary` table maintained on write.
- Partition `messages` by `mailbox_id` hash when total rows exceed roughly 10⁸.
- Blob storage is content-addressed, so a message to N local recipients stores its raw bytes and attachments once.
