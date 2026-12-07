# Email Infrastructure

## Components
| Component | Process | Port | Notes |
|---|---|---|---|
| Inbound MX | `npm run smtp` (`services/smtp-inbound`) | `SMTP_INBOUND_PORT` (dev 2525; production 25) | Accepts hosted recipients only (550 for unknown; no relay). Size cap `SMTP_MAX_MESSAGE_BYTES` (default 40 MB, matching the reference policy cap). Per-IP connection rate limit. STARTTLS when `SMTP_TLS_KEY`/`SMTP_TLS_CERT` are set |
| Processing | in the MX process | — | `ingestRaw` runs SPF/DKIM/DMARC (`mailauth`, live DNS), MIME parse, attachment virus scan (ClamAV clamd when `CLAMAV_HOST` is set: infected → 550, scanner down → 451), sanitize, spam score, dedupe, thread, filters, store |
| Worker | `npm run worker` | — | Send, remote delivery, retries, bounces, snooze, forwards, auto replies, vacation, cleanup. Scale horizontally |
| Outbound | worker | 587 (relay) / 25 (direct) | `OUTBOUND_MODE=relay` (recommended) or `direct` |

## DNS for a hosted domain (example `example.com`, server `mx.example.net`)
| Record | Value |
|---|---|
| MX | `example.com. MX 10 mx.example.net.` (`SMTP_HOSTNAME` must equal `mx.example.net`) |
| SPF | `example.com. TXT "v=spf1 mx include:<your relay's SPF> -all"` |
| DKIM | `rm1._domainkey.example.com. TXT "v=DKIM1; k=rsa; p=<public key>"`. Selector comes from `domains.dkim_selector`; the private key is encrypted in `domains.dkim_private_key_enc` |
| DMARC | `_dmarc.example.com. TXT "v=DMARC1; p=quarantine; rua=mailto:dmarc-reports@example.com"` |
| TLS-RPT | `_smtp._tls.example.com. TXT "v=TLSRPTv1; rua=mailto:tls-reports@example.com"` |
| MTA-STS (when turned on) | `_mta-sts.example.com. TXT "v=STSv1; id=<policy id>"` and `mta-sts.example.com. CNAME <APP_ORIGIN's host>` |
| Ownership | `example.com. TXT "relaymail-verify=…"` (`domains.verification_token`) |
| PTR (direct mode only) | Reverse DNS of the sending IP → `SMTP_HOSTNAME` |

Admin → Domains lists these records with copy buttons and checks them live (`src/server/admin/domain-dns.ts`).
- **Check results.** Each record is Found, Found with a note, Missing, Needs fixing or Couldn't check. The check catches an MX that points elsewhere or only as a fallback, more than one SPF record, `+all`, an SPF record that doesn't cover `SMTP_HOSTNAME`, more than one DMARC record or one without a policy, `p=none` (monitoring only), and a DKIM record holding a different or revoked key. A failed DNS lookup is reported as "couldn't check", never as missing.
- **When signing starts.** Outgoing mail is DKIM-signed only when the domain is verified *and* the active key's record has been found (`domains.dkim_verified_at`), so receivers never get signatures they can't check.
- **Key rotation.** Rotating creates a next key under a new selector (`dkim_next_*`). Mail stays signed with the current key until the new record is found; then the new key takes over and the old selector is shown as safe to delete after 7 days (`dkim_retired_*`). A rotation can be cancelled.
- **Background checks.** The hourly maintenance job re-checks each domain daily, and hourly while something waits on DNS (unverified domain, unpublished key, rotation). Verification, signing start and rotation completion are audit-logged.

### MTA-STS, TLS-RPT and DMARC reports (`src/server/mail/mta-sts.ts`, `src/server/admin/mail-reports.ts`)
- **Our MTA-STS policy.** Admin → Domains → MTA-STS turns a policy on (Testing, cached by senders for a day; Enforce, cached for a week). Each change gets a new policy id for the `_mta-sts` record. The web app serves the policy at `https://mta-sts.<domain>/.well-known/mta-sts.txt` (rewritten to `/api/mta-sts/policy`; the host name picks the domain). Two things must be in place outside the app: the `mta-sts.<domain>` CNAME, and a TLS certificate for that name on the web server or proxy. With Enforce, the inbound SMTP service also needs `SMTP_TLS_KEY`/`SMTP_TLS_CERT` with a certificate valid for `SMTP_HOSTNAME`. The DNS check fetches the policy and reports a stale id or an unreachable policy host.
- **Other domains' MTA-STS (outbound).** In direct-to-MX mode, the recipient domain's policy is fetched and cached in `mta_sts_policies` until `max_age` (RFC 8461 §5: a cached policy stays in force when DNS or the policy server fails). With `mode: enforce`, only MX hosts the policy lists are tried, TLS is required and the certificate must be valid for the host name. A failure is temporary (4.7.5), so the message is retried, never sent in the clear. Relay mode leaves this to the relay.
- **Reports.** The recommended DMARC and TLS-RPT records send reports to `dmarc-reports@<domain>` and `tls-reports@<domain>`. Mail to those addresses (when no mailbox, alias or group uses them) is parsed, not delivered: gzip, zip or plain XML/JSON attachments are stored in `dmarc_reports`/`dmarc_report_records` and `tls_reports`, de-duplicated by reporter and report id. A report about another domain is dropped. Admin → Domains → Reports shows DMARC pass rates per sending server (with reverse DNS and the DKIM/SPF domains that passed) and TLS success and failure types. Reports are kept 400 days.
- **Not yet:** sending TLS-RPT reports about our own outbound connections, and DANE (TLSA) checks.

## Delivery semantics
- **Retries.** 4xx and network errors retry with exponential backoff (30 s → 6 h cap, ±20% jitter), up to 12 attempts. A 5xx response, or exhausted attempts, marks the delivery `bounced`/`failed` and generates a multipart/report DSN into the sender's Inbox.
- **Local recipients** on the same server skip SMTP entirely: worker → `ingestRaw` with `trustedLocal`.
- **Bcc** appears only in the SMTP envelope, never in headers.
- **Auto-generated mail** (vacation, auto-reply, forwards) carries `Auto-Submitted`. RFC 3834 suppression covers lists, bulk mail, mailer-daemon and no-reply senders, and auto-submitted mail.
- **Filter forwarding** sends the original as `message/rfc822`, which avoids breaking DMARC by re-sending as the original sender.

## Mail apps: IMAP, POP3, SMTP submission (`npm run mail-access`)
- **Decision:** a custom server in Node on the same database, not Dovecot. Dovecot would need a second copy of all mail (Maildir) and would bypass Relaymail's retention, legal holds, mail policy, shared-mailbox permissions, quotas and audit. The Node server uses the same services as the web app.
- **Ports:** IMAP 143 (STARTTLS) and 993 (TLS), POP3 110 / 995, submission 587 (STARTTLS) and 465 (TLS). Implicit-TLS ports start only when `MAIL_TLS_KEY`/`MAIL_TLS_CERT` (or `SMTP_TLS_*`) are set. Without TLS, passwords are refused unless `MAIL_ALLOW_PLAINTEXT=true` (development only).
- **UIDs:** `messages.imap_uid` is assigned by a trigger whenever a message enters a folder, with per-folder `uid_next`/`uid_validity`. Existing mail was numbered by migration 0015.
- **Sign-in:** app passwords (required with two-factor) or the account password. Failures count toward the same lockout as the web. Allowed-IP rules, the per-user switches and the mail-policy switches all apply.
- **External account sync** (pull, with `imapflow`) is implemented in `src/server/mail/external-sync.ts`.

## Not yet implemented (needs infrastructure decisions)
- **Production spam filtering.** The heuristic classifier is a baseline; plan an rspamd adapter behind the `Classifier` interface.

## Health checks
- **Web:** `GET /login` returns 200.
- **DB:** `select 1` via the app pool.
- **Worker:** the `jobs` table should show no stale `running` rows older than 10 minutes (the worker auto-recovers these).
- **SMTP:** a TCP connect to `SMTP_INBOUND_PORT` returns a `220 … Relaymail ESMTP` banner.

A dedicated `/api/health` endpoint is a pending item.
