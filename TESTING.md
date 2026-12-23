# Testing

| Layer | Command | What it covers |
|---|---|---|
| Lint | `npm run lint` | ESLint (Next core-web-vitals + TypeScript) |
| Types | `npm run typecheck` | Strict TS across app, services and tests |
| Tests | `npm test` | About 160 files and over 900 tests in `tests/` (Vitest, Node environment) |
| All of the above | `npm run check` | What CI runs (`.github/workflows/ci.yml`) |

**What the tests cover.** Most files are integration tests against a real PostgreSQL database (`relaymail_test`) using the real ingest, send and job handlers. A smaller set are pure unit tests that need no database (i18n catalogs, parsers, recurrence, crypto, the SSRF guard in `safe-http.test.ts` and similar). Areas covered include:
- Sign-in, throttling, two-factor (TOTP, passkeys, recovery codes), sessions, SAML (including single logout), API tokens and tenant isolation.
- Mail: send and receive, threading, undo and scheduled send, filters and Sieve, search, spam and DMARC, ARC, S/MIME, OpenPGP, confidential mail, large files, forwarding, imports (mbox, PST, IMAP/POP3 accounts, migration).
- Apps: calendar (recurrence, sharing, rooms, booking pages, invitations), contacts, tasks, notes, Streams.
- Admin: directory sync, groups, roles, policies, retention, reports, eDiscovery, backups.
- Protocols: IMAP, POP3, submission, ManageSieve, JMAP, Exchange ActiveSync, CalDAV/CardDAV.

**Running the database tests.**
- `drainJobs()` in `tests/helpers.ts` stands in for the worker deterministically. Remote SMTP uses an injected `Transport`.
- Testing by hand in the browser is different: sending only happens while `npm run worker` runs next to `npm run dev`. Without it, sent mail waits in the Outbox.
- Start the database and leave it running: `npm run db:dev` (it creates `relaymail` and `relaymail_test` on port 54329).
- Migrate the test database once, and again after new migrations:
  `DATABASE_URL=postgres://relaymail:relaymail@127.0.0.1:54329/relaymail_test npm run db:migrate`.
- `TEST_DATABASE_URL` points the tests at another database (CI uses a Postgres service container).
- Without a running database, every database-backed file fails with `ECONNREFUSED 127.0.0.1:54329`; only the pure unit tests pass.
- On Windows, run the tests from a path that starts with an uppercase drive letter (`C:\...`); a lowercase `c:\` can make Vitest report "failed to find the runner".

**Pending.**
- No tests for the browser UI: there is no jsdom/testing-library setup and no Playwright end-to-end suite. The React code in `src/client` is covered only by typecheck and lint.
- axe accessibility checks.
- A load test seeding 100k messages in one mailbox to verify list, search and count latency.
- An XSS corpus against the sanitizer, and authorization fuzzing of every mailbox route with a foreign mailbox id.
- The service entry points (`services/*/index.ts`) are not tested directly.
