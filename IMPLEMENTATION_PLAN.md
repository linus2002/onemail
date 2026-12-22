# Implementation Plan

Phases follow the master brief. A feature counts as complete only when it meets the Definition of Done: UI, backend, persistence, permissions, validation, error/loading/empty states, real-time where relevant, automated tests, verified reference behaviour, and docs. Current status per feature: FEATURE_PARITY_MATRIX.md. Live checkpoint: PROGRESS.md.

| Phase | Scope | State |
|---|---|---|
| 1 Discovery | Public-docs audit; parity matrix with sources and 🔍 markers | ✅ Done (re-audit when building each module) |
| 2 Architecture | ARCHITECTURE.md, schema, API contract, security model, mail infrastructure plan | ✅ Done |
| 3 Core infrastructure | Auth, org/tenancy, DB, authz, ingest, delivery, jobs, storage, real-time | ✅ Done; remaining: password reset, email verification, invites |
| 4 Mail workspace | Navigation, list, reader, composer, attachments, search, folders, tags | 🟡 Built and tested server-side; browser QA + E2E pending |
| 5 Advanced mail | Filters ✅, scheduling ✅, snooze ✅, templates 🟡, signatures ✅, forwarding 🟡, external accounts ⬜, shared mailboxes ✅ | 🟡 |
| 6 Productivity | Contacts, Calendar (RFC 5545 recurrence, ICS), Tasks, Notes, Bookmarks, Streams | ⬜ |
| 7 Administration | Domains + DNS verification + DKIM, users, groups/distribution lists, aliases, policies, spam control, reports, audit viewer, retention, migration | ⬜ |
| 8 Verification | Unit ✅, integration ✅, live smoke ✅; E2E (Playwright), security review, load test (100k-message mailbox), accessibility audit | 🟡 |
| 9 Production readiness | DEPLOYMENT.md written; monitoring, backups, S3 storage, secrets management to implement | 🟡 |

## Next module designs (short)

**Admin: Domains.**
- Endpoints `POST /admin/domains`, `POST /admin/domains/:id/verify`. Verify checks the TXT record `bishnoi-verify=…` (domains added before the rename keep `relaymail-verify=…`) via `dns.resolveTxt`. Then generate a 2048-bit RSA DKIM key (`crypto.generateKeyPairSync`) and display the record values:
  - MX → `SMTP_HOSTNAME`
  - SPF `v=spf1 mx include:<relay> -all`
  - DKIM `rm1._domainkey`
  - DMARC `_dmarc`
- Rule to enforce later: inbound should accept unverified domains only when `ALLOW_UNVERIFIED_DOMAINS=true` (dev). Today `resolveRecipient` accepts any registered domain; tighten it when domain verification ships.

**IMAP sync.**
- A worker job `imap.sync` per external account every N minutes, with an IDLE loop for active accounts.
- Fetch `UID > lastUid` per folder, then `ingestRaw(raw, …, { importToFolderId })`.
- On UIDVALIDITY change, run a full resync with Message-ID dedupe.

**Calendar.** Tables `calendars`, `events` (with RRULE text and exceptions), `event_attendees`, plus a recurrence expansion engine (pure, unit-tested against RFC 5545 examples). iTIP REQUEST/REPLY goes through the existing mail pipeline (text/calendar parts).
