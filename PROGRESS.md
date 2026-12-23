# Progress — development checkpoint

_Last updated: 2026-11-26 (session 1)._ Read this first when resuming. Details live in FEATURE_PARITY_MATRIX.md (per-feature status) and IMPLEMENTATION_PLAN.md (roadmap).

## Current state (verified)
- `npx tsc --noEmit`: clean
- `npx next build`: clean (no warnings)
- `npm test`: 37/37 passing (unit + integration on a real Postgres test DB)
- Live smoke test: 15/15 passing, run against `next start`, the worker and the SMTP service. It covered register, CSRF block, tenant isolation, send with undo window, worker delivery, SSE event, sanitization, flag action, SMTP accept, unknown-recipient 550, no open relay, and operator search.
- **Not yet verified:** the React UI has been typechecked and builds, but has **not been click-tested in a real browser**. Do that first next session: register → compose → send → reply → filters → settings.

## Completed
- Phase 1: public-docs functional audit → FEATURE_PARITY_MATRIX.md.
- Phase 2: architecture, schema (migrations 0000, 0001), API contract, security model.
- Phase 3 core:
  - auth with TOTP, throttling, sessions and login history
  - multi-tenant provisioning, authz, audit log
  - blob store, job engine, real-time (NOTIFY/SSE)
  - inbound SMTP service, ingest pipeline (SPF/DKIM/DMARC, spam, dedupe, threading, rules, quota), outbound delivery (relay/direct-MX, DKIM, retries, bounces), worker
- Phase 4 mail workspace:
  - folders/views/tags pane, virtualized list, conversation reader (sandboxed)
  - composer: rich/plain, attachments, inline images, autocomplete, signatures, templates, autosave, undo send, schedule send
  - bulk actions with undo, drag-and-drop, search and advanced search, keyboard shortcuts
  - settings: appearance, mail view, compose, signatures, filters, vacation, anti-spam, security
  - responsive layout, light/dark

## Productivity apps (session 1, part 3)
- Calendar, ToDo, Notes, Contacts and Bookmarks are built:
  - schema in migration 0002
  - API in `src/server/apps/routes.ts`, all per-user scoped
  - engines `src/server/apps/recurrence.ts` and `src/server/apps/formats.ts`
  - UI in `src/client/apps/*`, with app-rail entries in `MailApp.tsx`
- The Calendar API lives under `/api/calendar/events`, because `/api/events` is the SSE stream.
- Verified: 45/45 tests (new unit tests for recurrence, ICS, vCard/CSV, duplicates, plus an occurrence-expansion DB test) and a 24-check live API run, including cross-user isolation.
- Remaining work per module is listed in FEATURE_PARITY_MATRIX.md §G–L.

## Calendar reminders & invitations (session 1, part 4)
- `src/server/apps/calendar-service.ts` holds the event writes, the reminder scheduler, and the iTIP invite, RSVP and incoming-reply processing.
- Job queues: `calendar.reminder`, `calendar.invite`, `calendar.itip`. Ingest enqueues `calendar.itip` for any mail with a text/calendar or .ics part.
- Migration 0003 adds `events.organizer` (null = my event; otherwise an invitation copy) and `events.sequence`.
- `src/server/mail/system-send.ts` holds the shared system-mail sending path (auto replies, forwards, invitations).
- UI: InvitationCard in `Reader.tsx`; the bell shows server notifications (`/api/notifications`); EventEditor shows guest responses, and invitation copies are read-only.
- Fixed a real Windows race in the blob store (concurrent identical writes → EPERM on rename).
- Verified: 53/53 tests; 9/9 live checks (invite → card → accept → organizer updated → reminder fired on schedule → SSE notification).
- Next: notify guests when a single occurrence is deleted; COUNTER and "propose new time".

## Task reminders + text size (session 1, part 5)
- Migration 0004 adds `tasks.reminder_at` and `tasks.reminder_via` (both | notification | email).
- `src/server/apps/task-service.ts` adds the `task.reminder` job, keyed by reminder time so edits, completion and removal never fire stale reminders. The ToDo detail panel has a reminder picker with presets; task rows show a bell with the time.
- Typography scaled down about 8% (base 14px; small 13px, large 15px); message list rows tightened to match.
- Verified: 57/57 tests; live check (task reminder → notification + email via the worker).

## Streams (session 1, part 6)
- Migration 0005: `stream_groups`, `stream_members` (role, last_read_at), `stream_posts` (text, html, shared_email snapshot, pinned), `stream_comments`, `stream_likes`.
- Service and routes in `src/server/apps/streams.ts`: all reads and writes check membership and return 404 for non-members; members must belong to the same organization.
- The realtime `stream.changed` event goes only to group members, checked in `src/app/api/events/route.ts` with a 30 s membership cache.
- UI in `src/client/apps/StreamsApp.tsx` (feed, composer with @mentions, post cards, members modal); "Share to Streams…" in the reader's More menu.
- Verified: 62/62 tests; 10/10 live checks, including cross-org isolation of data and SSE.
- Known gap (now resolved below): colleagues could only be added once they were in the same organization.

## Admin console + invitations (session 1, part 7)
- Server: `src/server/admin/admin.ts`. Every route requires an org super_admin/admin, and every mutation is audit-logged.
- Pages: `/admin` (`src/client/admin/AdminApp.tsx`) with Dashboard, Users, Domains, Audit log and Organization; `/invite/[token]` for invitees.
- Invitations: `auth_tokens` rows of kind `org_invite`, hashed and single-use (claimed atomically), 7-day expiry. Resending rotates the link; invitations can be revoked; the link can optionally be emailed to the person's current address.
- User admin:
  - change role; suspend/restore (revokes sessions); sign out everywhere; quota; delete (keeps data, disables mailbox)
  - guards: no self-demotion or self-suspension; the super admin is protected
- Domains: add; TXT ownership verification and live DNS checks (MX/SPF/DKIM/DMARC), with injectable resolvers for tests; DKIM key generation/rotation (enables outbound signing); set primary; remove when unused.
- `/me` returns `orgRole`; the avatar menu shows "Admin console" for admins.
- Verified: 16/16 live checks (invite → accept → sign-in, single-use link, suspend blocks access, admin API denied to users, DKIM, audit). Pending: dedicated vitest coverage for the admin module (the live checks are the current proof).

## Next steps (in order)
1. **Browser QA pass** of the whole mail UI; fix any defects found. Then add Playwright E2E (`tests/e2e`) covering login, send, receive, reply, search and filters.
2. **Admin console, part 1** (`src/app/admin`, `src/server/admin/*`):
   - domains: add, verify via TXT (`domains.verification_token`), DNS checker for MX/SPF/DKIM/DMARC, DKIM key generation into `dkim_private_key_enc`
   - users: provision, suspend, delete, reset password
   - aliases, catch-all, quotas, roles
   - audit log viewer
3. Send Mail As / alias management UI, plus account forwarding (verified destinations, max 3).
4. IMAP sync engine (`imapflow` → `ingestRaw({ importToFolderId })`, state in `external_accounts.sync_state`), which then also powers IMAP migration.
5. Contacts module (CRUD, groups, vCard/CSV import/export, duplicate merge), replacing autocomplete's dependence on `recipient_stats` alone.
6. Saved searches, search highlighting, a permalink/sharing model, recurring schedule send, editable snooze presets.
7. Calendar (with recurrence engine), Tasks, Notes, Bookmarks, Streams. Each gets an app-bar entry only once it works.
8. Production hardening: S3 `BlobStore`, malware-scanning hook (ClamAV) on `attachments.scan_status`, rspamd classifier adapter, Redis-backed rate limiting for multi-instance, monitoring/metrics, backups.

## UI design system (session 1, after user feedback)
- Layout follows the reference product:
  - header with brand, tabs, search box with scope label, sync, notifications and avatar
  - light labelled app rail
  - "New Mail" split button; text-only folders; sentence-case "Folders / Tags / Views" titles
  - list header with unread link and layout icons; Views and Attachment options toolbar
  - date-grouped rows (Today / Yesterday / Last 7 days) with an envelope icon for read state, size and date, and hover actions
  - right utility rail
- Typography and icons:
  - Poppins (next/font, self-hosted), base 15px, weights 300–600 only (no bold), no uppercase text
  - outlined Lucide icons only, no emojis
- The app rail lists only working modules; add Calendar and the others when they are implemented.
- Dev note: this machine runs another project on 127.0.0.1:3000, so Bishnoi runs on **port 3100** (`npx next start -p 3100`, `APP_ORIGIN=http://localhost:3100` in `.env`).

## Compact sizing + coloured app rail (session 1, part 8)
- Base text is 13px (small 12, large 14). Every explicit font size is about 10% smaller, and buttons, inputs, the header (54px), the search box, the New Mail button (36px), icons and list rows (74/58/40, group headers 34) are all smaller.
- The app rail gives each app its own colour through `data-app` in `MailApp.tsx` and the `--app` variable in `globals.css`. Icons stay outlined. The rail scrollbar is hidden.

## Admin console: email aliases + groups (session 1, part 9)
- Migration 0006 adds `mail_groups` (address, name, description, access public|org|members|moderators) and `mail_group_members` (role moderator|member).
- `src/server/admin/groups.ts` holds the alias add/remove and group CRUD/member routes, all org-scoped and audit-logged. `assertAddressFree` now also covers group addresses, and a domain cannot be removed while it still has groups or aliases.
- Delivery: `resolveRecipient` returns `{ mailboxIds, group? }`, so a group fans out to its members, deduplicated per envelope. `groupAllowsSender` enforces the posting policy, and anything stricter than public requires `trustedLocal`. The send job bounces refused local group recipients back to the sender.
- `/me` mailboxes include `aliases`, which feed the composer From list.
- UI: Admin console → Groups (list, create with member picker, detail with settings/members/roles) and Email aliases; Users → Manage → "Email aliases…". Code in `src/client/admin/GroupsAliases.tsx`.
- Verified: 69/69 tests (new `tests/admin-groups.test.ts`, 7 tests) and 10/10 live HTTP checks.

## Admin console: mail policies + spam control (session 1, part 10)
- Migration 0007 adds `mail_policies` (named rule sets, one default per org via a partial unique index), `mailboxes.policy_id` (null = org default), `org_sender_lists` (allow/block; email | domain | ip) and `quarantined_messages`. Spam settings live in `organizations.policies.spam`.
- `src/server/mail/policy.ts` holds the rule schemas (zod, `prefault` for nested defaults) and enforcement helpers:
  - outbound `checkOutbound` in `sendMessage`: sending scope, recipients per message, hourly/daily limits, attachment size and blocked file types; outgoing-filter auto Cc/Bcc are checked too
  - `sendSystemMessage` drops recipients outside the sending scope; the `mail.forward` job honours `externalForwarding`
  - inbound (`ingest.ts`): receiving scope (internal only when `trustedLocal`, so forged internal senders are refused), blocked file types, then the org block list, then the classifier with the org settings
- `spam.ts` classifier: threshold, high score + action, SPF/DKIM/DMARC failure actions (score | spam | quarantine | reject; these override personal allow lists), and an org allow list that skips filtering. Defaults keep the old behaviour.
- RecipientResult carries a `reason`; local refusals bounce with it, and SMTP returns it as the 550/552 text.
- Quarantine release re-ingests with `bypassSpam`, claiming the row first so a double release delivers once; "release and allow sender" also adds an allow entry.
- Admin API in `src/server/admin/policies.ts`; UI in `src/client/admin/PoliciesSpam.tsx` (Mail policies list/detail/assign; Spam control tabs: Settings, Allowed and blocked senders, Quarantine).
- Verified: 81/81 tests (new `tests/admin-policies.test.ts`, 12 tests). Note: run vitest from PowerShell. From Git Bash the drive letter (c: vs C:) loads vitest twice and every suite fails with "failed to find the runner".
- Also in this part: near-black app rail (`--rail`, brighter app tints) and illustrated empty states (`EmptyState` in `src/client/mail/ui.tsx`) for the empty list, empty search and the reading pane.

## Admin console: security policies (session 1, part 11)
- Settings live in `organizations.policies.security` (`src/server/auth/security-policy.ts`, zod schema). Migration 0008 adds `users.password_history` (last 10 hashes) and `users.must_change_password`.
- Password policy: minimum length (8-64, default 10), uppercase/lowercase/number/symbol, expiry in days, no reuse of the last N passwords. Enforced on password change and invitation acceptance; `passwordSchema` is now only a baseline of 8.
- Two-factor: off | admins | everyone. People it applies to cannot disable TOTP.
- Sessions: idle timeout (checked against `lastSeenAt`, so accurate to about 5 min) and maximum length; sessions past either are revoked in `resolveSession`.
- Allowed IPs: addresses and CIDR ranges (IPv4/IPv6 via `net.BlockList`), enforced at login (logged as `ip_blocked`) and on every API request in `sessionUser`. Saving refuses a list that excludes the admin's own current IP. The IP comes from x-forwarded-for, so production must sit behind a proxy that sets it.
- Required actions: `resolveSession` computes `requiredActions` (password_change, mfa_setup). API routes return 403 `action_required` except those registered with `{ restricted: true }` (GET me, POST me/password, me/mfa/setup, me/mfa/confirm). MailApp shows `SecureAccount.tsx` until they are done; the client redirects other pages to /mail.
- Admin: Security policies page (`src/client/admin/Security.tsx`) with people status and org-wide sign-in activity; Users → Manage → "Require password change".
- Verified: 89/89 tests (new `tests/admin-security.test.ts`, 8 tests); live check of enforcement and the lock-out guard.

## Admin console: reports + retention (session 1, part 12)
- Migration 0009 adds `mail_stats_daily` (org/day/metric/mailbox counters; unique on a coalesce expression, upserted with raw SQL), `retention_policies` and `retention_policy_members`, and `mailboxes.legal_hold_at` / `legal_hold_note`.
- Counters (`src/server/reports/stats.ts` `recordStat`, which never throws) are written by ingest (received / spam / quarantined / rejected), the send job (sent, external_recipients) and `bounce()` (bounced). Reports therefore survive message deletion but start from this release. Bounce notices count as received mail.
- `src/server/admin/reports.ts`: totals, a daily series, per-person activity and storage, top outside senders and recipients, and sign-ins for 7/30/90 days. UI in `src/client/admin/ReportsRetention.tsx`: stat tiles; a received-vs-sent line chart (validated palette tokens `--series-1/2` for light and dark, legend + end labels, crosshair tooltip, table view); CSV export.
- `src/server/mail/retention.ts`:
  - minimum retention (`organizations.policies.retention.minimumDays`) and legal hold both block permanent deletion: delete forever throws, emptying a folder keeps protected mail (or throws for a hold), and `purgeOldTrash` skips via `notProtectedSql`
  - rules delete in batches of 2000, honour holds and the minimum, update `used_bytes`, and are audit-logged as `retention.purge`; they run from the hourly maintenance job or on demand
  - rules cannot be shorter than the minimum, and the minimum cannot be raised above an enabled rule
- Fix: the pg pool and the worker's LISTEN client now handle connection errors. Previously an idle-connection reset (ECONNRESET) crashed the worker.
- Verified: 95/95 tests (new `tests/admin-reports-retention.test.ts`, 6 tests) plus live API checks.

## Admin console: eDiscovery + migration (session 1, part 13)
- Migration 0010 adds `migrations`, `migration_accounts` (encrypted source password, per-folder `folder_state` with UIDVALIDITY/last UID, counters), `ediscovery_cases`, `ediscovery_searches` and `ediscovery_exports`.
- Migration engine `src/server/migration/engine.ts` (job `migration.account`): claims the account (queued → running), copies folder by folder in chunks of 25 through `ingestRaw` with new options `importMailboxId` + `importMeta` (original date, read/flagged/answered, sent = outbound, no realtime event). Imports dedupe per folder by Message-ID. 4-minute time slices re-queue themselves (each slice copies at least one chunk); progress writes require status = running, so Stop wins. Bad credentials or the last retry mark the account failed without failing the job. Over quota stops with a clear error.
- `src/server/migration/source.ts`: `MailSource` interface (imapflow implementation, injectable for tests); hosts are resolved and refused if internal, then the vetted IP is used with TLS verified against the hostname. `MIGRATION_ALLOW_PRIVATE_HOSTS=true` for dev.
- eDiscovery `src/server/admin/ediscovery.ts` (super admins only): `searchConditions(null, …)` now searches across mailboxes. The export job (`ediscovery.export`) writes an mboxrd file and a CSV manifest (formula-injection safe) to the blob store; drafts without a raw copy are rebuilt with MailComposer.
- UI: Admin console → eDiscovery and Migration (`src/client/admin/MigrationDiscovery.tsx`), with audit-log labels and filters.
- Fix: retention rule PATCH used `ruleSchema.partial()`, whose defaults reset `appliesToAll` to true. "Turn off/on" therefore widened a selected-people rule to everyone. It now uses a default-free patch schema (test added).
- Verified: 103/103 tests (new `tests/admin-migration-ediscovery.test.ts`, 8 tests, with a fake IMAP source), `tsc` and `next build` clean. Not yet verified: against a real IMAP server, and click-testing in a browser.

## Password reset + email verification (session 1, part 14)
- Migration 0011 adds `users.recovery_email` and `users.recovery_email_verified_at`. Tokens use the existing `auth_tokens` kinds `password_reset` (1 h; 24 h when an admin creates the link) and `email_verify` (24 h). They are hashed, single-use (claimed atomically), and a new link cancels older ones of the same kind.
- `src/server/auth/recovery.ts` holds the recovery email set/resend/remove/verify, forgot/lookup/reset, the admin reset link, and the invitation pre-fill (unconfirmed).
- Account email: `queueAccountEmail` → job `account.email` → `deliverAccountEmail` in `delivery.ts`. It is DKIM-signed and sent from `SYSTEM_MAIL_FROM` or no-reply@primary domain. It skips mail policy, keeps no Sent copy, and the rendered message is encrypted in the job payload so reset links are never stored in plain text.
- Login throttling now counts failures since the last success (a sign-in or a reset), so a reset unlocks a locked-out account.
- Routes: public `auth/password/forgot`, `GET/POST auth/password/reset`, `auth/verify-email`; `me/recovery-email` (GET/PUT/DELETE, resend); `admin/users/:id/password-reset`. Pages: `/forgot-password`, `/reset-password/[token]`, `/verify-email/[token]`; "Forgot password?" on the login page; Settings → Security → Recovery email; Users → Manage → "Create password reset link…", plus a "no recovery email" hint in the Users list.
- Verified: 112/112 tests (new `tests/auth-recovery.test.ts`, 9 tests), `tsc` and `next build` clean. Not click-tested in a browser yet.

## External account sync (session 1, part 15)
- Migration 0012 extends `external_accounts` (email, folder_scope, interval_minutes, initial_sync, messages_imported, last_success_at, updated_at, mailbox index). Mail policy gains `externalAccounts` (default on).
- `src/server/mail/external-sync.ts`: account CRUD (owner capability only; the sign-in is tested before saving; host vetting shared with migration) and the `external.sync` job. It reuses the migration `MailSource`, `planFolders` and the new shared `ensureFolderPath`. Fetches are incremental per folder (UIDVALIDITY + last UID), with a 2-minute budget per run that continues immediately if more remain. Initial runs are silent; later runs publish to the UI. A rejected password sets status `error` and ends the schedule; other errors are shown and retried next interval.
- Job engine: handlers may return `{ requeueAt }`, and the next run is queued after the current one is marked done. **Fixed a pre-existing bug:** `maintenance` re-enqueued itself while its own row was still `running`, so the dedupe index silently dropped it. Maintenance (Trash purge, retention rules, job cleanup) therefore ran only once per worker start. Maintenance now also re-creates any missing sync schedule.
- UI: Settings → External accounts (`src/client/mail/ExternalAccounts.tsx`); Admin → Mail policies has the new checkbox.
- Vitest `hookTimeout` raised to 60 s: on a loaded machine, setup hooks with several scrypt hashes exceeded 10 s.
- Verified: 119/119 tests (new `tests/external-sync.test.ts`, 7 tests, including the maintenance reschedule), `tsc` and `next build` clean. Not tested against a real provider or in a browser yet.

## Shared mailboxes (session 1, part 16)
- No migration: uses `mailboxes.kind = 'shared'` and `mailbox_access` (read / write / delegate = send as). `src/server/admin/shared.ts` holds the admin CRUD and members; `listAccessibleMailboxes` now hides disabled mailboxes, orders the own mailbox first and returns inbox `unread`.
- Security:
  - new realtime event `access.changed` {userId}. The SSE route recomputes its allowed-mailbox set when it arrives. Before, the set was fixed at connect time, so removed access kept streaming that mailbox's `mail.new` events (subject and sender) until reconnect.
  - filter changes and the vacation reply now need the `send` capability (they can forward or send as the mailbox), so "read and organize" members can't exfiltrate shared mail. Owners are unaffected.
- Mail UI (`MailApp.tsx`): Mailboxes switcher; `switchMailbox` resets view, list and message tabs; compose tabs carry their `mailboxId`; `reloadMe` on `access.changed` and debounced on other mailboxes' new mail; New Mail hidden without send; Settings banner for shared mailboxes. Admin UI: `src/client/admin/SharedMailboxes.tsx`.
- Verified: 125/125 tests (new `tests/shared-mailboxes.test.ts`, 6 tests), `tsc` and `next build` clean. Not click-tested in a browser yet.

## Account forwarding (session 1, part 17)
- Migration 0013: `forwarding_addresses` (mailbox, address, verified_at), `mailboxes.forward_enabled` / `forward_mode` (keep | read | trash), and the new token kind `forward_verify` (3 days, single use, newest link per address only, 10 per user per day).
- `src/server/mail/forwarding.ts` holds the service, the public confirm flow (`/confirm-forwarding/[token]`, needs a click), `forwardPlan` used by ingest, and the loop guard (`X-Relaymail-Loop`; no forward if this mailbox is already listed or there are 5 or more hops).
- Ingest: forwarding is decided once the folder is known (never for spam or imports); mode `trash` moves the copy to Trash with `trashedFromFolderId`, so it restores; job `mail.redirect`.
- `deliverRedirect` (delivery.ts):
  - re-checks the confirmed address and the policy at send time
  - local recipients reuse the original authentication verdict; remote ones use the mailbox as envelope sender, with DKIM for its domain
  - permanent failures bounce to the mailbox; temporary per-recipient failures re-queue only those addresses, so there are no duplicates
- Routes: changes need "send"; GET needs "read". UI: Settings → Forwarding (`src/client/mail/Forwarding.tsx`); admin Users list shows "forwarding mail".
- Verified: 132/132 tests (new `tests/forwarding.test.ts`, 7 tests), `tsc` and `next build` clean. One run had a native vitest worker crash on Windows (0xC0000409) in an unrelated file; the rerun was clean.

## Send mail as (session 1, part 18)
- Migration 0014: `send_as_addresses` (address, display name, Reply-To, verified_at, a hashed 6-digit code with expiry and attempt counter, optional smtp_* with an encrypted password, last_error). Mail policy gains `sendMailAs` (default on).
- `src/server/mail/send-as.ts`:
  - CRUD, code send/verify (attempts counted atomically before comparing; timing-safe compare)
  - the injectable `UserSmtp` client (nodemailer, vetted IP with TLS servername)
  - helpers `verifiedSendAs`, `sendAsFor`, `smtpConfigOf`
  - domains registered in Bishnoi are refused
- compose-service: verified send-as addresses are allowed From addresses (so `prepareReply` picks them too). Drafts take the send-as name and Reply-To. `buildMime` adds Reply-To, and when sending through Bishnoi adds a Sender: header naming the mailbox and uses it as envelope sender.
- delivery `deliverRemote`: the person's SMTP when configured (errors noted on the address; 5xx bounces as before), otherwise our transport with the mailbox's DKIM key.
- `/me` mailboxes carry `sendAs` for the composer's From list. UI: Settings → Send mail as (`src/client/mail/SendAs.tsx`, presets for Gmail/Outlook/Yahoo/iCloud/Zoho); Mail policies checkbox.
- Verified: 139/139 tests (new `tests/send-as.test.ts`, 7 tests), `tsc` and `next build` clean. Not tested against a real provider's SMTP or in a browser yet.

## Mail apps: IMAP, POP3, SMTP submission (session 1, part 19)
- Migration 0015:
  - `folders.uid_validity` / `uid_next` / `subscribed`, `messages.imap_uid` / `imap_deleted`, and a backfill
  - trigger `rm_assign_imap_uid`: a new UID on insert and on every folder change, so every existing code path gets correct UIDs
  - `app_passwords`; `users.imap_enabled` (default on) / `pop_enabled` (off) / `pop_delete_action`; mail policy `imapAccess` / `popAccess`
- `src/server/access/`:
  - `auth.ts`: sign-in, app passwords, settings
  - `mime.ts`: modified UTF-7, sequence sets, MIME structure, ENVELOPE / BODYSTRUCTURE
  - `imap-store.ts`: the folder tree including `Shared/<name>/…`, flags, copy/move (also across mailboxes), expunge, append, folders, search to SQL
  - `imap.ts`: protocol, sessions, IDLE via realtime events
  - `pop3.ts`, `submission.ts`
  - service: `services/mail-access/index.ts`
- Behaviour:
  - EXPUNGE in Trash/Spam deletes permanently (minimum retention and legal holds keep mail, and \Deleted is cleared). Elsewhere it moves to Trash, or removes the original if the app already copied it to Trash.
  - Read-only shared members get NO [NOPERM].
  - Reading a body sets \Seen.
  - Submission strips Bcc, checks the envelope sender and the From header against allowed addresses (own, aliases, Send mail as, shared mailboxes with send), applies mail policy, files the Sent copy (an app's later APPEND of the same Message-ID is a duplicate) and delivers like the web.
- UI: Settings → Mail apps (server settings, switches, POP delete choice, app passwords shown once); Mail policies checkboxes.
- Verified: 150/150 tests (new `tests/mail-access.test.ts`, 11 tests, using imapflow, nodemailer and a raw POP3 socket against the real servers), `tsc` and `next build` clean, and the service boots and greets. Not yet tried with Outlook, Apple Mail, Thunderbird or phones.

## Language & region (session 1, part 20)
- No migration: preferences gain `region` {timeZone "auto"|IANA, locale "auto"|BCP 47, dateOrder, weekStart, deviceTimeZone}. Invalid values fall back to "auto" via zod `.catch`, so one bad field never resets the whole document. The device zone is saved at sign-in so the server knows it when the choice is "auto". The older `general.timezone`/`language` fields are unused.
- `src/lib/time.ts` (shared, Intl-only): `wallOf`, `fromWall` (DST gaps move forward; repeated times take the first), `offsetMinutes`, input value helpers, `formatDate` with styles, `localeWeekStart`.
- `src/client/time.ts`: `configureRegion` (called by MailApp each render and once by AdminApp), `fmt`, `toInput`/`fromInput`, `toWallDate`/`fromWallDate`, `dayDiff`, `hourLabel`, `num`. All client `toLocale*` calls were replaced (exceptions: the pre-login invite page and the calendar's wall-date `sameDay`).
- Calendar works on wall dates in the chosen zone (week start honoured, weekday names localized) and saves `timezone: zone()`.
- **Fixed a pre-existing bug:** `expand()` ran in UTC, so repeating events drifted an hour after DST changes. It now expands on the event's zone clock (UTC events are unchanged), also for reminders. All-day invitation/reminder dates are formatted in the event's zone, not UTC.
- Server text: `formatForUser`/`regionFor` in preferences.ts, used for the "On … wrote:" reply header, task reminder "Due …" and the password-reset notice.
- **Fixed my own regression from earlier in the session:** PowerShell Get-Content/Set-Content edits had double-encoded UTF-8 in MailApp.tsx and Settings.tsx (UI showed "â€¦", "Â·"). Both files were restored byte-exactly. Never edit files with PowerShell here.
- Verified: 158/158 tests (new `tests/region.test.ts`, 8 tests: DST gaps and repeats, half-hour zones, weekly/daily/monthly repeats across DST, preference fallbacks, the reply header in the person's zone), `tsc` and `next build` clean. Not click-tested in a browser yet.

## Storage view (session 1, part 21)
- No migration. `src/server/mail/storage.ts`: `storageOverview` (folders, largest 25, age buckets, top senders, non-inline attachments) computes the real total from messages and corrects `mailboxes.used_bytes` when it has drifted. `reconcileUsage` runs in hourly maintenance. **Why:** some paths that create mail, such as system-generated Sent copies in system-send.ts, never added to the counter, and quota checks read the counter.
- Route `GET mailboxes/:mb/storage` (read). UI: Settings → Storage (`src/client/mail/Storage.tsx`); "Largest first" opens the folder sorted by size. New mail list sort menu (date/size, both directions); date group headers and conversation grouping are off when sorting by size.
- Verified: 162/162 tests (new `tests/storage.test.ts`, 4 tests: breakdown, drift correction, quota uses the corrected figure, size sort), `tsc` and `next build` clean. Not click-tested in a browser yet.

## Custom admin roles (session 1, part 22)
- Migration 0016: `admin_roles` (org, name unique case-insensitive, description, permissions jsonb) and `org_members.custom_role_id` (set null on role delete).
- `src/server/admin/roles.ts`: the permission catalog, `accessFor`, the route RULES table, `assertAllowed`, `assertCustomRoleTarget`, and role CRUD/assignment. `adminContext` now returns `full`, `permissions` and `customRoleName`, and admits anyone with at least one permission. `registerAdminRoutes` wraps the registrar so every admin/* route is checked (unknown routes need the super admin).
  - GET admin/users and GET admin/domains are open to any console user (pickers).
  - The dashboard's recent activity needs "audit".
  - eDiscovery now checks the permission (super admin, or a role granted by the super admin).
- `/me` returns `adminAccess`. The client loads access from admin/overview (`src/client/admin/Roles.tsx`: `setAccess`/`can`) to filter navigation and Users actions; the Admin roles section and the assign dialog are there too.
- Verified: 167/167 tests (new `tests/admin-roles.test.ts`, 5 tests, through the real API dispatcher including a scan that every admin route has a rule), `tsc` and `next build` clean. Not click-tested in a browser yet.

## Bulk CSV user import (session 1, part 23)
- No migration. `src/server/admin/user-import.ts`: `parseImport` reads the headers flexibly (Name or First/Last name, Email as a full address or the part before @, Personal email, Role, Quota (GB), Admin role, Password) and checks each row with the single-add rules (org domain, `assertAddressFree`, duplicates in the file, password policy, admins and admin roles only by full admins, eDiscovery roles only by the super admin). `previewImport` changes nothing.
- `runImport` modes:
  - invite (≤1000 rows): uses `createInvitation`, which now takes extras `{ quotaBytes, customRoleId, sendEmail }`, stored in the invite meta and applied by `acceptInvitation` (the role only if it still exists)
  - create (≤200 rows, scrypt cost): creates the user, membership and mailbox; `mustChangePassword`; a generated 16+ character password that meets any policy is returned once; a personal email becomes the unconfirmed recovery email
- Rows are independent: errors are skipped, a failure doesn't stop the rest, and the address is re-checked at creation. One audit entry per run (`admin.user.import`).
- Routes `POST admin/users/import/preview` and `POST admin/users/import` (the "users" permission). UI: Users → Import CSV (`src/client/admin/UserImport.tsx`: template, preview table, results CSV with links/passwords, formula-safe cells).
- Verified: 171/171 tests (new `tests/user-import.test.ts`, 4 tests, including a Help desk role through the API), `tsc` and `next build` clean. Not click-tested in a browser yet.

## User CSV export (session 1, part 24)
- `src/server/admin/user-export.ts`, route `GET admin/users/export[?invitations=1]` (raw, "users" permission, audit `admin.user.export`).
- Columns: the import headings first (Name, Email, Role, Admin role, Quota (GB), Personal email = recovery email), then Status, Aliases, Groups, Mail policy, Storage used (MB), Two-factor, Recovery email confirmed, Forwarding, Last sign-in and Created (ISO 8601 UTC, whole seconds).
- The file has a UTF-8 BOM and CRLF, and formula-like cells are prefixed with '. UI: Users → Export CSV menu (all users / with pending invitations).
- Verified: 174/174 tests (new `tests/user-export.test.ts`, 3 tests, including a re-import round trip and role permissions), `tsc` and `next build` clean.

## LDAP directory sync (session 1, part 25)
- New dependency `ldapts@9.2.0` (pinned; released 2026-09; one dependency). Migration 0017: `directory_configs` (one per org; bind password encrypted) and `users.directory_managed` / `directory_dn` / `directory_id` / `directory_suspended`.
- `src/server/directory/ldap.ts`: the `DirectoryClient`/`DirectoryFactory` interface (injectable via `setDirectoryFactory`) and the ldapts implementation (vetted IP + TLS servername, `DIRECTORY_ALLOW_PRIVATE_HOSTS`, paged search, AD objectGUID to GUID string, userAccountControl disabled bit, `verifyPassword` refuses empty passwords), plus presets and `escapeFilter`.
- `src/server/directory/sync.ts`: settings, test, `syncDirectory` (dry run / force; the rules and safeguards are described in the file header), the job `directory.sync` (requeues every intervalHours; maintenance re-schedules), and `checkDirectoryPassword`. Sign-in works whenever a directory is connected; "enabled" only controls the schedule.
- Auth: `login` and `authenticateClient` use the directory for directory-managed users. `changePassword`, password reset links and the admin reset link are refused for them, and `requiredActions` never asks them for a password change.
- Admin: the "Directory sync" section (`src/client/admin/Directory.tsx`), a new role permission "directory", routes in `src/server/directory/routes.ts` (through the central guard; the admin-roles route scan now covers this folder too), and a "from directory" marker in Users.
- Verified: 183/183 tests (new `tests/directory-sync.test.ts`, 9 tests with a fake directory), `tsc` and `next build` clean. **Not yet tried against a real Active Directory or OpenLDAP server.**

## Folder sharing, account switching, report breakdowns and schedules, mail import (session 1, part 26)
- Folder sharing: migration 0046 `folder_shares` (folder, person, permission read | write | delete). `src/server/mail/folder-shares.ts`: the owner (mailbox "admin" capability) shares Inbox, Sent, Archive or custom folders with active people in the same organization; recipients reach the folder only through `/api/shared-folders/:shareId/...`, resolved from the share id, never from a mailbox id (list, open, attachments, mark read/unread and flag with write, move to the owner's Trash with delete). Tags, assignment and delivery status are stripped. Client: "Share folder…" in the folder menu, "Shared with me" in the folder pane, `SharedFolders.tsx`. Notification link `folder-share:<id>`.
- Account switching: `src/server/auth/accounts.ts`. The active session stays in `rm_session`; up to 4 other signed-in sessions live in the httpOnly `rm_accounts` cookie. Routes `auth/accounts` (list), `auth/accounts/add` (parks the current session, then the normal sign-in runs), `auth/accounts/switch`, `auth/logout` (moves to the next account), `auth/logout-all`. A sign-in waiting for two-factor that's cancelled never promotes a parked account. Login page: "Cancel and go back to …".
- Reports: `orgReport` adds `byDomain` and `byGroup` (direct members). Scheduled email reports in `src/server/admin/report-schedule.ts` (organizations.policies.reportSchedule; weekly or monthly; recipients must be active people in the organization, re-checked at send time; claimed atomically; sent from the hourly maintenance job; "Send now"). The admin dashboard shows the last 7 days' traffic and spam.
- Mail import: Settings → Import mail. The browser splits .mbox files (`src/client/mail/mbox.ts`, streaming, byte-level, >From unescaping) and uploads batches to `POST mailboxes/:mb/import` (`src/server/mail/mail-import.ts`), which ingests into the chosen folder keeping date and read/flag/answered state (Status, X-Status, X-Mozilla-Status, X-Gmail-Labels). Re-running skips duplicates.
- Theme: in "Use system setting" the top bar and folder pane share the app rail's dark colour; scrollbars are thin and light grey everywhere.
- Tests: new `folder-shares`, `account-switching`, `report-schedule`, `mail-import` (30 tests with admin-roles). Full suite before the last three features: 390/390. Run vitest from PowerShell with an uppercase `C:\` working directory; from `c:\` or Git Bash every file fails with "failed to find the runner".
- Not yet verified in a browser: everything in this section.

## PST import and logo (session 1, part 27)
- New dependency `pst-extractor@1.12.0` (MIT, pure JS; in `serverExternalPackages`). Migration 0047 `mail_imports`.
- `src/server/mail/pst-import.ts`: chunked upload (`POST mailboxes/:mb/imports`, `PUT …/:id/chunk?offset=`, `POST …/finish`, `…/stop`, `GET mailboxes/:mb/imports`) to `STORAGE_LOCAL_DIR/imports/<id>.pst`; a chunk is appended only at the current end, so uploads resume. The file must start with `!BDN`. Job `mail.import_pst` walks mail folders (skipping Outlook's "Top of …" level, Deleted Items, Junk, Drafts, Outbox and non-mail folders), rebuilds each IPM.Note as MIME (sender SMTP address, recipients, date, Message-ID, In-Reply-To/References, HTML or text, attachments, attached emails as .eml), and ingests under the destination with read / flagged / answered state; Sent Items are outbound. Time-sliced with a saved cursor; failures hand the import back to the queue; maintenance fails imports stuck for a day. The temp file is deleted when an import ends. **The web server and worker must share STORAGE_LOCAL_DIR.**
- Test fixture `tests/fixtures/enron.pst` (13 MB, from pst-extractor's public test data): 71 emails, 6 folders.
- Logo: `src/images/logo.svg` (a vector redraw of `src/images/logo.png` on a transparent background), `src/app/icon.svg` (browser tab), `src/app/apple-icon.png`, and `src/client/Logo.tsx` in the mail, admin and sign-in navbars.

## Passkey sign-in, document search, large attachments, retention filters (session 1, part 28)
- Passwordless passkeys: `src/server/auth/passkey-login.ts`, migration 0048 `webauthn_login_challenges` (challenge id in the httpOnly `rm_pk_challenge` cookie, path /api/auth/passkey, single use, 5 min). Routes `POST auth/passkey/options`, `POST auth/passkey`. userVerification required; same checks as a password sign-in (suspended, SSO required, allowed IPs), logged as reason `passkey`. Login page: "Sign in with a passkey". Test helper `tests/softkey.ts` (shared with account-security).
- Document text: `attachment-text.ts` is now async and reads PDF (`unpdf@2.2.3`, MIT, 200 pages / 15 s budget) and OOXML/ODF (own zip reader with per-part and total limits). Used by search and by content rules (both read `attachments.text_content`). Maintenance backfills older PDF/Office attachments (200 per run; "" = tried, nothing readable).
- Large attachments: `src/server/mail/large-files.ts`, migration 0049 `large_files`, files in `STORAGE_LOCAL_DIR/large/<id>`. Composer: files over 25 MB → confirm → chunked upload → link card in the message. Public page `/large/<token>` → `/api/large/<token>` and `/download` (streamed, counted atomically against the limit). Settings → Large files. Maintenance deletes expired files. 2 GB per file, 20 GB live per mailbox.
- Retention filters: migration 0050 adds `retention_policies.tag_names` and `senders`; `filterSql` in mail/retention.ts (values as query parameters; domains match subdomains by suffix). Rule editor fields in Admin → Retention.
- **The dev server must be restarted after a migration that adds tables**: its database object is cached across hot reloads and doesn't know new tables (`getDb().query.<table>` is undefined → 500). Restart the worker too, to load new jobs.

## Out of office from calendar, SCIM, group policies, eDiscovery ZIP, loading and speed (session 1, part 29)
- Out of office: migration 0051 (`events.show_as` busy | free | out_of_office, `vacation_responders.calendar_linked`). `outOfOfficeNow` in calendar-service (own calendars, repeating events by occurrence); the `mail.vacation` job uses it when the dated reply is off. Event editor "Show as"; Settings → Vacation reply "From my calendar".
- SCIM 2.0: `src/server/directory/scim.ts`, migration 0052 (`scim_tokens`, `users.scim_managed` / `scim_external_id`). Routes `/api/scim/v2/{ServiceProviderConfig,ResourceTypes,Schemas,Users,Users/:id,Groups}` (public, cross-site, bearer token). Users only; DELETE and active=false suspend; super admin protected. Tokens in Admin → Directory sync.
- Group policies: migration 0053 (`mail_groups.policy_id`, `require_mfa`, `spam_threshold`), `src/server/mail/group-policy.ts`. Mail policy: person > group (oldest policy wins) > default. Two-factor: checked in resolveSession (requiredActions) and when removing a factor. Spam: the lowest group threshold replaces the organization's. Admin → Groups → Policies for members (each part needs that area's permission).
- eDiscovery: PST writing was set aside (no library; can't verify in Outlook here). Exports now also produce a ZIP of .eml files by mailbox/folder with the manifest (migration 0054 `zip_blob_key`, `src/server/platform/zip.ts`, checked with Python's zipfile).
- Loading and speed: `LoadingList` (skeleton rows), `LoadingMail` (animated logo), `LoadingBar` in mail/ui.tsx replace the "Loading…" text. The message list query selects only list columns (it read full bodies before). MailApp caches each list's first page and shows it instantly on return, refreshing in the background; hovering a folder, tag or view prefetches it.
- Watch out: writing files through a bash heredoc lost backslashes twice (zip.ts regex, backfill SQL). Use the file tools for code with backslashes.

## Group provisioning, SAML additions, IMAP keywords and CONDSTORE, scoped admin roles (session 1, part 30)
- Group provisioning: `src/server/admin/group-provisioning.ts` (shared engine), migration 0055 (`mail_groups.provisioned_by` / `external_id`, `directory_configs.sync_groups` / `group_filter`). SCIM Groups in `src/server/directory/scim-groups.ts` (GET/POST/PUT/PATCH/DELETE, Okta and Entra PATCH forms). LDAP groups via `DirectoryClient.groups` (member / uniqueMember DNs matched to synced people); nothing is removed when the directory returns no groups. Only groups from that source are touched.
- SAML: migration 0056 (`sso_configs.idp_slo_url`, `allow_idp_initiated`, `sign_requests`, `sp_private_key_enc`, `sp_cert`; `sessions.saml_*`). `src/server/sso/sp-keys.ts` makes a per-organization RSA key and self-signed certificate (`@peculiar/x509@2.2.0`, MIT, pinned). AuthnRequests and logout messages are signed; encrypted assertions are decrypted (decryptionPvk; not covered by a test yet). IdP-initiated sign-in is opt-in (InResponseTo checked only if present; replay protection stays). Single logout: `auth/logout` returns the IdP's logout URL; `auth/saml/:orgId/slo` (GET/POST) handles LogoutRequest (ends matching sessions by NameID + SessionIndex) and LogoutResponse.
- IMAP: tags are keywords (`keywordOf` / `tagNameOf` in imap-store.ts; spaces ↔ "_", non-ASCII as modified UTF-7); `$Forwarded` ↔ is_forwarded; other `$` keywords are accepted, not stored. CONDSTORE (migration 0057, hand-written triggers: `imap_modseq_seq`, `messages.imap_modseq`, `folders.modseq_floor`; tag changes, deletions and moves bump it). Note: inside a select-field subquery, drizzle renders `${M.id}` unqualified, so write `"messages"."id"` there.
- Scoped admin roles: migration 0058 (`admin_roles.read_only`, `scope_domain_ids`, `scope_group_ids`). `assertAllowed(ctx, need, method)` refuses changes in read-only areas; `assertCustomRoleTarget` keeps scoped roles to people in scope (admin/users/:id, invitations), blocks import/export; the users and invitations lists are filtered.
- Build fix: `@peculiar/x509` (now shared with `@simplewebauthn/server`) uses tsyringe, which needs `reflect-metadata` loaded first. Bundling reordered that and `next build` failed collecting /mail/message. `reflect-metadata@0.2.2` is now a pinned dependency imported first in sp-keys.ts, and `@simplewebauthn/server`, `@peculiar/x509`, `tsyringe` and `reflect-metadata` are in `serverExternalPackages`.
- Verified: 471/471 tests (new: group-provisioning, imap-keywords-condstore, saml-slo, scoped-admin-roles; 22 tests), `tsc` and `next build` clean. Not tried against a real IdP, Okta/Entra SCIM groups, or mail apps using CONDSTORE yet; encrypted assertions have no test.

## QRESYNC, disclaimers from mail apps, live shared folders (session 1, part 31)
- QRESYNC (RFC 7162): migration 0059 adds `imap_vanished` (folder, uid, modseq) and `folders.vanished_floor`. The 0057 triggers now also log the old UID when mail leaves a folder or is deleted (the expunge trigger uses data-modifying CTEs; the per-folder `nextval` CTE is materialized once, so the floor and the log share one value). `vanishedSince` in imap-store.ts reads the log, or falls back to "every UID below UIDNEXT not in the folder" when the client's mod-sequence is older than `vanished_floor`. Maintenance prunes entries after 90 days (`pruneVanished`). imap.ts: `ENABLE QRESYNC`, `SELECT/EXAMINE … (QRESYNC (uidvalidity modseq [known-uids] [seq-match]))` (seq-match accepted, not needed), `UID FETCH … (CHANGEDSINCE n VANISHED)`, `* VANISHED` instead of `* n EXPUNGE` once enabled (`dropFromSnap`), `* OK [CLOSED]` when SELECT replaces a selected folder.
- Disclaimers for mail apps: `src/server/mail/disclaimer-mime.ts` adds the From domain's disclaimer to the first text/plain and text/html parts of submitted MIME (decoded, re-encoded as UTF-8 base64; everything else byte for byte). Signed/encrypted mail and parts in charsets the runtime can't decode are left alone. `domainDisclaimer` / `disclaimerHtml` in compose-service.ts are shared with the web path.
- Shared folders: `src/server/mail/folder-share-live.ts` watches a recipient's shares per SSE connection; on an owner-mailbox event it compares each shared folder's HIGHESTMODSEQ and sends `shared.changed` (share id only) when it moved. Refreshed on notifications and every minute. `GET shared-folders/search?q=` (first 5 hits per share, max 20 shares); the main search shows "Also in folders shared with you", which opens the folder with the search; SharedFolderView has its own search box.
- Verified: `tsc` and `next build` clean; full run 485/486, the one failure the IMAP IDLE push test (5 s budget) during a 742 s, heavily loaded run; it passed when rerun with its file. New tests: imap-qresync (6), disclaimer-mail-apps (6), folder-share-live (3). Not tried with real mail apps (Thunderbird and iOS Mail use QRESYNC) or click-tested in a browser.
- Watch out: Python heredocs through the Bash tool turned `\\n` into real newlines again (a test helper). Use the Edit/Write tools for anything with backslashes.

## BIMI, POP3 external accounts, group archive (session 1, part 32)
- BIMI, our domains: `domains.bimi` (migration 0060) holds the uploaded logo (blob key, SHA-256) and an optional mark certificate URL. `src/server/mail/bimi-svg.ts` checks SVG Tiny PS (xmldom; DOCTYPE/entities refused; root svg 1.2 tiny-ps, no x/y, square viewBox, a title; allow-list of elements; no event handlers, style attributes, outside links or url(), foreign namespaces; 32 KB). `PUT admin/domains/:id/bimi` ({svg, certUrl}); the logo is public at `GET /api/bimi/<domain id>/logo.svg` (inert-SVG headers). `recordsFor` adds `default._bimi.<domain>`; `checkDomainDns` checks it (missing, several, empty l=, another URL, http APP_ORIGIN, DMARC not enforced / pct < 100 / sp=none, a= missing; ok without a certificate notes that Gmail and Apple need one).
- BIMI, other senders: ingest queues `mail.bimi` (dedupe per domain, skipped if looked up in the last 24 h, 1 h after an error) for mail with DMARC pass under p=quarantine/reject when Spam control → `senderLogos` is on (default on). `refreshBimiLogo` reads the From domain's record (organizational domain fallback via tldts), fetches l= with `httpsFetch` (https, vetted public address, certificate checked against the host, no redirects, 32 KB, 10 s), checks it like an upload and caches it in `bimi_logos` (ok / none / invalid / error with a note). `getMessage` returns `brandLogo` (null for outgoing mail, Spam, logos off, or no cached logo); the reader shows it in place of the initial (falls back on error). Maintenance forgets rows not refreshed in 90 days. Mark certificates aren't validated.
- POP3 external accounts: `src/server/mail/pop3-client.ts` (USER/PASS over implicit TLS or STLS; plaintext only with MIGRATION_ALLOW_PRIVATE_HOSTS; vetted address; never DELE; line breaks in credentials refused). `external_accounts.protocol` (existing column) is now used: `syncPop3` keeps the UIDLs already fetched that are still on the server in `sync_state.pop3.uidls`; first sync "recent" reads Date headers with TOP n 0; received time comes from the Date header. Settings → External accounts has an account type choice with POP presets (iCloud has none).
- Group archive: `mail_groups.archive_mailbox_id` (migration 0061) → a mailbox of kind "group" at `archive+<group id>@groups.invalid`. `resolveAddress` never delivers to "group" mailboxes directly; group delivery adds a copy (marked read, not counted, not in the SMTP answer). Access is computed in `requireMailbox` / `listAccessibleMailboxes` (recursive CTE over members and nested groups, own active mailboxes only), read only, so membership changes from any source apply at once and SSE live updates follow. `PUT admin/groups/:id/archive`; off = mailbox disabled (kept); deleting a group (console or provisioning) disables it.
- Also: the Domains disclaimer help text no longer says mail-app mail is left alone (part 31 changed that), and the External accounts form no longer says fetched mail skips filters.
- Verified: `tsc` and `next build` clean; full run 503/503 (88 files). New tests: bimi (8), external-pop3 (4), group-archive (5). An earlier full run had a vitest worker crash natively (exit 0xC0000409) while starting external-sync.test.ts; it passed alone and in the clean rerun. `resetDb` now also clears `bimi_logos` (no foreign key to an organization, so a fresh cached row from a previous run skipped the lookup). Not tried against real BIMI senders, real POP3 providers, or click-tested in a browser.

## Group calendars, Office and SVG previews (session 1, part 33)
- Group calendar: migration 0062 makes `calendars.user_id` nullable, adds `calendars.group_id` (unique, cascade with the group, CHECK exactly one owner), `mail_groups.calendar_access` (null = off, view, edit) and `group_calendar_hidden`. `src/server/apps/group-calendar.ts`: `groupCalendarsFor` (the recursive membership CTE from group-archive.ts, `memberGroupsSql`; direct moderators always edit) feeds `sharedWithMe`, so the calendar list and `listOccurrences` include group calendars; `calendarAccess` computes the level for group calendars (never "owner", so no guests, no sharing). Reminders skip calendars without a user. `PUT admin/groups/:id/calendar` {access: off|view|edit}; renaming the group renames the calendar. Calendar shows "Group calendars" with hide/show per person.
- Previews: `src/lib/attachment-preview.ts` adds the "document" kind (Office Open XML and OpenDocument by extension, by their types, or as application/zip with an Office extension) and SVG as an image. `src/server/mail/office-preview.ts` builds escaped HTML from the XML (xmldom, DOCTYPE refused; readZip limits; 1000 rows × 60 columns per sheet, 20 sheets, 3 MB of HTML), served like HTML previews (text/plain, CSP sandbox) into the scriptless frame.
- Verified: `tsc` clean; new tests group-calendar (4) and office-preview (5); attachment-preview expectations updated (SVG and Office now preview).

## Shared bookmark collections, Markdown in Streams (session 1, part 34)
- Bookmarks: `bookmark_shares` (migration 0063: owner, collection path, user, can_edit). `src/server/apps/bookmark-sharing.ts` holds `bookmarkInput` (moved out of routes.ts) and the routes: `bookmarks/collection-shares` (owner: list, share by email within the organization, remove), `bookmarks/my-shared-collections`, `bookmarks/shared[/:share[/:id]]` (recipient: list, read, and for editors add/change/delete, kept inside the shared path; favourites stay the owner's). The collection rename also renames shares. UI: Share button on a collection, "Shared with me" section, shared marker on own collections.
- Streams: `src/server/apps/markdown.ts` renders posts and comments (escape first; inline code and links set aside before emphasis; only http(s) hrefs). Posts written before keep their stored HTML. Styles under `.post-body .md`.
- Verified: new tests bookmark-sharing (3) and markdown (4); bookmarks and streams suites pass.
- Not done this round: POP3 for admin migration. The migration engine resumes by numeric UID, and POP3 message numbers shift when mail is deleted on the server, so it needs UIDL-based state in the engine first.

## Files on Streams posts, shared subtasks, calendar subscription links (session 1, part 35)
- Streams: app files gain owner kind "post" (members of the post's group open them, only the author adds or removes); `streams/posts/:id/files` routes come from the same loop as notes and tasks; the feed returns `files` per post; deleting a post or its group deletes the files. A post may start empty with `withFiles: true` (the client deletes it again if every upload failed).
- ToDo: `visibleTasks` / `taskFor` include subtasks of tasks assigned to the person (status changes only, like the task itself); the UI hides "Add a subtask" for assignees.
- Calendar subscription links: migration 0064 adds `calendars.feed_token_hash` (SHA-256, unique) and `feed_detail` (full or busy). `src/server/apps/calendar-feed.ts`; public `GET /api/calendar-feed/<token>.ics` (404 for unknown or turned-off links; declined invitations left out; busy = "Busy" with no description or place). `toIcs` now writes EXDATE for cancelled dates and TRANSP:TRANSPARENT for "free" events (also in the export). The calendar list never returns the hash.
- Correction: group archives already showed in mail apps (IMAP builds its list from `listAccessibleMailboxes`); now covered by a test. "Send as" through an external provider's SMTP was already in Settings → Send mail as; the matrix row was out of date.
- Verified: new tests stream-files-subtasks (2) and calendar-feed-archive-imap (2). The full run before this part had a vitest worker crash natively again (exit 0xC0000409) while starting a file (disclaimer-mail-apps this time); that file passes alone, so it looks like the machine, not a test.

## Known limitations / decisions to remember
- **Intermittent test-runner crash (open):** on this Windows machine (Node 24.15), a vitest worker sometimes exits with 0xC0000409 (a native abort) mid-run. Seen twice, in different files (shared-mailboxes, mail-access), both times while the machine was heavily loaded (full runs took 200 s or more instead of about 50 s). Each file passes alone and full reruns pass. If it keeps happening, try `--pool=threads`, a Node LTS update, or running suites in smaller batches.
- TypeScript pinned to 6.0.3 (Next 16 needs the JS compiler API; TS 7 is native).
- The composer uses `document.execCommand`. It works in all current browsers but is deprecated; plan to replace it with a structured editor.
- The API has its rate limiting only on login. SMTP has a per-IP limit that lives in memory, so it is per process.
- The keyboard shortcut set is Bishnoi's own. The reference product's full key list isn't published publicly.
- Outbound delivery needs `SMTP_RELAY_HOST` (relay mode) or port-25 egress with a PTR record (direct mode). Without either, remote deliveries stay deferred and retry, which is visible in the reader banner.

## How to run (dev)
```
npm install
npm run db:dev          # terminal 1: embedded Postgres on :54329 (keeps running)
npm run db:migrate      # once (also for the test DB: DATABASE_URL=...relaymail_test npm run db:migrate)
npm run dev             # terminal 2: web on :3000
npm run worker          # terminal 3
npm run smtp            # terminal 4: inbound SMTP on :2525
npm test
```

## Contacts from Google and Outlook, app launcher, Streams compact view and posting by email (session 1, part 36)
- Contacts: `parseCsv` (formats.ts) reads every email/phone column in file order (labels, types and fax skipped), Google's " ::: " multi-values, "Labels"/"Group Membership" (system labels like "* myContacts" dropped), Outlook's Home/Business/Other street…country columns, and `normalizeBirthday` (ISO, Google "--MM-DD", Outlook M/D/YY(YY), "0/0/00" → none). Rows with nothing in them are skipped. The editor shows a text field for year-less birthdays so saving keeps them.
- App launcher: `src/client/mail/AppLauncher.tsx`, next to the notification bell; apps plus Settings, Admin console (admins only) and shortcuts.
- Streams compact view: `.stream-wrap.compact` (CSS only, plus an `open` state per post); the choice is kept in localStorage `rm.streams.compact`.
- Streams posting by email: `stream_groups.post_address` (migration 0065, unique). `src/server/apps/stream-email.ts` (setPostByEmail, postTextFromMail, postFromMail). `resolveAddress` in ingest.ts resolves it after groups (so domain aliases work) to `{ stream }`; delivery hands the parsed message to `postFromMail` (loaded lazily to keep streams.ts out of ingest's import graph) and answers delivered / 550. The sender is the owner of the mailbox behind the From address, must be a member, and must be proven (trustedLocal or DMARC pass); infected mail is refused whole; files over the limits or refused by the scanner are left out. Recall counts these addresses as inside the organization. Route `PUT streams/groups/:id/post-by-email {on}` (moderators); groups list returns `postAddress` to members.
- Tests: apps.test.ts (Google and Outlook CSV), stream-email.test.ts.

## Unsubscribe, reply reminders and muted conversations (session 1, part 37)
- Migration 0066: `mail_unsubscribes` (mailbox, list key; method), `reply_reminders` (one per message: remind_at, status pending/replied/reminded, who is reminded), `conversations.muted_at`.
- Unsubscribe: `src/server/mail/unsubscribe.ts` reads the stored headers (`headerValue` unfolds them). Order: one-click POST (needs `List-Unsubscribe-Post` and dkim=pass; `vetHost` with private addresses refused, port 443 only, no redirects), then mailto (sent with `sendMessage` from the mailbox, so it is in Sent and follows mail policy), then a link the client opens. Refused for messages in Spam. `POST mailboxes/:mb/messages/:id/unsubscribe {block}`; `getMessage` returns `unsubscribe` with `doneAt`.
- Reply reminders: `src/server/mail/reply-reminders.ts`, queue `mail.reply_reminder` (payload carries the time, so a moved reminder's old job does nothing; dedupe key id:time). Not sent yet when due (scheduled later): checked an hour after it goes out. `PUT/DELETE mailboxes/:mb/messages/:id/reply-reminder`; `POST mailboxes/:mb/send` accepts `remindIfNoReplyAt`; `cancelSend` deletes the reminder. Notification link `message:<mailbox>:<message>` opens the message window. Needs the worker (`npm run worker`) running, like every job.
- Mute: `src/server/mail/mute.ts`; ingest.ts checks the conversation it found (Inbox-bound mail only, not spam or imports, not to this mailbox alone) and publishes `mail.changed` instead of `mail.new` so no alert. `POST mailboxes/:mb/conversations/:id/mute {muted}`.
- Client: `src/client/mail/MailExtras.tsx` (UnsubscribeDialog, ReplyReminderDialog), Reader More menu and banners, composer "Remind if no reply" select, `.unsub-link`.
- Tests: mail-extras.test.ts (7).

## Security hardening: sign-up, client address, sign-in throttling, uploads (session 1, part 38)
- Sign-up: `ALLOW_PUBLIC_SIGNUP` (env.ts `allowPublicSignup`, default off in production) and 5 new organizations per client address per hour (`assertSignupAllowed` in auth/service.ts, called by the `auth/register` route only, so tests that call `register()` directly are unaffected).
- Sending: `assertSendingDomainVerified` (mail/policy.ts, called from `checkOutbound`) refuses outside recipients while the mailbox's domain is unverified; mail to the organization's own domains is allowed. `ALLOW_UNVERIFIED_SENDING` turns it off and defaults on only under NODE_ENV=test, because many test files send outside without `verifyDomains()`.
- Client address: `clientIp` (api/http.ts) trusts X-Forwarded-For only for `TRUST_PROXY` hops (the N-th entry from the right); default 0 = unknown (null). Tests that set X-Forwarded-For need `process.env.TRUST_PROXY = "1"`.
- Sign-in throttling: `src/server/auth/throttle.ts` (`beginSignInAttempt`) writes the attempt before checking the password, then counts (race-safe). Limits per 15 minutes: 8 per (address, client address), 50 per address, 30 per client address; `login_events.channel` web / mail keeps mail apps separate. Refused attempts aren't stored. `purgeLoginEvents()` (180 days) runs in the maintenance job.
- Migration 0067: `login_events.channel` (old mail-app rows backfilled), indexes `login_events(email, created_at)`, `login_events(ip, created_at)`, `audit_logs(action, ip, created_at)`.
- Uploads: `readBodyLimited` / `readFormLimited` (api/http.ts) count bytes while reading and stop past the limit; used for attachments, mail import, large-file and PST chunks, and every JSON body (50 MB cap).
- Live updates: `/api/events` re-checks the session (without counting it as activity) on every 25 s heartbeat and closes the stream after sign-out, reset, suspension or an IP-list change. realtime.ts reconnects LISTEN with backoff (1 s to 30 s) until it is back.
- Start-up: instrumentation.ts validates env; production requires a non-localhost APP_ORIGIN. crypto.ts refuses the built-in key unless NODE_ENV is development/test (unset: loud warning). `assertProductionMailSafety()` (env.ts) stops the mail-access service in production with MAIL_ALLOW_PLAINTEXT=true. Account emails to outside addresses log a warning when relay mode has no SMTP_RELAY_HOST.
- Tests: security-hardening.test.ts (10).
- Also bounded: org logo, note/task/post files, contact photos and SAML responses. A JSON content type with an empty body is treated as no body.

## Delivery reliability, storage cleanup, DNS (session 1, part 39)
- Remote delivery: every attempt records its error (a missing SMTP_RELAY_HOST stays retryable with a clear message; the worker warns at start-up). The last attempt marks recipients failed and queues the bounce in the same transaction. Bounces are their own retried job (`mail.bounce`, fixed Message-ID). Rows left in `sending` by a crashed worker are picked up again. Direct-MX keeps per-domain results, so a retry only goes to recipients that weren't accepted; null MX and NXDOMAIN fail permanently; loopback MX hosts are never used.
- Local delivery (web send and SMTP submission): recipients are `queued` and handed to a `mail.deliver_local` job committed with the move to Sent; a recipient is `sent` only once the copy exists (ingest dedupes by Message-ID). Over-quota and unknown recipients bounce. Submission no longer answers 451 after committing, so mail apps don't resend duplicates.
- A send job that fails for good returns the message to Drafts and notifies the sender (`mail.send_failed`); cancelSend also works when the job failed or is missing.
- Inbound SMTP stops buffering past the size limit, has maxClients (SMTP_MAX_CLIENTS / SUBMISSION_MAX_CLIENTS) and refuses a full mailbox at RCPT TO (452 4.2.2). Services exit on listen errors.
- Worker: jobs run independently up to WORKER_CONCURRENCY with a lock heartbeat; finishing a periodic job and queueing its next run is one transaction; each maintenance step is isolated; maintenance and blob.gc are re-created if missing; SIGTERM waits WORKER_SHUTDOWN_SECONDS and returns unfinished jobs. Relay TLS is required unless SMTP_RELAY_REQUIRE_TLS=false, implicit TLS, or a local relay.
- Storage: blob `delete` / `list`; STORAGE_LOCAL_DIR resolves against the project root (`storageDir()`, also for PST imports). `platform/blob-gc.ts` deletes blobs no row references (any text column named *key*/*blob*, any JSON column): `releaseBlobs` after retention and the preserved-mail purge, plus a daily `blob.gc` sweep (BLOB_GC_GRACE_HOURS, default 24; BLOB_GC=off).
- DNS: `dnsResolver()` (platform/dns.ts) is a dedicated resolver using DNS_SERVERS, used by the admin domain checks, BIMI and direct-MX delivery (in `next dev` the start-up hook's global setting doesn't reach request handlers).
- The dev DB client is rebuilt when schema.ts changes (hot reload after a migration no longer breaks `db.query.<newTable>`). List query booleans (`conversation`, `open`) parse "false" correctly.
- Tests: delivery-reliability.test.ts (11).

## UI and navigation fixes from the audit (session 1, part 40)
- Mobile (under 900px): folder pane drawer with a menu button in the top bar; `.app-side` becomes a drawer (`src/client/SideDrawer.tsx`, `SideToggle` in the admin header); the tab strip scrolls sideways.
- URL state: mail `/mail?app=&mb=&view=&q=&msg=` (pushState/replaceState + popstate), admin `?section=`. Sign-in redirects keep `returnTo` (mail, message and compose windows, admin, expired sessions).
- Safety: confirms for permanent deletes, Discard, calendar deletes; Ctrl+Enter can't send twice; closing a composer whose draft didn't save keeps it open; an expired session while composing shows a dialog instead of leaving; beforeunload warning with unsaved mail.
- Dialogs: `Modal` traps and restores focus and supports `dirty`; `PromptModal` is busy-safe; `src/client/apps/dialogs.tsx` (askConfirm / askPrompt / askPassword / askChoice / showAlert) replaced every native prompt/alert/confirm (passwords are masked). The repeating-event edit asks "Only this event / All events in the series / Cancel"; recall asks "notify / without a notice / cancel".
- Errors are reported instead of swallowed across mail, apps, settings and admin; admin screens show an error with Retry instead of spinning; error toasts are `role="alert"`, stay 12 s and can be closed. New `not-found.tsx` and `error.tsx`.
- Other: shortcuts are off while a dialog or menu is open; read-only mailboxes hide changing actions; Delete in Trash deletes permanently (with confirm); delivery banner shows the deferral reason; keyboard-navigable message list and menus; theme toggle follows the effective theme; Tab in recipient fields; template picker; calendar notifications open their event (`CalendarApp openEventId`); admin Sign out; Settings search and real labels; visible notebook rename; signup confirm-password and domain check; "Bishnoi" everywhere. Empty notebooks / lists / collections are kept in localStorage until they have items (no server endpoint yet).

## Smart views fixes, i18n coverage, docs (seventh audit)
- Classifier (`mail/smart-views.ts`): calendar invitations and replies are never categorized (a text/calendar part, `method=` in Content-Type, Outlook's calendarmessage Content-Class); only Auto-Submitted auto-generated / auto-notified counts (filter forwards set the non-standard auto-forwarded). Newsletters need a bulk signal (List-Unsubscribe-Post, Precedence: bulk/junk, a non-transactional Feedback-ID, or List-Unsubscribe outside a discussion list); List-Id or Precedence: list alone no longer do; lists posting to one of the organization's domains are never newsletters (`categoryFor`, `listPostDomain`). Ingest keeps List-Post, List-Unsubscribe-Post and Feedback-ID headers beyond the first 200.
- Migration 0106: `messages.category_locked` (what the user cleared, and all mail already received from a sender taken out or put back, is never re-sorted by ingest or the backfill), `smart_view_backfill` (where the backfill stands), smart_view_senders' primary key renamed to the drizzle name.
- The backfill runs by itself in the hourly maintenance job (`backfillStep`, 10 × 500 messages per run until done once); `npm run backfill:smart-views` does it in one go.
- Settings → Folders: excluded senders are shown as kept out of both views (they always were).
- tests/i18n-keys-used.test.ts also checks texts in choices inside t() (`t(a ? "X" : "Y")`), askConfirm/askPrompt/askPassword `title`/`ok`, and label tables translated later (`[value, "Label"][]` with `t(l)` in their map).
- Translations: Brazilian Portuguese and informal Spanish (tú) made consistent in z-reader, z-views, z-chat.
- Tests: smart-views.test.ts (classifier, delivery, locks, backfill step, constraint name), i18n-keys-used.test.ts.
