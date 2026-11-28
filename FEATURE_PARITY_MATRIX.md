# Feature Parity Matrix

Reference: Zoho Mail. Behaviour was taken **only from public documentation** (zoho.com/mail/help, /help/adminconsole, feature pages) during a functional audit on 2026-11-26; no login and no private data were used. Relaymail is a clean-room implementation, with no copied code, assets or branding.

**Status key**
- ✅ **Done**: UI, backend, persistence, authorization, validation, and automated tests are all in place.
- 🟡 **Partial**: working, but with the listed gaps.
- ⬜ **Not started**.
- 🔍 **Ref unverified**: the docs did not confirm the reference behaviour, so it needs investigation before we build to it. Relaymail's chosen behaviour is noted.

**Tests key**: U = unit (`tests/engines.test.ts`), I = integration on real Postgres (`tests/mail-flow.test.ts`), S = live smoke (HTTP + SMTP + SSE).

Source shorthand: `help/X` = `https://www.zoho.com/mail/help/X.html`; `admin/X` = `https://www.zoho.com/mail/help/adminconsole/X.html`.

## A. Authentication & account

| Feature | Reference behaviour (source) | Relaymail implementation | Status | Tests |
|---|---|---|---|---|
| Registration | Org sign-up with own domain | `auth/register` creates org, domain, super-admin user, mailbox and system folders in one transaction | ✅ | I, S |
| Login / logout | — | scrypt hashes, opaque session tokens (SHA-256 at rest), httpOnly SameSite=Lax cookie | ✅ | I, S |
| Brute-force protection | — | 8 failures / 15 min per address → 429; constant-time compare on unknown users | ✅ | I |
| Two-factor (TOTP) | 2FA/MFA: SMS, app OTP, Yubikey, OneAuth (admin/security) | TOTP (RFC 6238) setup, confirm, disable; MFA-pending sessions are unusable | 🟡 No SMS, WebAuthn or recovery codes (the column exists) | U, I |
| Sessions / devices | Admin max session count (admin/email-policy) | Session list, revoke, other sessions revoked on password change | 🟡 No per-org session cap | I |
| Login activity | Login reports (admin) | Login history in Settings → Security | ✅ | I |
| Password change | — | Re-auth with current password, audit-logged | ✅ | — |
| Password recovery / email verify | Recovery email, reset by email, admin reset | Recovery email in Settings → Security (current password required to change; confirmed by an emailed link that needs a click; the old address is told about changes; invitations pre-fill it, still unconfirmed). Forgot password sends a 1-hour single-use link to the confirmed address. The answer is the same for unknown accounts, there are limits per account and per IP, and only the newest link works. A reset checks the password policy (a rejected password keeps the link usable), signs out everywhere, keeps two-factor, clears the sign-in lockout, and notifies both addresses. Admins can create a 24-hour reset link (no self-reset; only the super admin resets admins; the super admin can't be reset). Account email is sent outside mail policy, with no Sent copy and an encrypted job payload | 🟡 No SMS/phone recovery or recovery codes; the login email itself is never 'verified' (it is the mailbox) | U, I |
| Org invitations, account switching, SSO (SAML) | SAML SSO (admin/security) | SAML 2.0 single sign-on, one identity provider per organization (Okta, Entra ID, Google Workspace, OneLogin, …): Admin console → Single sign-on shows the Entity ID, ACS URL and metadata URL, imports IdP metadata XML or takes the entity ID, sign-in URL and signing certificates (several during rollover; expiry warning). Email from the NameID or a named attribute; optional display name attribute. "Sign in with single sign-on" on the sign-in page (login_hint passed to the IdP). Optional account creation at first sign-in. "Require single sign-on" turns off password sign-in on the web and account passwords in mail apps (app passwords keep working) for everyone except the super admin. Relaymail two-factor still applies when turned on. Only the super admin changes these settings; last sign-in and last failure shown; sign-in activity and audit log | 🟡 SP-initiated only (no IdP-initiated), no signed AuthnRequests, encrypted assertions or single logout; no SCIM; account switching not done | U, I |

## B. Workspace layout

| Feature | Reference (source) | Implementation | Status | Tests |
|---|---|---|---|---|
| Left app bar | Calendar, Contacts, Tasks, Notes, Bookmarks, … (help/webmail-interface) | App bar with Mail, Settings and Sign out. Other apps get entries only when their engines exist | 🟡 | — |
| Folder pane | New Mail, Folders(+), Views, Tags(+), Shared with me, Streams | New Mail, Mailboxes (own + shared, unread counts), nested folders (+, context menu), Views, Tags (+, context menu), quota | 🟡 No per-folder sharing between people or saved searches | — |
| Tabbed interface | Composer, Settings and search open as tabs (help/webmail-interface) | Tabs for composer (several at once), settings, and messages when the reading pane is off | 🟡 Search uses the main list, not a tab | — |
| Reading pane | Vertical (default), Horizontal, New tab, New window (help/flexible-layouts) | Vertical, Horizontal, Off (new tab) | 🟡 No new window; pane not resizable | — |
| Density | Classic (default), Compact, Super Compact | Same three | ✅ | — |
| Themes | Colours × Dark/Light/White; system/light/night (help/themes) | System, Light, Night × 5 accents; font size | 🟡 No "White" variant; no Vintage | — |
| Collapsible pane, responsive | Both panes hideable | Toggle; mobile layout (slide-over pane, list ↔ reader) | ✅ | — |
| Persistent layout prefs | — | Server-side preferences document | ✅ | S |
| Notification centre, app launcher | Present | Browser desktop notifications for new mail | 🟡 No in-app notification centre | — |

## C. Email management

| Feature | Reference (source) | Implementation | Status | Tests |
|---|---|---|---|---|
| System folders | Inbox, Drafts, Sent, Spam, Trash (undeletable); Templates, Outbox; Snoozed (help/using-folders) | All of these are created per mailbox, undeletable and unrenameable | ✅ | I |
| Archive | A hidden state inside the folder, shown under Views → Archived (help/archive-options) | `is_archived` flag, hidden from the folder view, shown in the Archived view | ✅ | I |
| Auto-archive policies | Older than N months, etc. | — | ⬜ | — |
| Custom and nested folders | Create, rename, delete, sort | CRUD, nesting with cycle prevention; deleting moves messages to Trash | 🟡 No manual sort or colour UI | — |
| Read/unread, mark folder read | Mark-read options: on open, after N s (1–10), on selection change, never (help/appearance) | On open, after N s, never; mark folder read | 🟡 No "on selection change" | I |
| Flags | Exactly 3: Important (red), Info (blue), Follow-up (green) (help/adding-flags) | Same three plus clear | ✅ | I |
| Tags | ≤25 chars, colour, many per email, drag onto a tag applies it (help/applying-tags) | Same, including drag and drop; delete keeps messages | ✅ | I |
| Conversation view | Toggle; latest or oldest on top; subject grouping off by default (help/conversation-view-settings) | Same three settings; RFC 5322 threading | ✅ | U, I |
| Bulk select and actions | Max 300 per selection | Shift/Ctrl/checkbox select; bulk read, unread, delete, archive, move, tag, flag, snooze, spam; server cap 1000 | ✅ | I |
| Move / copy / drag-drop | Move, drag to folder; copy 🔍 | Move, copy, drag to folder or tag | ✅ | I |
| Undo actions | Undo banner + Ctrl+Z for delete, move, archive, spam, tags, flags, read (help/receiving-mails) | Server returns an inverse op; Undo toast + Ctrl+Z | 🟡 Flags are not undoable | I |
| Trash / restore / delete forever | Trash cleared about every 30 days; Spam delete is permanent | Restore to the original folder; permanent delete only from Trash/Spam; 30-day purge job | ✅ | I |
| Spam / not spam | Mark spam blocklists the sender; not spam → Inbox (help/mail-options) | Same, including blocklist add and remove | ✅ | I |
| Snooze | Presets (4 by default, up to 7) + custom; returns to its folder (help/email-snooze) | 4 default presets + custom date; Snoozed folder; job returns it to the original folder | 🟡 Preset editing UI is read-only | I |
| Print | Single email or conversation | Print message body | 🟡 No conversation print or print options | — |
| Show original / download | Show Original; Save as EML/HTML (help/mail-options) | Show original (text/plain), download .eml, show headers | 🟡 No HTML export | — |
| Permalink | Access levels, expiry (help/email-sharing) | — | ⬜ | — |
| Email priority | High, Medium, Low | Parsed from X-Priority/Importance; shown in the list | ✅ | U, I |

## D. Composer

| Feature | Reference (source) | Implementation | Status | Tests |
|---|---|---|---|---|
| To/Cc/Bcc + autocomplete | Auto-fill from contacts (help/sending-mails) | Autocomplete from frequently contacted recipients and contacts; Bcc only in the envelope | ✅ | I, S |
| Rich text toolbar | Bold, italic, underline, strike, font, size, colour, highlight, align, lists, indent, quote, remove formatting, undo/redo… | All of these, plus link, table, horizontal rule, inline image | 🟡 No format painter, sub/superscript, line spacing or text direction; uses `execCommand` | — |
| Plain-text mode | Irreversible conversion with confirmation | Same | ✅ | — |
| Attachments | Drag-drop, desktop, cloud | Multi-file upload with progress, drag-drop, paste image; 25 MB per file | 🟡 No cloud or huge attachments | — |
| Inline images | — | Uploaded as cid: parts, previewed through an authorized URL | ✅ | — |
| Signatures | Multiple, per address, new vs reply, placement (help/signatures) | Multiple; default per address for new and for replies; inserted above quoted text in replies | 🟡 No placement option or vCard | — |
| Templates | Templates folder, categories, insert (help/using-templates) | "Save as template" into Templates; opening one starts a new message | 🟡 No categories or "insert template" picker | — |
| Autosave / draft recovery | — | Autosaves every 5 s while changes are unsaved; Close saves; reopen from Drafts | ✅ | I |
| Undo send | 5–30 s, configurable (help/compose; exact values 🔍) | Off/5/10/20/30 s, enforced by a delayed Outbox job; Undo returns it to Drafts | ✅ | I, S |
| Schedule send | Send Later; Outbox; edit → Drafts; recurring (help/schedule-send) | Date/time picker; Outbox; cancel returns it to Drafts | 🟡 No recurring send or presets | I |
| Read receipt / priority | Ask Receipt; High/Medium/Low | Both, written into MIME headers | ✅ | — |
| Reply / reply all / forward | Quoted header; forward includes attachments | Server-prepared quoting, recipient dedupe, reply from the delivered-to address, forwarded attachments copied | ✅ | I |
| Forward as attachment | Under More Actions | — (filter forwarding already uses message/rfc822) | ⬜ | — |
| Send-as aliases / external SMTP | Send Mail As with verification (help/dynamic-from-address) | Admin-managed aliases (Admin console → Email aliases / Users → Email aliases…) receive mail and appear in the composer From list; allowed-From enforcement | ✅ Admin-managed aliases plus self-service Send mail as (Settings): outside addresses confirmed with a 6-digit emailed code (5 tries, 30 min, 10 codes per day); custom name and Reply-To; sent through the address's own SMTP server (checked before saving, encrypted password, internal hosts refused) or through Relaymail with Sender: + mailbox envelope sender + our DKIM; addresses on domains registered here are refused (no sending as colleagues); replies default to it; SMTP failures bounce and show in Settings; admins can turn it off in Mail policy | U, I |
| Multiple compose windows | Tabs | Several compose tabs at once | ✅ | — |
| Pop-out / minimise | New window option | — | ⬜ | — |

## E. Search

| Feature | Reference (source) | Implementation | Status | Tests |
|---|---|---|---|---|
| Full-text | — | Postgres tsvector (subject A, sender B, body C) GIN index + subject substring | ✅ | I, S |
| Parameters | from, to, cc, subject, folder, tag, attachment, flagged, replied, size, date range, include Spam/Trash (help/searching-mail) | Operators `from: to: cc: subject: in: tag: is: flag: has:attachment filename: priority: before: after: larger: smaller:`, negation, quotes | 🟡 No attachment content, "with comments" or bcc | U, I, S |
| Advanced search UI | Chip-based parameters | Advanced search modal that builds the same query language | ✅ | — |
| Saved searches | Save this Search (help/searching-mail) | `saved_searches` table only | ⬜ | — |
| Search history | Session-only | — | ⬜ | — |
| Highlighting | — | — | ⬜ | — |

## F. Filters & automation

| Feature | Reference (source) | Implementation | Status | Tests |
|---|---|---|---|---|
| Incoming conditions | From, Subject, To, Cc, To/Cc, Delivered To, Bcc, Content, Priority, Has attachment, attachment name/type, domain; operators contains / not contains / begins / ends / is / is not / in / not in / is empty / only me / higher / lower (help/incoming-filters) | Same fields and operators (Between date/time not done) | 🟡 | U, I |
| Match modes | Any (OR), All (AND), Advanced pattern, No conditions | any, all, always | 🟡 No advanced pattern | U |
| Incoming actions | Move, tag, flag, mark read/unread, archive, snooze, auto response, delete, delete after N days, forward, spam, + integrations | All listed core actions | 🟡 No reminder, Notes/Tasks or cloud integrations | U, I |
| Outgoing filters | Move, archive, flag, tag, Auto Cc/Bcc, Ask receipt, change priority, add template/signature (help/outgoing-filters) | All except template and signature | 🟡 | U |
| Execution semantics | Top to bottom, reorderable, stop processing, first one-time action wins, tags accumulate, no Spam/Delete with OR | Same, enforced in validation | ✅ | U |
| Match count, run history | Match count + reset | Count, per-run history table | 🟡 No reset or run-on-existing-mail | I |
| Sender lists | Allowlist, Blocklist, Trusted, Rejected (help/anti-spam) | All four, with @domain entries | ✅ | U, I |
| Vacation reply | Dates, org/external audiences, contacts scope, interval, direct-only, separate external text (help/out-of-office-autoresponder) | All of these; RFC 3834 loop protection | 🟡 No day-of-week schedule or calendar integration | I |
| Auto-forwarding (account) | Up to 3 verified destinations (help/email-forwarding) | Settings → Forwarding: up to 3 addresses, each confirmed by its recipient (a click on an emailed link); then keep the copy, keep it marked read, or move it to Trash. Forwards the original message unchanged (Resent-* headers; the original DKIM survives), skips spam and imports, stops loops, follows the mail policy when adding and when sending, bounces permanent failures to the mailbox, retries temporary ones per address. Audit-logged; admins see "forwarding mail" in Users; shared mailboxes need send access | ✅ | U, I |

## G–L. Productivity apps and attachments

| Module | Implemented (session 1) | Gaps vs reference | Status | Tests |
|---|---|---|---|---|
| Calendar (help: calendar getting-started) | Multiple calendars (colour, show/hide, rename, delete); Day/Week/Month/Agenda views; create/edit/delete events; all-day; recurrence (daily, weekdays, weekly, monthly, yearly, plus RRULE subset with COUNT/UNTIL/BYDAY); delete a single occurrence; ICS import/export. **Reminders**: in-app notification (live via SSE + browser notification) and a reminder email, re-armed for each occurrence of repeating events; edits and deletes cancel stale reminders. **Invitations (RFC 5546 iTIP)**: REQUEST email to guests (text/calendar + .ics, works with external providers), update and CANCEL handling, an in-email invitation card with Yes/Maybe/No that adds the event to the guest's calendar and sends a REPLY, organizer-side status updates and notifications, and the editor shows guest responses. Spoofed replies/cancels (sender ≠ attendee/organizer) are ignored | No Work week or Year view; no sharing, free/busy or time-zone switcher; editing applies to the whole series; deleting a single occurrence doesn't notify guests; no "propose new time" (COUNTER) | 🟡 | U (recurrence, ICS, iTIP), I (invite → accept → reply → update → cancel; reminders), S |
| ToDo (help/tasks) | Views (All, Due today, Upcoming, Overdue, Completed); lists; priority High/Medium/Low; status Open/In progress/Completed; due date; notes; subtasks; email → task | No group tasks, assignees, recurring tasks, reminders, attachments or board view | 🟡 | S |
| Notes (help/notes) | Rich text notes, colours, pin, search, autosave, email → note | No notebooks, sharing, attachments or reminders | 🟡 | S |
| Contacts (help/contacts) | Personal contacts with multiple emails and phones, company, title, address, birthday, notes, groups, favourites; search; bulk delete; vCard + CSV import/export (CSV formula-injection safe); duplicate finder + merge; feeds composer autocomplete; Email opens the composer | No organization contacts UI, LDIF, Google/Microsoft import, contact trash, or photos | 🟡 | U (vCard/CSV, duplicates), S |
| Bookmarks (help/bookmarks) | Collections, tags, favourites, search, edit/delete, http(s)-only URLs | No nested collections, sharing, HTML import/export or browser extension | 🟡 | S |
| Attachment storage | Content-addressed blobs (dedup), safe download headers, per-mailbox authorization; listing API | No attachment viewer UI; malware scanning is only a `scan_status` placeholder | 🟡 | I |
| Streams (help/streams) | Organization-scoped groups (moderator/member, add/remove, make moderator, leave, rename, delete); My Streams feed across groups and per-group feed with unread counts; posts (escaped, linkified) with @mentions of group members → notifications; comments (with mentions) and likes, with notifications to the author; pin (moderators), edit (author), delete (author or moderator); share an email from the reader as a sanitized snapshot (remote images blocked); real-time updates delivered only to group members | No group tasks/events/notes, Markdown or rich text, slash commands, file attachments, social/list view toggle, inviting non-members, or email-based group posting | 🟡 | I (membership, mentions, isolation, sharing), S |

## M. Settings

| Section | Status |
|---|---|
| Appearance (theme, accent, density, reading pane, summary, font size, time format), keyboard shortcuts toggle, desktop notifications | ✅ |
| Mail view options (mark read, remote images, conversation settings) | ✅ |
| Compose (editor, undo send, font, Cc/Bcc) | ✅ |
| Signatures, Filters, Vacation reply, Anti-spam lists, Security & sessions | ✅ (gaps listed above) |
| Folder/tag management | Done in the folder pane, not in Settings |
| External accounts (Settings → External accounts): up to 5 IMAP accounts per mailbox; provider presets with app-password hints (Gmail, Outlook.com, Yahoo, iCloud, Zoho); the sign-in is tested before saving; Inbox only or all folders (tree kept, Spam/Trash skipped) into a folder named after the account or the Inbox; first sync: last 30 days, everything, or new mail only; checks every 5 to 60 minutes, plus "Fetch now"; keeps read/flagged state and dates; read-only on the source; pause/resume; a rejected password stops fetching until updated; admins can turn it off in Mail policy | 🟡 No POP3 or OAuth sign-in, no "send as" through the external account, fetched mail skips filters and spam scoring |
| POP/IMAP access for mail apps (Settings → Mail apps): IMAP4rev1 with IDLE, MOVE, UIDPLUS, SPECIAL-USE; shared mailboxes under Shared/; POP3 with a delete choice; SMTP submission; app passwords (required with two-factor); per-user and policy switches | 🟡 Not yet tried with real desktop/phone apps; no CONDSTORE/QRESYNC, IMAP keywords for tags, or OAuth |
| Language & region (Settings): time zone (device or a fixed IANA zone, searchable), date/number format locale, short-date order, 12/24-hour clock, first day of week, live preview. Applies to every date shown and typed (mail list grouping, reader, composer schedule send, snooze, vacation reply, calendar grid and editor, tasks, notes, streams, admin console) and to server-written text (reply headers, task reminders, password-reset notices); repeating events expand on their own zone's clock | 🟡 Interface text is English only (no translations yet) |
| Storage view (Settings → Storage): used of quota with a near-full warning, usage by folder (open a folder largest-first), the 25 largest messages (select and move to Trash), usage by age and by sender, attachments total, one-click Empty Trash / Spam; mail list sort (newest, oldest, largest, smallest). Shows the real total and corrects the quota counter; maintenance reconciles every mailbox hourly | ✅ |
| Keyboard shortcut list | The reference's full key list is 🔍 (only shown in-app). Relaymail uses its own documented set (press `?`) |

## N. Admin console

The reference sections are Users, Groups, Domains (MX/SPF/DKIM/DMARC/BIMI), Mail policy, Spam control, Security, Reports, Audit logs, Retention/eDiscovery, Migration and Organization (admin/*). **Relaymail status: 🟡 Partial** (console at `/admin`).

| Area | Built | Not yet |
|---|---|---|
| Dashboard | User, invitation and storage counts; domain status; recent activity | Traffic and spam reports |
| Users | Invite (single-use 7-day link, optional email delivery, resend/revoke); roles admin/user; suspend/restore; sign out everywhere; quota; delete (data retained) | Bulk CSV import is done (Users → Import CSV: invitations or accounts created at once with temporary passwords; preview with per-row errors; results download). CSV export and LDAP / Active Directory sync are done too (see Directory sync). Still missing: Azure AD / Google Workspace (non-LDAP) sync |
| Domains | Add; TXT ownership verification; live MX/SPF/DKIM/DMARC checks; DKIM key generation/rotation; primary; remove | Domain aliases, catch-all UI, BIMI, disclaimers |
| Audit log | Filterable history of admin and security actions | Export, retention settings |
| Admin roles | Custom roles from 13 permissions (users, groups & aliases, shared mailboxes, domains, mail policies, spam control, security, reports, audit log, retention & legal hold, eDiscovery, migration, organization), sensitive ones flagged; assigned to regular users from Users → Manage; built-in super admin (everything) and admin (everything but eDiscovery) unchanged. Enforced centrally for every admin route (unknown routes: super admin only). Role holders can only manage people without admin access, can't change roles or invite admins; only full admins manage roles; only the super admin grants eDiscovery; console sections and actions follow the role; audit-logged | Scoping a role to some users or domains, read-only variants per area |
| Directory sync | LDAP / Active Directory (presets, custom filter and attributes, optional group DN; ldaps or StartTLS; read-only service account, encrypted). Test, preview (dry run), Sync now, automatic every 1–24 h. Creates accounts and mailboxes, links existing ones by address, follows renames and moves (stable objectGUID / entryUUID), suspends disabled or removed people and restores them. Safeguards: the super admin is never linked, admins are never auto-suspended, manual suspensions are kept, and suspensions stop when the directory returns nobody or more than 30% would go (unless confirmed). Synced people sign in with their directory password on the web and in mail apps (two-factor and app passwords still apply; Relaymail password change/reset/expiry off). New "Directory sync" admin permission; audit-logged | Group sync to Relaymail groups, attribute write-back, Kerberos (SAML single sign-on is separate, see Auth) |
| Organization | Rename | Logo/branding, announcements |
| Email aliases | Per user, up to 30; on any organization domain; unique across users, aliases, groups and invitations; receive mail and can be sent from; audit-logged | Domain aliases, alias-specific signatures |
| Shared mailboxes | Admin → Shared mailboxes: create with its own address, folders and quota; members with Read only / Read and organize / Read, organize and send; change access, remove (immediate, including live updates); rename, quota (not below used space), turn off (stops mail, hides it, keeps data) and on again; audit-logged. In Mail: a Mailboxes switcher with unread counts, the last mailbox remembered, drafts stay with the mailbox they were started in, New Mail hidden without send access, Settings marks shared-mailbox settings | No per-message "who handled this" or assignment, no send-on-behalf (only send-as), no permanent deletion, legal-hold picker lists people only |
| Groups | Group address on an organization domain delivering to every member (one copy per person, disabled mailboxes skipped); members and moderators; who can send: anyone, organization, members, or moderators (stricter settings accept only authenticated internal senders; refused internal senders get a bounce); edit, delete; audit-logged | External (non-organization) members, moderation queue, group mailbox/archive, group calendar, nested groups |
| Mail policy | Named policies with one default; assign users; who people can send to / receive from (anyone, organization, organization + listed domains; forged internal senders refused); recipients per message; hourly and daily sending limits; total attachment size; blocked file types in both directions; external auto-forwarding on/off; automatic replies and invitations follow the sending rule; local refusals bounce with the reason; audit-logged | Policies per group, account and access restrictions (POP/IMAP/mobile), per-policy DLP / content rules |
| Spam control | Sensitivity (spam score level), high-score action (spam / quarantine / reject), SPF / DKIM / DMARC failure actions, organization allowed and blocked senders by address, domain (incl. subdomains) or IP, admin quarantine with preview, release, release-and-allow and delete; audit-logged | Honouring the sender domain's DMARC p= policy, user quarantine digests, rspamd / reputation feeds, per-group spam settings |
| Security policies | Password length and character rules, expiry, reuse prevention; two-factor required for admins or everyone (guided set-up, cannot be disabled); idle timeout and maximum session length; allowed IP addresses and ranges for sign-in and app access with a lock-out guard; per-user "require password change"; org-wide sign-in activity; audit-logged | Per-group policies, app passwords, device management, password-strength meter |
| Reports | Mail received / sent / spam / quarantined / refused / bounced for 7, 30 or 90 days (daily counters that survive deletion), daily traffic chart with table view, per-person activity and storage with CSV export, top outside senders and recipients, sign-in totals, storage totals | Scheduled email reports, per-domain and per-group breakdowns, data from before the counters existed |
| Retention | Minimum retention period (blocks early permanent deletion everywhere), retention rules (delete mail older than N days in chosen folders for everyone or selected people; hourly and on demand; preview of matching mail), legal hold per mailbox; audit-logged | Preserving copies of deleted mail, retention by tag or sender (eDiscovery is its own row below) |
| eDiscovery | Super admins only. Cases (open/closed; closed = no content access); saved searches across everyone or selected mailboxes using the mail search language, optionally excluding Spam/Trash; paged results; message viewer (remote images blocked) with attachment and .eml download; mbox export (mboxrd, up to 10,000 messages / 500 MB) plus a CSV manifest with SHA-256 per message; place custodians on legal hold from the case; every search, view and download audit-logged | Preserving copies of mail people delete, PST export, review tags/annotations, delegated eDiscovery roles |
| Migration | IMAP batches (server presets for Gmail, Microsoft 365, Yahoo, Zoho); accounts added one at a time or by CSV; test connection with a folder preview; folder mapping (special-use folders, nested custom folders; All Mail/Starred/Important/Drafts skipped; optional Spam/Trash skip, since-date and excluded folders); keeps dates, read, flagged and answered state; resumable and incremental ("sync again" copies only new mail); stop/resume; encrypted source passwords; internal network addresses refused | POP3, OAuth sign-in for Google/Microsoft, contacts and calendar migration, PST/mbox upload |

Tests: live checks only (S); dedicated automated tests are pending.

## Mail infrastructure

| Capability | Status | Tests |
|---|---|---|
| Inbound SMTP (MX) with recipient validation, no open relay, size limit, per-IP rate limit, STARTTLS when certs are set | ✅ | S |
| SPF/DKIM/DMARC verification of inbound mail (mailauth) → spam scoring | ✅ (live DNS path verified only through the code path) | I (injected) |
| MIME parsing, sanitization, attachments, Message-ID dedupe | ✅ | I, S |
| Local delivery between hosted mailboxes | ✅ | I, S |
| Outbound relay or direct-to-MX, DKIM signing per verified domain, retry/backoff, bounce DSN | 🟡 DKIM key generation and domain verification UI not built | I (fake transport) |
| Real-time (Postgres NOTIFY → SSE, dedupe ids, reconnect resync) | ✅ | S |
| IMAP sync of external accounts | ✅ `src/server/mail/external-sync.ts` (job `external.sync`) |
| POP3/IMAP server access for clients | ✅ `npm run mail-access` (`src/server/access/*`) |
