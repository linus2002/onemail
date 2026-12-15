# Deployment

## Topology
- **web.** `npm run build && npm run start`, one or more instances behind a TLS-terminating proxy. Each instance needs a long-lived DB connection for LISTEN, so use a Node server, not edge or serverless. Set `X-Accel-Buffering: no` (or the proxy equivalent) for `/api/events`.
- **worker.** `npm run worker`, N ≥ 1 replicas. `WORKER_CONCURRENCY` defaults to 8.
- **mail-access.** `npm run mail-access`: IMAP, POP3 and SMTP submission for mail apps. Open 993, 995, 587 and 465 (143 and 110 if you want STARTTLS on the plain ports). Set `MAIL_TLS_KEY`/`MAIL_TLS_CERT` and `MAIL_CLIENT_HOST` (the hostname people type in their mail app). Stateless, so run several replicas behind a TCP load balancer.
- **dav.** `npm run dav`: CalDAV and CardDAV for calendar and contacts apps, on `DAV_PORT` (default 5232; `DAV_HOST` defaults to 0.0.0.0). Put it behind the HTTPS proxy and set `DAV_PUBLIC_URL` to its public address (for example `https://dav.example.com/dav/`), or give it `DAV_TLS_KEY`/`DAV_TLS_CERT` (falling back to `MAIL_TLS_KEY`/`MAIL_TLS_CERT`). Apps send the password with every request, so production needs one of the two. Stateless, so run several replicas.
- **smtp-inbound.** `npm run smtp` on a host with public port 25 (map 25 → `SMTP_INBOUND_PORT` or run as 25 with `CAP_NET_BIND_SERVICE`). Needs TLS certificates for STARTTLS.
- **PostgreSQL 15+** with the `citext` extension. Use a managed service with PITR backups.
- **Blob storage.** Today a local directory (`STORAGE_LOCAL_DIR`) that every web/worker/smtp instance can reach, e.g. a shared volume. An S3 adapter for the `BlobStore` interface is pending.

## Steps
1. Copy `.env.example` to `.env` (or your secret manager) and set the values. `APP_ENCRYPTION_KEY` is required in production; keep it backed up, because losing it makes encrypted secrets unrecoverable. See **Production settings** below.
2. Run `npm ci && npm run build`.
3. Run `DATABASE_URL=… npm run db:migrate` (safe to re-run; run it before starting the new version).
4. Start web, worker, smtp, mail-access and dav under a supervisor (systemd, PM2 or Kubernetes Deployments) with restart-on-failure.
5. Configure DNS per EMAIL_INFRASTRUCTURE.md, and set `OUTBOUND_MODE` plus the relay credentials.

## Production settings
- **`NODE_ENV=production`** on every process (web, worker, smtp, mail-access, dav). Without it the development defaults apply: a built-in, public encryption key when `APP_ENCRYPTION_KEY` is unset (a warning is logged when `NODE_ENV` is unset), open sign-up, and mail-app passwords over plaintext when `MAIL_ALLOW_PLAINTEXT=true`.
- **`APP_ORIGIN`**: the public `https://` address of the web app. In production the web app refuses to start when it is unset or points at localhost. The environment is checked when the server starts (`src/instrumentation.ts`), so a missing `DATABASE_URL` stops it there instead of on the first request.
- **`ALLOW_PUBLIC_SIGNUP`** (default `false` in production, `true` elsewhere). With open sign-up anyone can create an organization for any domain. Sign-ups are limited to 5 per client address per hour either way. Either way, mail to outside addresses is refused until the organization verifies the sending domain (Admin console → Domains); mail inside the organization works before that.
- **`TRUST_PROXY`**: how many reverse proxies in front of the web app append the client address to `X-Forwarded-For` (usually `1`). The default `0` ignores the header, since clients can forge it. Next.js route handlers don't expose the socket address, so with `0` every client address is unknown. The allowed-IP list then blocks everyone in organizations that use it, and the per-address sign-in, sign-up and reset limits treat all clients as one. Make sure the proxy overwrites or appends the header rather than passing on the client's.
- **`MAIL_ALLOW_PLAINTEXT`** must stay `false` in production: the mail-access service refuses to start with it.
- Sign-in throttling (web and mail apps counted separately, per 15 minutes): 8 failures per address from one client address, 50 per address from anywhere, 30 per client address across all addresses.

## Operations
- **Logs** go to stdout/stderr (`[worker]`, `[smtp]`, `[api]` prefixes); ship them with your log agent.
- **Monitoring** (pending: metrics endpoint). Meanwhile, alert on these SQL checks:
  - `select count(*) from jobs where status='failed' and finished_at > now()-interval '1 hour'`
  - deferred deliveries older than 1 h
  - an MX TCP probe
- **Backups:** Postgres PITR plus blob storage snapshots. Restore the DB and blobs to the same point in time; blobs are immutable and content-addressed, so a newer blob set is safe.
- **Housekeeping:** the hourly `maintenance` job purges Trash older than 30 days, finished jobs older than 7 days, and expired sessions.

## Backups
- **Mailbox backups (built in).** The worker backs up every mailbox nightly into `BACKUP_DIR` (`src/server/admin/backups.ts`): message files are copied once, plus a snapshot per mailbox of its folders, flags, contacts and calendars. Everything is encrypted with a key derived from `APP_ENCRYPTION_KEY`, kept `BACKUP_KEEP_DAYS` (30). Admins restore missing mail, contacts and events, and bring back deleted people, in Admin console → Backups.
- **Keep the key.** Store a copy of `APP_ENCRYPTION_KEY` apart from the server; without it the backups (and stored secrets) can't be read.
- **Whole-server recovery.** Mailbox backups don't replace a database backup. Also run `pg_dump` (or your provider's PostgreSQL backups with point-in-time recovery) and copy `STORAGE_LOCAL_DIR`, ideally to another site. Restore order: database, then storage, then start the services.
