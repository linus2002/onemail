# Architecture

```
            ┌──────────────── browser ────────────────┐
            │ React workspace (src/client) ── SSE ◄─┐ │
            └───────┬─────────── JSON /api ─────────┼─┘
                    ▼                                │
   ┌──────────── Next.js web (src/app) ──────────────┴───┐
   │ /api/[...path] → typed router (src/server/api)      │
   │ /api/events    → SSE fan-out of Postgres NOTIFY     │
   └───────┬─────────────────────────────────────────────┘
           │ services (src/server/*): auth, authz, mail, settings, platform
           ▼
   ┌──────────────── PostgreSQL ────────────────┐      ┌─────────── blob store ─────────┐
   │ tenants, mail, rules, jobs, audit, FTS     │      │ sha256 content-addressed files │
   │ LISTEN/NOTIFY: rm_events, rm_jobs          │      │ (raw .eml + attachments)       │
   └──────▲──────────────────────▲──────────────┘      └───────────────▲────────────────┘
          │                      │                                     │
 ┌────────┴────────┐   ┌─────────┴──────────┐                          │
 │ services/worker │   │ services/smtp-     │── ingest pipeline ───────┘
 │ job engine      │   │ inbound (MX :25)   │
 │ send/deliver/   │   └────────────────────┘
 │ snooze/vacation │── SMTP out (relay or direct-to-MX, DKIM) ──► Internet
 └─────────────────┘
```

**Why three processes.** Next.js request handlers cannot host a mail server. They are short-lived, may be serverless, and can't hold port 25. The SMTP listener and the job worker run as separate long-lived Node processes. They share the domain code in `src/server`, so business logic exists once.

## Technology decisions

| Concern | Choice | Reason |
|---|---|---|
| Framework | Next.js 16 App Router, React 19, TypeScript (strict, `noUncheckedIndexedAccess`) | Mandated stack |
| TypeScript version | **6.0.3, not 7.x** | TS 7 is the native (Go) compiler. Next's build-time type check relies on the JS compiler API. Revisit when Next supports TS 7 |
| Database | PostgreSQL 15+ via Drizzle ORM + `pg` | Relational integrity, transactions, full-text search (GIN), LISTEN/NOTIFY, and SKIP LOCKED queues, all without extra infrastructure |
| Local DB | `embedded-postgres` (real Postgres binaries) | No Docker on the dev machine; same engine as production |
| Queue | Own job engine on Postgres (`jobs` table, SKIP LOCKED, backoff, dedupe keys, NOTIFY wake-up) | Jobs enqueue transactionally with the business write, so we never get "sent but not queued". Swap for Redis/BullMQ only if throughput requires it |
| Real-time | Postgres NOTIFY → one LISTEN connection per web instance → SSE | Works across processes and instances. Events carry ids only, and clients refetch through authorized APIs |
| Search | Postgres generated `tsvector` (weights: subject, sender, body) + GIN | Correct, transactional and tenant-scoped. Move to OpenSearch/Meilisearch behind the same query parser if mailbox sizes demand it |
| MIME | `mailparser` (parse), nodemailer `MailComposer` (build) | Battle-tested RFC 5322/2045 handling |
| SMTP in / out | `smtp-server` / `nodemailer` | Same maintainer ecosystem; supports STARTTLS and DKIM signing |
| Email authentication | `mailauth` | Real SPF, DKIM, DMARC and ARC verification |
| HTML safety | `sanitize-html` on ingest and save, plus a sandboxed iframe (no scripts) with CSP on render | Defence in depth |
| Validation | `zod` at every API boundary and for stored JSON (filters, preferences) | One schema gives types and runtime checks |
| Passwords / TOTP / secrets | Node `crypto` (scrypt, HMAC-SHA1 TOTP, AES-256-GCM) | No extra dependencies; standard primitives |

## Engines (module map)

| # | Engine | Location | Notes |
|---|---|---|---|
| 1 | Email processing | `src/server/mail/ingest.ts` | One pipeline for SMTP, local delivery and (future) IMAP import |
| 2 | Delivery | `src/server/mail/delivery.ts` | `Transport` interface; relay or direct-MX; bounce DSN |
| 3 | Mailbox sync | — | Planned: `src/server/mail/imap-sync.ts` using `imapflow` → `ingestRaw(importToFolderId)` |
| 4 | Threading | `src/server/mail/threading.ts` + `findConversation` in ingest | References/In-Reply-To first; optional subject grouping |
| 5 | Search | `src/server/mail/search-query.ts` (parser) + `searchConditions` | One query language for the search box and advanced search |
| 6 | Rules | `src/server/mail/rules.ts` | Pure evaluator → plan; the caller applies it transactionally |
| 7 | Spam | `src/server/mail/spam.ts` | `Classifier` interface; heuristic default; rspamd adapter planned |
| 8 | Notifications | SSE + browser Notification API; `notifications` table | In-app centre pending |
| 9 | Attachments | `src/server/platform/storage.ts` + attachment routes | Content-addressed dedup; `BlobStore` interface for S3 |
| 10 | Scheduling | job engine `run_at` (undo send, schedule send, snooze, delete-after) | |
| 11–13 | Contacts / calendar / collaboration | Contacts tables only | Not started |
| 14 | Authorization | `src/server/auth/authz.ts` | `requireMailbox(user, mailbox, capability)`; `requireOrgRole` |
| 15 | Multi-tenant org | `src/server/org/provisioning.ts` | |
| 16 | Audit | `src/server/platform/audit.ts` | |
| 17 | Retention | `purgeOldTrash` + `maintenance` job | Org policies pending |
| 18 | Migration | — | Planned on the IMAP sync engine |
| 19 | Real-time | `src/server/platform/realtime.ts`, `src/app/api/events` | |
| 20 | Jobs | `src/server/platform/jobs.ts`, `src/server/jobs/handlers.ts`, `services/worker` | At-least-once; handlers are idempotent |

## Request flow (example: send)

1. The composer calls `POST /api/mailboxes/:mb/send`.
2. The router checks Origin, then the session, then `requireMailbox(..., "send")`, then zod.
3. `sendMessage` validates recipients and the From address, saves the draft, and applies outgoing filters. It then moves the message to Outbox and enqueues `mail.send` at `now + undo seconds`. All of this happens in one transaction.
4. Within that window the user can Undo. `cancelSend` atomically claims the pending job and returns the message to Drafts.
5. The worker runs `mail.send`. It builds the MIME, stores the raw blob, and files the message in Sent (or the filter's folder) with a conversation. Local recipients get `ingestRaw`; remote ones get `deliveries` rows and a `mail.deliver` job.
6. `mail.deliver` sends over SMTP with DKIM. 4xx responses retry with backoff; 5xx responses produce a bounce DSN into the sender's Inbox.
7. Each step publishes NOTIFY. SSE pushes the event to every open tab of every authorized user, and clients refetch.

## Client structure

`src/client/mail/MailApp.tsx` holds workspace state: mailbox, view, list, selection, tabs, SSE and shortcuts. The other client components are:
- `MessageList`: virtualized, keyset-paginated.
- `Reader`: conversation view with a sandboxed body.
- `Composer`.
- `Settings`.

The UI holds no business logic beyond presentation and optimistic list updates. The server's response and the SSE refetch are authoritative.
