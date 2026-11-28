# Relaymail

A multi-tenant business email platform: real SMTP in and out, a compact three-pane mail workspace, filters, and (on the roadmap) productivity apps and an admin console. Built with Next.js (App Router), TypeScript and PostgreSQL. It is a clean-room implementation that targets functional parity with Zoho Mail's documented behaviour; it uses no Zoho code, assets or branding.

**Status:**
- The core mail platform works end to end and is tested.
- The browser UI builds but has not been QA'd in a real browser yet.
- Admin console, IMAP sync, contacts UI, calendar, tasks, notes and streams have not been started.

See **PROGRESS.md** (checkpoint) and **FEATURE_PARITY_MATRIX.md** (per-feature status).

## Quick start
```bash
npm install
cp .env.example .env    # then set APP_ENCRYPTION_KEY
npm run db:dev          # embedded PostgreSQL on :54329 (leave running)
npm run db:migrate
npm run dev             # http://localhost:3000 → Create an account
npm run worker          # sends mail, snooze, vacation, retries
npm run smtp            # inbound SMTP on :2525
```
Mail between accounts on the same server works immediately. To test inbound SMTP locally, send to `<you>@<your domain>` via `127.0.0.1:2525`. Real external mail needs DNS and an outbound relay; see EMAIL_INFRASTRUCTURE.md.

## Documentation
ARCHITECTURE · DATABASE_SCHEMA · API_DOCUMENTATION · EMAIL_INFRASTRUCTURE · SECURITY · DEPLOYMENT · TESTING · IMPLEMENTATION_PLAN · FEATURE_PARITY_MATRIX · PROGRESS

## Layout
```
src/app/            Next.js routes (pages + /api catch-all + /api/events SSE)
src/client/         React workspace (mail list, reader, composer, settings)
src/server/         Domain code shared by web and services
  auth/ org/ mail/ settings/ platform/ jobs/ api/ db/
services/worker     Background job worker
services/smtp-inbound  MX server
drizzle/            SQL migrations
tests/              Unit + integration tests
```
