# Testing

| Layer | Command | What it covers |
|---|---|---|
| Types | `npm run typecheck` | Strict TS across app, services, tests |
| Unit | `npm test` (`tests/engines.test.ts`) | Rules engine semantics; search parser; threading; HTML sanitization (XSS, remote images, cid); address parsing / header injection; spam scoring and lists; priority headers; scrypt; AES-GCM tamper detection; RFC 4226/6238 TOTP vectors; job backoff |
| Integration | `npm test` (`tests/mail-flow.test.ts`) | Real Postgres (`relaymail_test`) and the real ingest/send/worker handlers |

**What the integration suite exercises.**
- Login, throttling, TOTP flow and tenant isolation.
- Local send/receive and reply threading on both sides.
- Undo send, send-as enforcement and header injection.
- Filters (move + tag + history) and operator search.
- Trash/undo, spam blocklisting and not-spam, archive, and snooze with its return job.
- MIME parse, sanitize, attachments, Message-ID dedupe, and DMARC failure → Spam.
- Remote delivery (Bcc envelope-only) and 550 → bounce DSN.
- Vacation once-per-sender.

**Integration setup.**
- `drainJobs()` in `tests/helpers.ts` stands in for the worker deterministically.
- Remote SMTP uses an injected `Transport`; this is the only substitute in the suite.
- Prerequisite: `npm run db:dev` running and the test DB migrated:
  `DATABASE_URL=postgres://relaymail:relaymail@127.0.0.1:54329/relaymail_test npm run db:migrate`.

**Live smoke.** Start `next start`, `npm run worker` and `npm run smtp`, then run a script that drives HTTP + SMTP + SSE end to end (session 1 used a scratch script; promote it into `scripts/smoke.ts`).

**Pending.**
- Playwright E2E for the browser UI. The UI has not been click-tested yet; this is the top priority.
- axe accessibility checks.
- A load test seeding 100k messages in one mailbox to verify list, search and count latency.
- Security tests: an XSS corpus against the sanitizer, and authz fuzzing of every mailbox route with a foreign mailbox id.

Results at the last checkpoint: 37/37 tests passing; 15/15 live smoke checks passing.
