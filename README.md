# Bishnoi

A multi-tenant business email platform: real SMTP in and out, a compact three-pane mail workspace, productivity apps (calendar, contacts, tasks, notes, Streams) and an admin console. Built with Next.js (App Router), TypeScript and PostgreSQL. It is a clean-room implementation that targets functional parity with Zoho Mail's documented behaviour; it uses no Zoho code, assets or branding.

**Status:**
- Mail end to end: SMTP in and out (DKIM, SPF/DKIM/DMARC/ARC checks, MTA-STS, DANE), threading, search, filters and Sieve, spam, quarantine, S/MIME, OpenPGP, confidential mail, large files, undo/scheduled send, offline mode, AI help.
- Apps: contacts, calendar (sharing, rooms, booking pages, invitations), tasks, notes (sticky notes can be placed anywhere on the screen), bookmarks and Streams.
- Chat panel (opened below the sticky notes button): People, Chats, Channels, Threads and My Pins.
- Writing: "@" picks colleagues in To/Cc/Bcc and mentions them in the message; a signature designer (layout, logo, brand colours) for personal signatures and organization templates. Settings → Folders sets new-mail notifications and conversation view per folder.
- Admin console: users and directory sync (LDAP, SCIM), groups and aliases, shared mailboxes, roles, policies (security, spam, DLP, retention), SSO (SAML), migration and import, eDiscovery, journaling, reports and backups.
- Mail apps and devices: IMAP, POP3, SMTP submission and ManageSieve (`services/mail-access`), JMAP, Exchange ActiveSync, and CalDAV/CardDAV (`services/dav`).
- Interface in English, Spanish, French, German, Portuguese and Filipino.
- Over 900 automated tests (see TESTING.md). There are no browser (end-to-end) tests yet, and the system has not had an outside security review.

See **PROGRESS.md** (checkpoint) and **FEATURE_PARITY_MATRIX.md** (per-feature status).

## Quick start
```bash
npm install
cp .env.example .env    # then set APP_ENCRYPTION_KEY
npm run db:dev          # embedded PostgreSQL on :54329 (leave running)
npm run db:migrate
npm run dev             # http://localhost:3000 → Create an account
npm run worker          # REQUIRED to send: delivers the Outbox, retries, snooze, vacation, imports, backups
npm run smtp            # inbound SMTP on :2525
npm run mail-access     # IMAP :143, POP3 :110, submission :587, ManageSieve :4190 (optional)
npm run dav             # CalDAV / CardDAV on :5232 (optional)
```
**Sending needs the worker.** `npm run dev` only serves the web app: without `npm run worker` in a second terminal, mail you send waits in the Outbox (the Outbox shows a notice, and Admin console → Status says the worker isn't running). Run both whenever you test sending.

With the worker running, mail between accounts on the same server works immediately. To test inbound SMTP locally, send to `<you>@<your domain>` via `127.0.0.1:2525`. Real external mail needs DNS and an outbound relay; see EMAIL_INFRASTRUCTURE.md.

`npm run check` runs lint, typecheck and the tests.

**Demo mail.** `npm run db:seed` fills a demo organization with sample work mail (15 messages per person, with attachments), sent through the app's own pipeline. It reads `.env` when there is one. It needs the organization first:
1. Sign up an organization with the domain `demo.test` and the address `admin@demo.test`.
2. In Admin console → Users, add people whose addresses are in `scripts/seed-demo-mail/content.ts` (`ROLES`), such as `nicka.masusi@demo.test` or `esther.chiong@demo.test`. Others are ignored; the more you add, the more varied the mail.
3. Run `npm run db:seed`. Running it again skips messages a person already has.

## Documentation
ARCHITECTURE · DATABASE_SCHEMA · API_DOCUMENTATION · EMAIL_INFRASTRUCTURE · SECURITY · DEPLOYMENT · TESTING · IMPLEMENTATION_PLAN · FEATURE_PARITY_MATRIX · PROGRESS

To run it with Docker or on Coolify (one image, `docker-compose.yml` with every service and PostgreSQL), see DEPLOYMENT.md → "Docker and Coolify".

## Layout
```
src/app/              Next.js routes: pages, /api catch-all, /api/events (SSE), JMAP, ActiveSync
src/client/           React workspace: mail/, apps/ (calendar, contacts, tasks, notes, …), admin/, i18n/
src/server/           Domain code shared by web and services
  access/             IMAP, POP3, submission, ManageSieve, JMAP, ActiveSync
  admin/ directory/ sso/ org/ reports/   admin console, LDAP/SCIM, SAML, organizations, reports
  api/ auth/ security/ settings/         HTTP router and tokens, sign-in and MFA, crypto, preferences
  apps/ dav/          calendar, contacts, tasks, notes, Streams; CalDAV/CardDAV
  mail/ migration/    ingest, delivery, compose, filters, spam, crypto mail, imports
  db/ jobs/ platform/ schema, job handlers, jobs/storage/realtime/DNS/HTTP plumbing
services/worker       background job worker
services/smtp-inbound MX server
services/mail-access  IMAP, POP3, SMTP submission and ManageSieve for mail apps
services/dav          CalDAV / CardDAV server
drizzle/              SQL migrations
tests/                unit and integration tests
```
