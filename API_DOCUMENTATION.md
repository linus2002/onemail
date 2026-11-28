# API Documentation

Base path `/api`, JSON in and out. Routes are defined in `src/server/api/router.ts` (one table).

**Rules for every route.**
- **Authentication.** Every route requires the `rm_session` cookie unless it is marked *public*.
- **CSRF.** Mutations (POST/PUT/PATCH/DELETE) must send an `Origin` (or `Referer`) equal to `APP_ORIGIN`; anything else gets 403.
- **Mailbox routes** (`/mailboxes/:mb/…`) need access to `:mb`. Capability levels: read < write < send (owner/delegate).
- **Errors** look like `{ "error": { "code", "message", "details?" } }`. Codes: `unauthenticated` 401, `forbidden` 403, `not_found` 404, `invalid_input` 400, `conflict` 409, `rate_limited` 429, `quota_exceeded` 413, `internal` 500.

## Auth
| Method & path | Body | Result |
|---|---|---|
| POST `auth/register` *(public)* | `{orgName, domain, localPart, displayName, password}` | Sets cookie; `{ok, mailboxId}` |
| POST `auth/login` *(public)* | `{email, password}` | Sets cookie; `{status: "ok" \| "mfa_required"}` |
| POST `auth/mfa` *(public, pending cookie)* | `{code}` | Completes 2FA |
| POST `auth/logout` | — | Revokes session, clears cookie |
| GET `auth/sso/start?email=&returnTo=` *(public, navigation)* | — | Sets the `rm_sso` browser-binding cookie and redirects (302) to the organization's identity provider; on error redirects to `/login?sso_error=` |
| POST `auth/saml/:orgId/acs` *(public, cross-site form post from the IdP)* | `SAMLResponse` (form-urlencoded) | Sets the session cookie and redirects (303) to `returnTo`, or to `/login?mfa=1` when Relaymail two-factor is on; on error to `/login?sso_error=` |
| GET `auth/saml/:orgId/metadata` *(public)* | — | Service provider metadata XML |
| GET `admin/sso` *(full admin)* | — | `{config, sp: {entityId, acsUrl, metadataUrl}, canEdit}` |
| PUT `admin/sso` *(super admin)* | `{enabled, idpEntityId, idpSsoUrl, idpCerts (PEM), emailAttribute?, nameAttribute?, enforce, createUsers}` | Saves the identity provider settings |
| DELETE `admin/sso` *(super admin)* | — | Removes single sign-on |
| POST `admin/sso/metadata` *(super admin)* | `{xml}` | Reads IdP metadata; returns `{idpEntityId, idpSsoUrl, idpCerts}` without saving |

`auth/login` answers 403 with `details.sso: true` when the organization requires single sign-on (everyone except the super admin).

## Account
| | |
|---|---|
| GET `me` | `{user, mailboxes[], preferences}` |
| PATCH `me/preferences` | Deep-partial preferences → full validated document (schema: `src/server/settings/preferences.ts`) |
| GET `me/sessions` · DELETE `me/sessions/:id` | Active sessions, revoke one |
| GET `me/login-history` | Last 50 sign-in attempts |
| POST `me/password` | `{current, next}`; other sessions revoked |
| POST `me/mfa/setup` → `{secret, uri}` · POST `me/mfa/confirm` `{code}` · POST `me/mfa/disable` `{password}` | TOTP lifecycle |

## Folders & tags
| | |
|---|---|
| GET `mailboxes/:mb/folders` | `{folders[{id,name,kind,parentId,total,unread}], tags[]}` (counts exclude archived) |
| POST `mailboxes/:mb/folders` `{name, parentId?}` · PATCH `…/folders/:id` `{name?, parentId?, color?, position?}` · DELETE `…/folders/:id` | Custom folders only; delete moves the subtree's mail to Trash |
| POST `…/folders/:id/empty` | Trash or Spam only (permanent; audited) |
| POST `…/folders/:id/mark-read` | |
| POST `mailboxes/:mb/tags` `{name≤25, color #rrggbb}` · PATCH/DELETE `…/tags/:id` | |

## Messages
**GET `mailboxes/:mb/messages`.** Query parameters:
- `view` = folder | unread | flagged | archived | attachments | tag | all
- `folderId`, `flag`, `tagId`
- `q`, the search language: `from: to: cc: subject: in: tag: is:(unread|read|flagged|answered|archived) flag: has:attachment filename: priority: before:YYYY-MM-DD after: larger:2M smaller:`, plus `-` negation and `"quotes"`
- `conversation` = true | false
- `sort` = date_desc | date_asc | size_desc | size_asc
- `cursor`, `limit` ≤ 200

Returns `{items[], nextCursor, errors?}` with keyset pagination. Conversation grouping returns one row per thread, with `threadCount`.

| | |
|---|---|
| GET `…/messages/:id` | Full message incl. `attachments[]`, `tagIds`, `deliveries[]`, `authResults`, `headers` |
| GET `…/conversations/:id` | Messages of a thread, oldest first |
| POST `…/messages/actions` | `{ids[≤1000], action}` with action `op` ∈ mark_read, mark_unread, flag{flag}, move{folderId}, copy{folderId}, trash, restore, delete_forever, spam, not_spam, archive, unarchive, snooze{until}, unsnooze, tag_add{tagId}, tag_remove{tagId}, restore_folders{folders}. Returns `{affected, undo?}`; send `undo` back as an action to revert |
| GET `…/messages/:id/original[?download=1]` | Raw RFC 5322 (text/plain or message/rfc822) |

## Attachments
| | |
|---|---|
| POST `mailboxes/:mb/attachments` (multipart: `file`, `inline=1?`) | ≤ 25 MB → `{id, filename, sizeBytes, contentType, contentId}` |
| GET `…/attachments/:id[?download=1]` | Only images render inline; everything else is `application/octet-stream` with `attachment` disposition, `nosniff`, `CSP sandbox` |
| GET `…/attachments?q=` | Attachment browser (latest 200) |

## Compose
| | |
|---|---|
| POST `mailboxes/:mb/drafts` | ComposeInput `{draftId?, from, to, cc, bcc, subject, html, plainText, priority, requestReadReceipt, attachmentIds[], inReplyToMessageId?, forwardOfMessageId?, replyMode?, saveAsTemplate?}` → `{id}` |
| DELETE `…/drafts/:id` | Discard |
| POST `…/send` `{message: ComposeInput, scheduledAt?}` | → `{messageId, sendAt}`. The undo window comes from preferences |
| POST `…/send/:id/cancel` | Undo send / stop schedule → message back to Drafts (409 if already dispatched) |
| GET `…/prepare/:id?mode=reply\|reply_all\|forward` | Prefilled `{from, to, cc, subject, html, inReplyToMessageId?, forwardOfMessageId?, forwardAttachmentIds[]}` |
| GET `contacts/suggest?q=` | Autocomplete `[{address, name}]` |

## Automation
| | |
|---|---|
| GET/POST `mailboxes/:mb/filters` · PUT/DELETE `…/filters/:id` · POST `…/filters/reorder` `{ids}` | Body = `filterInputSchema` (`src/server/mail/rules.ts`) |
| GET/POST `…/sender-lists` `{listType: allow\|block\|trusted\|reject, value: addr \| @domain}` · DELETE `…/sender-lists/:id` | |
| GET/PUT `…/vacation` | Vacation responder document |
| GET/POST `signatures` · PUT/DELETE `signatures/:id` | `{name, html, defaultForNew[], defaultForReply[]}` (HTML sanitized) |

## Real-time
`GET /api/events` is a Server-Sent Events stream.
- Events: `mail.new`, `mail.changed`, `folders.changed`, each with an `id` for dedupe.
- Payloads carry ids and minimal metadata only; refetch through the endpoints above.
- The server pings every 25 s and sets `retry: 3000`.
