# Deployment

## Topology
- **web.** `npm run build && npm run start`, one or more instances behind a TLS-terminating proxy. Each instance needs a long-lived DB connection for LISTEN, so use a Node server, not edge or serverless. Set `X-Accel-Buffering: no` (or the proxy equivalent) for `/api/events`.
- **worker.** `npm run worker`, N ≥ 1 replicas. `WORKER_CONCURRENCY` defaults to 8.
- **mail-access.** `npm run mail-access`: IMAP, POP3 and SMTP submission for mail apps. Open 993, 995, 587 and 465 (143 and 110 if you want STARTTLS on the plain ports). Set `MAIL_TLS_KEY`/`MAIL_TLS_CERT` and `MAIL_CLIENT_HOST` (the hostname people type in their mail app). Stateless, so run several replicas behind a TCP load balancer.
- **smtp-inbound.** `npm run smtp` on a host with public port 25 (map 25 → `SMTP_INBOUND_PORT` or run as 25 with `CAP_NET_BIND_SERVICE`). Needs TLS certificates for STARTTLS.
- **PostgreSQL 15+** with the `citext` extension. Use a managed service with PITR backups.
- **Blob storage.** Today a local directory (`STORAGE_LOCAL_DIR`) that every web/worker/smtp instance can reach, e.g. a shared volume. An S3 adapter for the `BlobStore` interface is pending.

## Steps
1. Copy `.env.example` to `.env` (or your secret manager) and set the values. `APP_ENCRYPTION_KEY` is required in production; keep it backed up, because losing it makes encrypted secrets unrecoverable.
2. Run `npm ci && npm run build`.
3. Run `DATABASE_URL=… npm run db:migrate` (safe to re-run; run it before starting the new version).
4. Start web, worker and smtp under a supervisor (systemd, PM2 or Kubernetes Deployments) with restart-on-failure.
5. Configure DNS per EMAIL_INFRASTRUCTURE.md, and set `OUTBOUND_MODE` plus the relay credentials.

## Operations
- **Logs** go to stdout/stderr (`[worker]`, `[smtp]`, `[api]` prefixes); ship them with your log agent.
- **Monitoring** (pending: metrics endpoint). Meanwhile, alert on these SQL checks:
  - `select count(*) from jobs where status='failed' and finished_at > now()-interval '1 hour'`
  - deferred deliveries older than 1 h
  - an MX TCP probe
- **Backups:** Postgres PITR plus blob storage snapshots. Restore the DB and blobs to the same point in time; blobs are immutable and content-addressed, so a newer blob set is safe.
- **Housekeeping:** the hourly `maintenance` job purges Trash older than 30 days, finished jobs older than 7 days, and expired sessions.
