# Database Schema

Source of truth: `src/server/db/schema.ts`; generated SQL in `drizzle/`. PostgreSQL 15+ with the `citext` extension (created by the migrator).

## Tenancy and isolation
`organizations` → `domains`, `mailboxes` (each has `org_id`) → `folders`, `messages`, `tags`, `filters`, … (each has `mailbox_id`).

Users reach mailboxes only through `mailbox_access(mailbox_id, user_id, permission ∈ owner|delegate|write|read)`. Every mailbox route calls `requireMailbox()`, and every query after that is filtered by `mailbox_id`. A mailbox the user cannot see returns 404, never 403, so ids can't be probed. Org roles live in `org_members.role` (super_admin | admin | user).

## Tables

| Group | Tables | Key points |
|---|---|---|
| Identity | `users`, `sessions`, `login_events`, `auth_tokens`, `user_preferences` | Email is citext and unique. Session/reset tokens are stored as SHA-256. TOTP secret is AES-GCM encrypted. Preferences are a zod-validated JSON document |
| Tenancy | `organizations`, `org_members`, `domains`, `mailboxes`, `mailbox_aliases`, `mailbox_access` | Domain names are globally unique; DKIM private key is encrypted; quota and used bytes are tracked per mailbox |
| Mail | `folders`, `tags`, `conversations`, `messages`, `message_tags`, `attachments`, `deliveries` | See below |
| Automation | `filters`, `filter_runs`, `sender_lists`, `vacation_responders`, `vacation_log`, `signatures`, `saved_searches`, `external_accounts` | Filter conditions/actions are JSON validated by `filterInputSchema` |
| Contacts | `contacts`, `recipient_stats` | `owner_user_id` null means an organization contact |
| Platform | `jobs`, `audit_logs`, `notifications` | |

### messages
- **Location.** `folder_id`. Archive is the `is_archived` flag. Snooze uses `snoozed_until` + `snooze_return_folder_id`. Trash uses `trashed_at` + `trashed_from_folder_id`, which powers restore.
- **Headers.** `message_id_header`, `in_reply_to`, and `references` (jsonb) for threading and dedupe. Address lists are jsonb `[{name,address}]`.
- **Bodies.** `text_body`; `html_body` (sanitized); `raw_blob_key` points to the original RFC 5322 bytes in blob storage.
- **search_vector** is a *generated* tsvector: `setweight(subject,'A') || setweight(from,'B') || setweight(text_body,'C')`, with a GIN index.

**Indexes.**
- `(mailbox_id, folder_id, received_at desc)` for listing.
- Partial unread `(mailbox_id, folder_id) where not is_read` for counts.
- `(conversation_id, received_at)`.
- `(mailbox_id, message_id_header)` for dedupe and threading.
- Partial `snoozed_until`.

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
