# Deployment

## Topology
- **web.** `npm run build && npm run start`, one or more instances behind a TLS-terminating proxy. Each instance needs a long-lived DB connection for LISTEN, so use a Node server, not edge or serverless. Set `X-Accel-Buffering: no` (or the proxy equivalent) for `/api/events`.
- **worker.** `npm run worker`, N ≥ 1 replicas. `WORKER_CONCURRENCY` defaults to 8. Required: it is what sends mail. With no worker running, sent mail waits in the Outbox (people see a notice there; Admin console → Status shows the worker as stopped), so supervise it like the web app.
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

## Docker and Coolify
One image (`Dockerfile`) runs every process; its first argument picks the role: `web` (applies migrations, then serves on 3000), `worker`, `smtp`, `mail-access`, `dav`, `migrate`, or `create-org` (see below). `docker-compose.yml` runs all of them with PostgreSQL 17, named volumes for stored files (`storage`) and backups (`backups`), and a read-only bind mount of the host's TLS directory (`CERTS_DIR`). The image runs without root (uid 1000), so the mail services listen on high ports inside the container and the compose file maps the standard ones (25 → 2525, 993 → 1993, 587 → 1587, ...). The web role answers `GET /api/health` (200 when the database answers, 503 otherwise).

> **Mail apps can't connect until you add a TLS certificate.** Without one, mail-access doesn't listen on 993, 995 or 465, offers no STARTTLS, and production refuses passwords sent in the clear, while automatic setup (autoconfig / autodiscover) still points Outlook, Apple Mail, Thunderbird and phones at those ports. The web app and calendars and contacts (behind Coolify's HTTPS) work without it. Port 25 still receives mail without it, but not from senders that require TLS (see below). mail-access logs an `ERROR` at start-up while it has no certificate. See **TLS certificates** below.

**In Coolify**
1. New resource → your Git repository → build pack **Docker Compose**, file `docker-compose.yml`.
2. Domains: **web** `https://mail.example.com:3000`; **dav** `https://dav.example.com:5232` (the `:port` tells Coolify's proxy which container port to use; it issues the HTTPS certificates).
3. Environment variables (Coolify fills in `SERVICE_USER_POSTGRES` and `SERVICE_PASSWORD_POSTGRES` itself):
   - `APP_ORIGIN=https://mail.example.com` (required)
   - `APP_ENCRYPTION_KEY` (required): run `openssl rand -base64 32` once and keep a copy outside the server. Without it, stored secrets (DKIM keys, connected accounts, two-step sign-in) can't be decrypted.
   - `SMTP_HOSTNAME=mx.example.com`, `MAIL_CLIENT_HOST=mail.example.com`, `DAV_PUBLIC_URL=https://dav.example.com/dav/` (read at run time: `/.well-known/caldav` and `/.well-known/carddav` on the web domain redirect there).
   - Sending: `SMTP_RELAY_HOST`, `SMTP_RELAY_PORT`, `SMTP_RELAY_USER`, `SMTP_RELAY_PASS` (or `OUTBOUND_MODE=direct` on a server allowed to send on port 25).
   - `TRUST_PROXY`: `1` (the default) when Coolify's Traefik is the only proxy; `2` when Cloudflare's proxy (orange cloud) sits in front of Traefik. It applies to web and dav.
   - Optional: anything under **Production settings**, **Tuning** and **Integrations** (AI, ClamAV, Spamhaus DQS, Safe Browsing, TLS-RPT, backups, ...). Only variables listed in the compose file reach the containers: they're all in its `x-common-env` block (plus a few per service), and an empty value means the built-in default. To use a new one, add it there.
   - If you set the database password yourself rather than letting Coolify generate it, it must not contain `@ : / # ? %`, because it is placed in `DATABASE_URL` as written. With plain Docker (no Coolify) set `SERVICE_PASSWORD_POSTGRES` in `.env`: `docker compose up` refuses to start without it.
   - `IMAGE_TAG` (optional): the tag of the locally built image; see **One image, built once** below.
4. Open ports 25, 465, 587, 993 and 995 in your cloud provider's firewall. Many providers block port 25 until you ask. **Published ports bypass ufw / firewalld** (Docker writes its own iptables rules), so a port in the compose file is open whatever the host firewall says. That's why plain IMAP 143, POP3 110 and ManageSieve 4190 are commented out in `docker-compose.yml`: uncomment them only if you want them public.
5. Deploy. The first start applies all migrations.
6. Create the first organization. Public sign-up is off in production, so run this once (in Coolify, from the web container's **Terminal** run `ORG_NAME=… ORG_DOMAIN=… ADMIN_PASSWORD=… node_modules/.bin/tsx scripts/create-org.ts`; on the server, `docker compose run`):
   ```sh
   docker compose run --rm -e ORG_NAME="Example Ltd" -e ORG_DOMAIN=example.com -e ADMIN_PASSWORD='…' web create-org
   ```
   To keep the password off the command line, put it in a file and pass `ADMIN_PASSWORD_FILE=/path/to/file` instead of `ADMIN_PASSWORD` (the file must be readable inside the container). Optional: `ADMIN_LOCAL_PART` (default `admin`), `ADMIN_NAME`. It applies any pending migrations first, checks the input like the sign-up page, refuses when an organization already exists, and prints the administrator's address. Alternatively set `ALLOW_PUBLIC_SIGNUP=true`, redeploy, sign up at `APP_ORIGIN`, then set it back to `false` and redeploy. Outside Docker: `ORG_NAME=… ORG_DOMAIN=… ADMIN_PASSWORD=… npm run create-org`.

**TLS certificates.** Coolify's proxy only covers the web and DAV domains. For IMAP/POP3/submission and STARTTLS on port 25, get a certificate for `MAIL_CLIENT_HOST` and `SMTP_HOSTNAME` (for example from certbot) and copy it into `CERTS_DIR` on the server (default `/data/bishnoi/certs`, mounted read-only at `/app/certs` in smtp and mail-access). certbot's `privkey.pem` belongs to root with mode 0600, which the services (uid 1000) can't read, so copy rather than link:
```sh
sudo install -d -m 0755 /data/bishnoi/certs
sudo install -o 1000 -g 1000 -m 0640 /etc/letsencrypt/live/mail.example.com/privkey.pem   /data/bishnoi/certs/privkey.pem
sudo install -o 1000 -g 1000 -m 0644 /etc/letsencrypt/live/mail.example.com/fullchain.pem /data/bishnoi/certs/fullchain.pem
```
Then set `SMTP_TLS_KEY=/app/certs/privkey.pem` and `SMTP_TLS_CERT=/app/certs/fullchain.pem` (mail-access uses `MAIL_TLS_KEY` / `MAIL_TLS_CERT` if set, else these). To renew automatically, put the `install` lines in a certbot deploy hook (`/etc/letsencrypt/renewal-hooks/deploy/bishnoi.sh`) followed by `docker restart` of the smtp and mail-access containers: the services read the files at start-up. If a file can't be read, smtp and mail-access log an `ERROR` and run without TLS instead of restarting in a loop. Mail from servers that don't insist on TLS still arrives, but **mail from servers that require it does not**: for a domain with an MTA-STS policy in `enforce` mode, Gmail, Microsoft and other senders that honor MTA-STS defer and finally bounce it. So while smtp runs without TLS, Admin console → Status shows a critical problem (smtp reports it with its heartbeat), and the MTA-STS policies this server publishes are served as `testing` with a one-day `max_age`, so senders that fetch the policy then still deliver; they go back to `enforce` once smtp has its certificate again. Senders that cached the `enforce` policy earlier keep using it until it expires (`max_age`, a week by default), so fix the certificate quickly rather than relying on this.

**One image, built once.** Only `web` has a `build:` section; it tags the result `bishnoi-mail:<tag>`, where the tag is `IMAGE_TAG` if set, else the compose project name (`COMPOSE_PROJECT_NAME`; Coolify gives every resource its own), else `latest`. A tag per deployment keeps two deployments on one host (say production and staging in two Coolify resources) from overwriting each other's image; if your compose version doesn't provide the project name for interpolation, set `IMAGE_TAG` to something different in each one. and the other services run that tag with `pull_policy: never` (compose would otherwise look for it in a registry). `docker compose up -d --build` builds before it starts anything, and every other service waits for web to be healthy. The trade-off: a platform that pulls images separately from building, or a host that prunes local images, would find no `bishnoi-mail` image for worker, smtp, mail-access and dav. If that happens, copy web's `build:` block into each of them and remove `pull_policy` (BuildKit then reuses the cached layers, so the app is still compiled once).

**Client addresses on the mail ports.** Per-address limits (`MAIL_MAX_CONNECTIONS_PER_IP`, `SMTP_MAX_CLIENTS_PER_IP`, `SMTP_RATE_PER_MINUTE`), sign-in throttling and the allowed-IP list see the address the connection comes from. With Docker's default userland proxy (`docker-proxy`), connections to published ports may arrive from the bridge gateway (for example `172.18.0.1`), so every client looks like one address: one busy client then fills the per-address limits for everyone, and the allowed-IP list can't tell clients apart. Keep the real addresses: set `"userland-proxy": false` in `/etc/docker/daemon.json` and restart Docker (published ports then use iptables NAT, which keeps the source address), or run smtp and mail-access with `network_mode: host` (then they listen on their own ports directly, so set the standard ports in their environment and drop the `ports:` mappings). To check, connect from outside and look at the address in Admin console → Security → Sign-ins.

**Stopping.** The worker gets 45 seconds to finish running jobs (`stop_grace_period`; it waits up to `WORKER_SHUTDOWN_SECONDS`, 30, before exiting), the other services 15.

**More than one web replica.** Set `MIGRATE_ON_START=false` on web and run the image once with `migrate` before each release, so replicas don't race to migrate.

**Virus scanning.** Uncomment the `clamav` service in the compose file and set `CLAMAV_HOST=clamav`.

**Backups.** Back up the `postgres-data` and `storage` volumes together (Coolify's scheduled database backups cover PostgreSQL only), plus `APP_ENCRYPTION_KEY`.

## Production settings
- **`NODE_ENV=production`** on every process (web, worker, smtp, mail-access, dav). Without it the development defaults apply: open sign-up, mail-app passwords over plaintext when `MAIL_ALLOW_PLAINTEXT=true`, and a built-in, public encryption key when `APP_ENCRYPTION_KEY` is unset. That key is only used when `APP_ORIGIN` is unset or points at this machine or a private network (localhost, 10.x, 192.168.x, `.local`); with a public `APP_ORIGIN` the services refuse to start without `APP_ENCRYPTION_KEY` (`src/server/security/crypto.ts`, `src/server/env.ts`). A warning is logged when the development key is in use.
- **`APP_ORIGIN`**: the public `https://` address of the web app. In production the web app refuses to start when it is unset or points at localhost. The environment is checked when the server starts (`src/instrumentation.ts`), so a missing `DATABASE_URL` stops it there instead of on the first request.
- **`ALLOW_PUBLIC_SIGNUP`** (default `false` in production, `true` elsewhere). With open sign-up anyone can create an organization for any domain. Sign-ups are limited to 5 per client address per hour either way. Either way, mail to outside addresses is refused until the organization verifies the sending domain (Admin console → Domains); mail inside the organization works before that.
- **`TRUSTED_PROXIES`** (dav only, which sees the connecting address): the reverse proxies whose `X-Forwarded-For` it believes, as comma-separated IPs or CIDR ranges (for example `10.0.0.0/8,172.16.0.0/12`), or `none`. Unset, dav trusts private and loopback peers only when `DAV_PUBLIC_URL` is `https://` (a proxy is then known to be in front, as with Coolify's Traefik on the compose network), and nobody otherwise. In production without its own TLS (`DAV_TLS_KEY`/`DAV_TLS_CERT`), dav refuses every request that doesn't come through a trusted proxy (403), since apps send the password with each request: don't publish port 5232 directly.
- **`TRUST_PROXY`**: how many reverse proxies in front of the web app (and the dav service) append the client address to `X-Forwarded-For`: usually `1`; `2` with a CDN proxy such as Cloudflare in front of your own proxy. The default `0` ignores the header, since clients can forge it. Next.js route handlers don't expose the socket address, so with `0` every client address is unknown. The allowed-IP list then blocks everyone in organizations that use it. Sign-in throttling drops its per-client limits (see below), so only the per-address limit protects an account, and sign-up shares one hourly allowance among all clients. A warning is logged in production while `TRUST_PROXY` is `0`. Make sure the proxy overwrites or appends the header rather than passing on the client's.
- **`MAIL_ALLOW_PLAINTEXT`** must stay `false` in production: the mail-access service refuses to start with it.
- Sign-in throttling (`src/server/auth/throttle.ts`; web sign-in, mail apps and password confirmations by signed-in people are counted separately; per 15 minutes): 8 failures per address from one client address, 50 per address from anywhere, 30 per client address across all addresses. When the client address is unknown (`TRUST_PROXY=0`) the per-client limits can't apply, so only the 50-per-address limit does, plus a growing delay per failure (250 ms each); a flood on one address is refused at once rather than queued.

### Tuning (optional)
| Variable | Default | What it does |
|---|---|---|
| `WORKER_CONCURRENCY` | `8` | Jobs the worker runs at once. |
| `WORKER_LONG_SLOTS` | half of `WORKER_CONCURRENCY` | Slots long jobs (imports, syncs, migrations, exports, backups, maintenance) may use, so sending isn't held up; at most `WORKER_CONCURRENCY − 1` (with concurrency 1 the one slot is shared). |
| `DB_POOL_MAX` | `10` | Database connections per process. |
| `DB_CONNECT_TIMEOUT_MS` | `15000` | How long a process waits for a free database connection before the request or job fails. |
| `SMTP_RATE_PER_MINUTE` | `120` | Inbound SMTP connections per client address per minute. |
| `SMTP_MAX_CLIENTS` | `300` | Inbound SMTP connections open at once. |
| `SMTP_MAX_CLIENTS_PER_IP` | `20` | Inbound SMTP connections open at once from one client address (see "Client addresses on the mail ports"). |
| `MAIL_PREAUTH_DEADLINE_MS` | `60000` | IMAP, POP3 and ManageSieve: time from connecting to signing in, not extended by traffic; then the connection is closed. |
| `JMAP_MAX_STREAMS_PER_USER` | `10` | JMAP push (event source) streams one person may keep open per web process. |
| `SMTP_MAX_BUFFER_BYTES` | `536870912` (512 MB) | Memory for messages being received, all SMTP sessions together; beyond it new messages get "452 try again later". |
| `SMTP_MAX_PROCESSING` | half of `DB_POOL_MAX`, at most 16 | Received messages processed at once; each holds a database connection while it is delivered. |
| `API_TOKEN_RATE_PER_MINUTE` | `600` | Requests per minute per API token, and per person over JMAP and over ActiveSync. |
| `MERGE_SEND_GAP_MS` | `2000` | Pause between the messages of a mail merge. |
| `MAIL_ACCESS_HOST` | `0.0.0.0` | Address the mail-access service (IMAP, POP3, submission, ManageSieve) listens on. |

### Integrations (optional)
| Variable | Default | What it does |
|---|---|---|
| `MIGRATION_ALLOW_PLAINTEXT` | `false` | `true` lets admin migrations and connected outside accounts sign in to an IMAP server on port 143 without STARTTLS. Leave it off: the password would cross the network unencrypted. |
| `AI_BASE_URL`, `AI_MODEL`, `AI_API_KEY` | (none) | An OpenAI-compatible chat service (OpenAI, a gateway, or Ollama on your own machine). Summaries, suggested replies, writing help and Translate appear only when `AI_BASE_URL` and `AI_MODEL` are set; `AI_API_KEY` only if the service needs one. |
| `AI_MAX_OUTPUT_TOKENS` | `8000` | Upper limit on the length of one AI answer. Long translations stop at this limit and say so; raise it if your model allows longer answers. |
| `PUSH_ALLOWED_HOSTS` | (none) | Extra push-service host names (comma-separated) browsers may register for notifications, beyond the major browsers' services. |
| `WEBHOOK_ALLOW_PRIVATE_HOSTS` | `false` | `true` lets webhooks call addresses on private networks (for an internal receiver). Off, they can only reach public addresses. |
| `SMIME_EXTRA_CA_FILE` | (none) | PEM bundle of extra certificate authorities trusted for S/MIME signatures, besides the system's. |
| `TLSRPT_FROM`, `TLSRPT_CONTACT`, `TLSRPT_ORG_NAME` | `noreply@`, `postmaster@` and `SMTP_HOSTNAME` | Sender, contact and organization name in the TLS reports (RFC 8460) sent to other mail servers. |

## Upgrade notes
- **Through migration 0104 (smart views, attachments browser).** It builds two indexes the ordinary way (not `CONCURRENTLY`): `messages_category_idx` on `messages` and `attachments_mailbox_files_idx` on `attachments`. While each builds, writes to that table wait (new mail is held, people can't move or flag messages), for seconds on a small install and up to minutes with tens of millions of messages. On a large install, run `npm run db:migrate` in a maintenance window, or create the two indexes yourself first with `CREATE INDEX CONCURRENTLY IF NOT EXISTS …` (same definitions as in `drizzle/0104_smart_views.sql`), then migrate: the migration skips indexes that exist.
- **Smart views backfill.** Mail received before 0104 has no Newsletters / Notifications category. The worker's hourly maintenance job sorts it in batches for up to about two minutes per run (up to 100 000 messages), by the stored headers, until it has gone through everything once (`smart_view_backfill.done_at`, migration 0106). To do it in one go instead: `npm run backfill:smart-views` (uses `DATABASE_URL`; safe to run again and while the app runs). Mail people took out of the views ("Not a newsletter") is never re-sorted.
- **Migration 0105 (chat).** Adds the `pg_trgm` extension (the database user needs permission to create it, or create it beforehand as a superuser), search and mention indexes on `chat_messages`, and an index for the chat upload quota. Channels with the same name in one organization are renamed ("Name (2)") before a unique index on channel names is added. The indexes are built the ordinary way, so writes to `chat_messages` wait while they build: seconds on a typical install. Run it in a quiet moment: if someone creates a channel with a clashing name between the renaming and the unique index, the migration fails; just run it again.
- **Migration 0106** only adds a column with a constant default, a one-row table and renames a constraint: no long locks.
- **Migration 0107 (sending).** Adds `jobs.releases` and `service_heartbeats.outgoing_paused` (constant defaults, no rewrite) and a partial index `messages_scheduled_send_idx` on `messages(scheduled_send_at)` for scheduled and stuck Outbox mail. The index is built the ordinary way; it only covers scheduled messages, so it builds quickly. Restart the worker after upgrading so it reports `outgoing_paused`.
- **Migration 0109 (mail-app access).** Adds columns with constant defaults to `eas_devices` (no rewrite). After upgrading, every Exchange ActiveSync phone is asked to provision again once (HTTP 449, handled by the phone without asking anyone), since each request must now carry the device's policy key. Mail apps signing in with the account password (not an app password) are now refused when the organization requires two-factor authentication and the person hasn't set it up, or when the password has expired; app passwords keep working. In production, dav refuses requests that don't come through a trusted proxy when it has no TLS of its own (see `TRUSTED_PROXIES`).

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
