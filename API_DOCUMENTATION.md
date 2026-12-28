# API Documentation

Base path `/api`, JSON in and out. Routes are defined in `src/server/api/router.ts` (one table).

**Rules for every route.**
- **Authentication.** Every route requires the `rm_session` cookie unless it is marked *public*, or a personal API token: `Authorization: Bearer rm_…` (see "API tokens and webhooks" below).
- **CSRF.** Mutations (POST/PUT/PATCH/DELETE) with the cookie must send an `Origin` (or `Referer`) equal to `APP_ORIGIN`; anything else gets 403. Requests with an API token don't need it.
- **Mailbox routes** (`/mailboxes/:mb/…`) need access to `:mb`. Capability levels: read < write < send (owner/delegate).
- **Errors** look like `{ "error": { "code", "message", "details?" } }`. Codes: `unauthenticated` 401, `forbidden` 403, `not_found` 404, `invalid_input` 400, `conflict` 409, `rate_limited` 429, `quota_exceeded` 413, `internal` 500.

**Breaking change (chat paging).** `before` on `chat/conversations/:id/messages` and `chat/messages/:id/thread` is now a message id (the `nextBefore` of the previous page), no longer an ISO time; an ISO time is refused with 400 `invalid_input`.

**Health.** GET `/api/health` (*public*, no session): `{ok: true}` with 200 when the web app and its database answer, `{ok: false, error: "database unavailable"}` with 503 otherwise. For container health checks and load balancers; it reveals nothing else.

## Auth
| Method & path | Body | Result |
|---|---|---|
| POST `auth/register` *(public)* | `{orgName, domain, localPart, displayName, password}` | Sets cookie; `{ok, mailboxId}` |
| POST `auth/login` *(public)* | `{email, password}` | Sets cookie; `{status: "ok"}` or `{status: "mfa_required", methods: {totp, passkey, recoveryCode}}` |
| POST `auth/mfa` *(public, pending cookie)* | `{code}` or `{recoveryCode}` | Completes two-factor (a recovery code answers `{recoveryCodesLeft}`). 5 attempts per sign-in across all methods; then 401 "Too many incorrect attempts" and the sign-in is cancelled |
| GET `auth/mfa/methods` *(public, pending cookie)* | | `{totp, passkey, recoveryCode}` (used after single sign-on) |
| POST `auth/mfa/passkey/options` · POST `auth/mfa/passkey` `{response}` *(public, pending cookie)* | | WebAuthn request options (challenge valid 5 minutes, single use), then the assertion from `startAuthentication()` |
| POST `auth/logout` | — | Revokes session, clears cookie |
| GET `auth/sso/start?email=&returnTo=` *(public, navigation)* | — | Sets the `rm_sso` browser-binding cookie and redirects (302) to the organization's identity provider; on error redirects to `/login?sso_error=` |
| POST `auth/saml/:orgId/acs` *(public, cross-site form post from the IdP)* | `SAMLResponse` (form-urlencoded) | Sets the session cookie and redirects (303) to `returnTo`, or to `/login?mfa=1` when Bishnoi two-factor is on; on error to `/login?sso_error=` |
| GET `auth/saml/:orgId/metadata` *(public)* | — | Service provider metadata XML |
| GET `admin/sso` *(full admin)* | — | `{config, sp: {entityId, acsUrl, metadataUrl}, canEdit}` |
| PUT `admin/sso` *(super admin)* | `{enabled, idpEntityId, idpSsoUrl, idpCerts (PEM), emailAttribute?, nameAttribute?, enforce, createUsers}` | Saves the identity provider settings |
| DELETE `admin/sso` *(super admin)* | — | Removes single sign-on |
| POST `admin/sso/metadata` *(super admin)* | `{xml}` | Reads IdP metadata; returns `{idpEntityId, idpSsoUrl, idpCerts}` without saving |

| GET `admin/domains` *(Domains permission)* | — | `[{id, name, isPrimary, verifiedAt, mailboxes, records[{key, purpose, type, name, value}], lastDnsCheck {checkedAt, details{ownership, mx, spf, dkim, dkimNext?, dmarc: {status: ok\|warning\|missing\|wrong\|error, note?}}}, dkim {selector, status: none\|waiting\|signing, nextSelector, retired {selector, name, removableAfter}}, aliasOf {id, name}?, aliases[name], catchAll {mailboxId, address, disabled}?}]` |
| POST `admin/domains/:id/verify` | — | Checks DNS now → `lastDnsCheck`; verifies ownership, starts DKIM signing, finishes a key rotation when their records are found |
| POST `admin/domains/:id/dkim` | — | First key, or replaces a key that isn't signing yet → `{selector, rotation: false}`; when signing, starts a rotation → `{selector, rotation: true}` (mail stays signed with the current key until the new record is found) |
| DELETE `admin/domains/:id/dkim/next` | — | Cancels a rotation |
| GET `admin/domains/catch-all-targets` | — | Active mailboxes (personal and shared) that can receive a catch-all → `[{id, address, displayName, kind}]` |
| PUT `admin/domains/:id/alias` | `{targetId: uuid\|null}` | Makes the domain an alias of another organization domain (mail to name@alias is delivered as name@target, including its aliases, groups and catch-all), or `null` to stop. Refused for the primary domain, a domain with mailboxes, groups, email aliases, pending invitations or a catch-all, a domain other domains alias, or a target that is itself an alias. Takes effect once the alias domain is verified |
| PUT `admin/domains/:id/catch-all` | `{mailboxId: uuid\|null}` | Sends mail to unknown addresses on the domain to an active mailbox of the organization, or `null` to turn it off. Not for alias domains (the target's applies). Only used while the domain is verified; an existing but turned-off address is refused, never caught |

`auth/login` answers 403 with `details.sso: true` when the organization requires single sign-on (everyone except the super admin).

## Account
| | |
|---|---|
| GET `me` | `{user, mailboxes[], preferences}` |
| PATCH `me/preferences` | Deep-partial preferences → full validated document (schema: `src/server/settings/preferences.ts`) |
| GET `me/sessions` · DELETE `me/sessions/:id` · POST `me/sessions/sign-out-others` | Active sessions, revoke one, revoke all but this one → `{signedOut}` |
| GET `me/login-history` | Last 50 sign-in attempts |
| POST `me/password` | `{current, next}`; other sessions revoked |
| POST `me/mfa/setup` → `{secret, uri}` · POST `me/mfa/confirm` `{code}` → `{recoveryCodes?}` · POST `me/mfa/disable` `{password}` | Authenticator app. `recoveryCodes` comes back only when it is the first two-factor method |
| GET `me/security` | `{enabled, totp, passkeys[{id, name, deviceType, backedUp, createdAt, lastUsedAt}], recoveryCodesLeft, required, passwordRequired}` |
| POST `me/passkeys/options` → WebAuthn creation options · POST `me/passkeys` `{name≤60, response}` → `{id, recoveryCodes?}` · PATCH `me/passkeys/:id` `{name}` · DELETE `me/passkeys/:id` `{password}` | Passkeys and security keys (up to 20). RP ID = APP_ORIGIN's hostname |
| POST `me/recovery-codes` `{password}` → `{recoveryCodes}` | New set of 10; the old ones stop working |
| POST `admin/users/:id/reset-mfa` *(Users permission)* | Removes someone's authenticator app, passkeys and recovery codes and signs them out; not yourself or the super admin; only the super admin resets admins |

## Folders & tags
| | |
|---|---|
| GET `mailboxes/:mb/folders` | `{folders[{id,name,kind,parentId,total,unread}], tags[], savedSearches[{id,name,query}]}` (counts exclude archived) |
| POST `mailboxes/:mb/folders` `{name, parentId?}` · PATCH `…/folders/:id` `{name?, parentId?, color?, position?}` · DELETE `…/folders/:id` | Custom folders only; delete moves the subtree's mail to Trash |
| POST `…/folders/:id/empty` | Trash or Spam only (permanent; audited) |
| POST `…/folders/:id/mark-read` | |
| POST `mailboxes/:mb/tags` `{name≤25, color #rrggbb}` · PATCH/DELETE `…/tags/:id` | |
| GET `mailboxes/:mb/saved-searches` · POST `{name≤60, query≤1000}` · PATCH `…/saved-searches/:id` `{name?, query?}` · DELETE `…/saved-searches/:id` | Saved searches belong to the mailbox (everyone with access sees them). Listing needs read access; changes need write. The query uses the search-box language and is rejected if it doesn't parse. Names are unique per mailbox ignoring case (409); at most 50 per mailbox. Changes send `folders.changed` |

## Messages
**GET `mailboxes/:mb/messages`.** Query parameters:
- `view` = folder | unread | flagged | archived | attachments | tag | all
- `folderId`, `flag`, `tagId`
- `q`, the search language: `from: to: cc: subject: in: tag: is:(unread|read|flagged|answered|archived) flag: has:attachment filename: priority: before:YYYY-MM-DD after: larger:2M smaller:`, plus `-` negation and `"quotes"`
- `conversation` = true | false
- `sort` = date_desc | date_asc | size_desc | size_asc
- `cursor`, `limit` ≤ 200

Returns `{items[], nextCursor, errors?, highlight?}` with keyset pagination. With `q`, `highlight` is `{words[], phrases[], from[], filename[]}` (lower-case, negated terms left out, up to 20 each): `words` match whole words as the full-text index does, the others match by substring in the subject, sender and attachment names. Conversation grouping returns one row per thread, with `threadCount`.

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
| GET `…/attachments/:id?preview=1` | Reader preview (`src/lib/attachment-preview.ts` decides what qualifies; the extension is used when the type is generic). PNG/JPEG/GIF/WebP inline with their type; PDF inline as `application/pdf` with CSP `default-src 'none'; object-src 'self'; frame-ancestors 'self'`; HTML and text as `text/plain; charset=utf-8` (decoded from UTF-8, UTF-16 with BOM or Windows-1252), at most 1 MB, with `X-Preview-Kind: html\|text` and `X-Preview-Truncated: 0\|1`. Anything else → 400; infected → 403 |
| GET `…/attachments?q=` | Attachment browser (latest 200) |

## Compose
| | |
|---|---|
| POST `mailboxes/:mb/drafts` | ComposeInput `{draftId?, from, to, cc, bcc, subject, html, plainText, priority, requestReadReceipt, attachmentIds[], inReplyToMessageId?, forwardOfMessageId?, replyMode?, saveAsTemplate?}` → `{id}` |
| DELETE `…/drafts/:id` | Discard |
| POST `…/send` `{message: ComposeInput, scheduledAt?, repeat?, remindIfNoReplyAt?, sendKey?}` | → `{messageId, sendAt, undoSeconds}`. The undo window comes from preferences; `undoSeconds` is what is left of it, counted by the server (0 for scheduled mail). `sendKey` (a UUID) stops a retried request from sending twice: the repeat gets 409 `conflict` |
| GET `…/send/:id/state` | Read access. Where a just-sent message stands: `{state: waiting\|held\|sent\|draft\|gone, overdue, paused?, deferred?, serverTime}` (waiting: in the Outbox; held: left the Outbox, some deliveries pending, `paused` when outgoing mail is paused, `deferred` when a receiving server put it off) |
| GET `sending-status` | Anyone signed in: `{workerRunning, outgoingPaused, serverTime}`, whether mail can leave right now (the Outbox notices); details are in Admin console → Status |
| POST `…/send/:id/cancel` | Undo send / stop schedule → message back to Drafts (409 if already dispatched) |
| POST `…/messages/:id/recall` | Recall a sent message (send permission; within 24 h; once, 409 after). Removes unread copies in the sender's organization and returns `{ recalled, alreadyRead, kept, outside }` (mailbox / recipient addresses); also stored as `recallResult` on the Sent copy |
| GET `…/prepare/:id?mode=reply\|reply_all\|forward` | Prefilled `{from, to, cc, subject, html, inReplyToMessageId?, forwardOfMessageId?, forwardAttachmentIds[], forwardAttachments[{id, filename, sizeBytes, contentType}]}` |
| POST `…/prepare/forward-as-attachment` `{ids[1–20]}` | Forward as attachment. Each message becomes a `message/rfc822` attachment (`<subject>.eml`) holding its original source with any `Bcc:` header removed; drafts are built as they would be sent. At most 25 MB in total. → `{from, to:"", cc:"", subject, html:"", forwardOfMessageId? (one message only), forwardAttachments[]}`. Needs read access; sending needs send access as usual |
| GET `contacts/suggest?q=` | Autocomplete `[{address, name}]` |

## Automation
| | |
|---|---|
| GET/POST `mailboxes/:mb/filters` · PUT/DELETE `…/filters/:id` · POST `…/filters/reorder` `{ids}` | Body = `filterInputSchema` (`src/server/mail/rules.ts`) |
| GET/POST `…/sender-lists` `{listType: allow\|block\|trusted\|reject, value: addr \| @domain}` · DELETE `…/sender-lists/:id` | |
| GET/PUT `…/vacation` | Vacation responder document |
| GET/POST `signatures` · PUT/DELETE `signatures/:id` | `{name, html, defaultForNew[], defaultForReply[]}` (HTML sanitized) |

## Smart views and the attachments browser (`src/server/mail/smart-view-routes.ts`)
| Method & path | Body / query | Result |
|---|---|---|
| GET `mailboxes/:mb/messages?view=newsletters\|notifications` *(read)* | Same query as the other views | Received mail with that `category` (Spam, Trash, Drafts, Outbox and templates left out) |
| POST `mailboxes/:mb/messages/:id/not-category` *(write)* | — | "Not a newsletter / notification": clears the category of the message and the sender's other categorized mail, locks the sender's mail already received (`category_locked`) and remembers the sender → `{cleared, address}` (`address` null when the message has no sender: only that message is cleared) |
| GET `mailboxes/:mb/smart-view-senders` *(read)* | — | Senders kept out of both views `[{address, category (the view they were taken out of), createdAt}]` |
| DELETE `mailboxes/:mb/smart-view-senders?address=` *(write)* | — | "Sort mail from X again": their new mail is categorized again; mail already received stays as it is → `{ok}` |
| GET `mailboxes/:mb/attachment-files` *(read)* | `kind?` (image, document, pdf, spreadsheet, presentation, archive, other), `q?` (≤200, file name or sender), `sort` (date_desc · date_asc · size_desc · size_asc · name_asc · name_desc), `all?` (Spam and Trash too), `cursor?`, `limit` (1–200, default 60) | `{items[{id, filename, kind, contentType, sizeBytes, scanStatus, messageId, subject, fromAddress, …}], nextCursor}`; inline pictures left out |

## Mailbox delegation (`src/server/mail/delegation.ts`)
The owner of a personal mailbox gives colleagues access (`mailbox_access` rows with `granted_via = 'owner'`). Levels: `read` = `read` (read only) or `organize`; `send` = `none`, `on_behalf` (From: the owner, Sender: the delegate) or `as`. A send level needs `organize`. Owner-given access is paused while the owner or delegate is suspended or the organization turns delegation off.
| Method & path | Body | Result |
|---|---|---|
| GET `mailboxes/:mb/delegates` *(owner)* | — | `{allowed, delegates[{userId, name, email, active, read, send, managedByAdmin}]}` |
| POST `mailboxes/:mb/delegates` *(owner)* | `{address, read, send}` (a colleague's address) | Adds or changes; the delegate is notified |
| PATCH / DELETE `mailboxes/:mb/delegates/:uid` *(owner)* | `{read, send}` / — | Only access the owner gave; removal is immediate |
| GET `me/delegated-to-me` · DELETE `me/delegated-to-me/:mb` | — | Mailboxes delegated to me `[{mailboxId, address, ownerName, live, read, send}]` · give access back |
| GET `admin/delegations` · PUT `admin/delegations/settings` `{allowUsers}` · DELETE `admin/delegations/:mb/:uid` | | Admin (*shared* permission): every delegation in the organization, the "Users may delegate their mailbox" setting, revoke |

## AI (`src/server/mail/ai.ts`; only when the organization has an AI service set up)
| Method & path | Body | Result |
|---|---|---|
| POST `mailboxes/:mb/messages/:id/ai/translate` *(read)* | `{to?}` (a language name or code, ≤40; default the reader's language) | The message's text in that language; `cut` when a very long message was translated in part, `incomplete` when the answer stopped early |
| POST `mailboxes/:mb/messages/:id/ai/summary` · `…/ai/replies` *(read)* | — | Summary · suggested replies |
| POST `ai/write` · POST `ai/search` `{question≤500}` | | Writing help · search from a question |

## Streams polls (`src/server/apps/stream-polls.ts`)
| Method & path | Body | Result |
|---|---|---|
| POST `streams/posts/:id/poll` *(the post's author or a group moderator)* | `{question 1–300, options[2–10] (each ≤200, distinct), multiple?, closesAt? (ISO time in the future)}` | Adds the poll (one per post) |
| POST `streams/polls/:id/vote` *(group member; 30 votes a minute)* | `{optionIds[]}` (one unless `multiple`; empty takes the vote back) | Records the vote; 400 when the poll is closed |
| POST `streams/polls/:id/close` · DELETE `streams/polls/:id` *(the poll's or post's author, or a moderator)* | — | Closes · removes the poll |

## Chat (`src/server/chat/routes.ts`; people of the same organization; every conversation route checks membership)
| Method & path | Body / query | Result |
|---|---|---|
| GET `chat/summary` · GET `chat/conversations?limit=` | | Unread counts · the person's conversations |
| POST `chat/conversations` | `{userIds[1–50], name?≤80}` | Starts (or reopens) a direct or group chat |
| GET · PATCH `chat/conversations/:id` | PATCH `{name?, description?≤500, muted?, pinned?}` | Conversation · update it |
| POST `chat/conversations/:id/join` · `…/leave` · `…/read` · `…/members` `{userIds[1–500]}` | | Join a public channel · leave · mark read · add people |
| GET `chat/conversations/:id/messages?before=&limit=` (`before`: a message id, the oldest already shown; `limit` 1–100, default 50; → `{messages, nextBefore, lastReadAt}`) · POST `{body≤4000, parentId?, mentions[≤50], fileIds[≤20]}` | | Messages, newest page first · post (a reply when `parentId`) |
| PATCH `chat/messages/:id` `{body}` · DELETE `chat/messages/:id` | | Edit · delete your own message |
| GET `chat/messages/:id/thread?before=&limit=` · POST `chat/messages/:id/thread/read` | | `{root, replies, lastReadAt, nextBefore}`, the newest `limit` replies (1–100, default 50) older than reply id `before`; pass `nextBefore` back for the previous page · mark the thread read |
| POST `chat/messages/:id/reactions` | `{emoji}` | Adds the reaction, or takes it away if you had it (`chat_reactions`) |
| POST `chat/conversations/:id/uploads` (multipart `file`) · DELETE `…/uploads/:fileId` | | Uploads a file for the next message (size limit as for app files) · discards it |
| GET `chat/messages/:id/files/:fileId[?download=1]` | | A message's file (members only) |
| POST `chat/conversations/:id/typing` | `{parentId?}` | "Is typing…" to the other members (realtime only, not stored) |
| POST · DELETE `chat/messages/:id/pin` | | Pin · unpin |
| POST `chat/channels` · GET `chat/channels/browse?q=` | `{name 1–80, description?≤500, visibility public\|private, userIds[]}` | Create · find public channels |
| GET `chat/threads` · `chat/pins` · `chat/mentions` · `chat/people?q=` · `chat/search?q=` | | Lists for the chat panel |
| GET · PUT `chat/presence` `{status: available\|busy\|away\|offline}` · POST `chat/presence/heartbeat` `{active}` | | Presence |

## API tokens and webhooks (`src/server/api/tokens.ts`, `src/server/platform/webhooks.ts`)
**API tokens.** Created in Settings → API & webhooks, shown once, stored as a hash.
- **Scope.** A token acts as the person who made it, with their mailbox access. `read` tokens may only GET; `write` tokens may also change things and send mail.
- **Never allowed.** Account security (`me/password`, `me/mfa`, `me/passkeys`, `me/sessions`, `me/app-passwords`, `me/api-tokens`, recovery and push settings), `auth/*`, `admin/*`, and a mailbox's external accounts, Send-mail-as and forwarding settings. These answer 403.
- **Limits.** The organization's allowed-IP list and required account actions apply. 600 requests a minute per token (`API_TOKEN_RATE_PER_MINUTE`), then 429.

| Method & path | Body | Result |
|---|---|---|
| GET `me/api-tokens` *(session only)* | — | `[{id, name, prefix, access, expiresAt, lastUsedAt, lastUsedIp, createdAt}]` |
| POST `me/api-tokens` *(session only)* | `{name, access: read\|write, expiresInDays: 1–730 \| null}` | `{id, name, access, expiresAt, token}` (the only time the token is returned) |
| DELETE `me/api-tokens/:id` *(session only)* | — | Revokes |
| GET `webhooks` | — | `[{id, mailboxId, url, events, description, disabledAt, failures, createdAt}]` |
| POST `webhooks` | `{mailboxId, url (https), events: [message.received\|message.sent\|message.bounced], description?}` | The webhook and its `secret` (returned only now) |
| PATCH `webhooks/:id` | any of `{url, events, description, mailboxId, enabled}` | Updated webhook (`enabled: true` also resets the failure count) |
| DELETE `webhooks/:id` · POST `webhooks/:id/secret` (→ `{secret}`) · POST `webhooks/:id/test` (→ `{ok, status, error?}`) · GET `webhooks/:id/deliveries` (last 30) | | |

**Webhook requests.** `POST` with JSON `{id, event, createdAt, mailboxId, data}` and these headers:
- `X-Relaymail-Event` and `X-Relaymail-Delivery` (the same as `id`; deduplicate retries on it).
- `X-Relaymail-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Reject old timestamps to stop replays.
- `User-Agent: Bishnoi-Webhooks/1.0`.

**Names after the rename to Bishnoi.** Outbound requests identify as `Bishnoi-Webhooks/1.0` (webhooks), `Bishnoi-BIMI/1` (fetching BIMI logos), `Bishnoi-Unsubscribe/1` (one-click List-Unsubscribe) and `Bishnoi MTA-STS` (MTA-STS policy fetches); allow-lists that matched the old `Relaymail` user agents need updating. Headers named `X-Relaymail-*` (the webhook headers above, and those added to mail) keep their old names, since receivers and filters already check for them; the Basic auth realm also stays `Relaymail`, so mail apps and browsers keep their saved passwords.

`data` per event:
- **message.received** carries `{messageId, messageIdHeader, conversationId, subject, from {name, address}, to, cc, snippet, folder {kind, name}, hasAttachments, spam, receivedAt, authentication {spf, dkim, dmarc}}`.
- **message.sent** carries the same fields plus `bcc`.
- **message.bounced** carries `{subject, from, messageIdHeader, failures [{recipient, response}]}`.
- **ping** is sent by "Send test".

Payloads hold metadata only; fetch the content with `GET mailboxes/:mb/messages/:id` and a token. Delivery and retries:
- **Success** is any 2xx. Anything else, or no answer within 10 s, is retried with exponential backoff, 8 attempts in all.
- **Turned off** after 20 deliveries in a row fail for good; the owner gets a notification.
- **Addresses** must be `https://` and resolve to public addresses (checked again when connecting). `WEBHOOK_ALLOW_PRIVATE_HOSTS=true` lifts this for development.

## Push notifications (`src/server/platform/web-push.ts`)
| Method & path | Body | Result |
|---|---|---|
| GET `me/push` | — | `{publicKey (VAPID, base64url), devices [{id, device, endpoint, createdAt, lastSuccessAt}]}` |
| POST `me/push/subscriptions` | `PushSubscription.toJSON()` (`{endpoint, keys {p256dh, auth}}`) | Registers this browser. Only the browsers' push services are accepted (FCM, Mozilla, Apple, Windows; `PUSH_ALLOWED_HOSTS` adds more) |
| POST `me/push/remove` | `{id}` or `{endpoint}` | Stops pushes to that device |
| POST `me/push/test` | — | `{sent}` |

## Real-time
`GET /api/events` is a Server-Sent Events stream.
- Events: `mail.new`, `mail.changed`, `folders.changed`, each with an `id` for dedupe.
- Payloads carry ids and minimal metadata only; refetch through the endpoints above.
- The server pings every 25 s and sets `retry: 3000`.
