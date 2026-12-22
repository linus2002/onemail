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
| Ownership | `example.com. TXT "bishnoi-verify=…"` (`domains.verification_token`; domains added before the rename keep their `relaymail-verify=…` token, which still verifies) |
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
- **DANE (outbound, `src/server/mail/dane.ts`).** In direct-to-MX mode, when the recipient domain's MX and the MX host's TLSA records are DNSSEC-signed (the resolver's AD flag), delivery requires TLS and a certificate matching TLSA (DANE-EE or DANE-TA). DANE takes precedence over MTA-STS. Node hides the AD flag, so these lookups go to the resolver directly over UDP/TCP: `DNS_SERVERS` must be a validating resolver. Nodemailer can't check certificates during its handshake, so a short probe reads and checks the certificate, and the real connection is pinned to it.
- **TLS reports we send (`src/server/mail/tls-report.ts`).** Each delivery attempt to a domain with an enforced MTA-STS policy or DANE is counted. Once a day the counts go to the domain's TLS-RPT address (email with a gzip JSON attachment, or HTTPS POST), from `TLSRPT_FROM` (default `noreply@SMTP_HOSTNAME`).

## Delivery semantics
- **Retries.** 4xx and network errors retry with exponential backoff (30 s → 6 h cap, ±20% jitter), up to 12 attempts. A 5xx response, or exhausted attempts, marks the delivery `bounced`/`failed` and generates a multipart/report DSN into the sender's Inbox.
- **Local recipients** on the same server skip SMTP entirely: worker → `ingestRaw` with `trustedLocal`.
- **Bcc** appears only in the SMTP envelope, never in headers.
- **Auto-generated mail** (vacation, auto-reply, forwards) carries `Auto-Submitted`. RFC 3834 suppression covers lists, bulk mail, mailer-daemon and no-reply senders, and auto-submitted mail.
- **Filter forwarding** sends the original as `message/rfc822`, which avoids breaking DMARC by re-sending as the original sender.

## Mail apps: IMAP, POP3, SMTP submission (`npm run mail-access`)
- **Decision:** a custom server in Node on the same database, not Dovecot. Dovecot would need a second copy of all mail (Maildir) and would bypass Bishnoi's retention, legal holds, mail policy, shared-mailbox permissions, quotas and audit. The Node server uses the same services as the web app.
- **Ports:** IMAP 143 (STARTTLS) and 993 (TLS), POP3 110 / 995, submission 587 (STARTTLS) and 465 (TLS). Implicit-TLS ports start only when `MAIL_TLS_KEY`/`MAIL_TLS_CERT` (or `SMTP_TLS_*`) are set. Without TLS, passwords are refused unless `MAIL_ALLOW_PLAINTEXT=true` (development only).
- **UIDs:** `messages.imap_uid` is assigned by a trigger whenever a message enters a folder, with per-folder `uid_next`/`uid_validity`. Existing mail was numbered by migration 0015.
- **Sign-in:** app passwords (required with two-factor) or the account password. Failures count toward the same lockout as the web. Allowed-IP rules, the per-user switches and the mail-policy switches all apply.
- **External account sync** (pull, with `imapflow`) is implemented in `src/server/mail/external-sync.ts`.

## Sieve filters (ManageSieve, port 4190; `src/server/access/managesieve.ts`, `src/server/mail/sieve.ts`)
- **What it does.** Mail apps upload, check and activate Sieve scripts with the same sign-in as IMAP. Scripts are stored as sent; the active one is translated into the person's filters, marked "Sieve" in Settings → Filters and placed after their own. Changing or switching off the script replaces only those.
- **Supported Sieve:** `require` (fileinto, imap4flags), separate `if` blocks and top-level actions, the tests `header`/`address` (:is, :contains, simple :matches, address :domain) on From, To, Cc and Subject, plus `true`, `not`, `allof`, `anyof`. Actions are `fileinto` (Junk/Spam means the Spam folder; missing folders are created), `discard` (to Trash), `redirect` (keeps a copy), `addflag`/`setflag` (\Seen, \Flagged), `keep` and `stop`.
- **Refused at upload.** Anything else (elsif/else, body, size, vacation, reject, other headers) is refused with the line and the reason, so a script never half-works.

## Calendars and contacts: CalDAV, CardDAV (`npm run dav`, `src/server/dav/`)
- **Why a separate service:** CalDAV needs the PROPFIND, REPORT and PROPPATCH methods, which Next.js route handlers don't accept. `services/dav` is a small Node HTTP server on `DAV_PORT` (5232) with the same database. Put it behind the HTTPS proxy and set `DAV_PUBLIC_URL`; the web app then redirects `/.well-known/caldav` and `/.well-known/carddav` there (RFC 6764). Settings → Mail apps shows the address.
- **Sign-in:** HTTP Basic, through the same code as IMAP (`access/auth.ts`, protocol `dav`): app passwords (required with two-factor), throttling, allowed IPs, suspended accounts. The IMAP/POP switches don't apply. Successful sign-ins are remembered for 5 minutes, because devices send the password with every request.
- **What's served:** own calendars, calendars shared with the person (view or edit; free/busy shares are left out) and group calendars, with the web's permissions. Also personal contacts (read-write; deleting from a device moves the contact to Trash) and the organization directory (people, groups, shared mailboxes, organization contacts; read-only). Devices can create calendars (MKCALENDAR, kept under the name the device chose in `calendars.dav_slug`); calendars made on the web appear automatically.
- **Sync:** each event and contact has `dav_version`, bumped by a trigger on every change (the ETag). Triggers on `events`, `contacts` and `dav_resources` write every change to `dav_changes`, whichever code made it. Sync tokens (RFC 6578) and CTags are the latest `seq` of a collection. Entries older than 90 days are pruned (each collection keeps its latest); older tokens get `valid-sync-token`, and the device does a full sync.
- **Fidelity:** the device's own iCalendar or vCard text is stored with the row (`dav_raw`) and served back until something else changes the row, so unknown properties, photos and single-occurrence overrides survive. Bishnoi's own model gets the master event (times with TZID, RRULE, EXDATE, the first alarm, free/out of office, organizer and attendees) and the main contact fields. Apple contact groups are kept as sent in `dav_resources`. Events Bishnoi writes carry a VTIMEZONE derived from the IANA zone.
- **Invitations:** an event with guests created or changed on a device by the calendar's owner is sent as iTIP invitations by Bishnoi (`calendar-auto-schedule`), only when the time, place, text, repeat rule or guest list changes. Guests on invitation copies can change only the reminder and how the event shows. Answering an invitation in a device's calendar (changing your PARTSTAT) sends the iTIP REPLY to the organizer, like answering on the web; declining removes the event.

## S/MIME (`src/server/mail/smime.ts`, `src/server/mail/smime-cms.ts`)
- **Model:** hosted S/MIME. Each person imports their certificate and private key (.p12 / .pfx) in Settings → S/MIME. The key is stored encrypted with `APP_ENCRYPTION_KEY` (`smime_certificates.key_enc`) and used by the server to sign their mail and decrypt mail sent to them. Organizations that need keys to stay on devices should keep using S/MIME in desktop mail apps over IMAP; Bishnoi stores and serves that mail unchanged.
- **Crypto:** CMS (RFC 5652) is built on `asn1js` and Node's crypto, with no extra dependency.
  - Signing is detached SHA-256 with signed attributes; certificate and chain are included.
  - Encryption is AES-256-CBC with RSA PKCS #1 v1.5 key transport, which Outlook, Apple Mail and Thunderbird read. Decryption accepts PKCS #1 v1.5 and OAEP, and AES or 3DES content.
  - `.p12` import supports PBES2 (AES / 3DES) and the older SHA-1 3DES scheme. RC2/RC4 files are refused with a request to re-export.
  - Tests check interoperability with OpenSSL in both directions (`tests/smime-cms.test.ts`, fixtures in `tests/fixtures/smime`).
- **Sending:** the composer shows Sign and Encrypt when the From address has a valid certificate. Encrypting needs a certificate for every recipient: colleagues' imported ones, or ones collected automatically from correctly signed mail people send (`smime_public_certs`). The sender's own certificate is always added, so the Sent copy stays readable. A missing certificate is reported before sending.
- **Receiving:** at ingest, encrypted mail is decrypted with the recipients' keys, and signatures are checked. The original is stored unchanged (`raw_blob_key`, what IMAP and "View original" serve); the decrypted content is what the web shows and search indexes. The result is kept in `messages.smime.status` and shown in the reader:
  - **Encrypted:** whether it could be opened.
  - **Signature:** valid or tampered, whether it chains to a trusted authority, and whether the certificate belongs to the From address.
  - **Trust anchors:** Node's built-in roots plus an optional PEM bundle in `SMIME_EXTRA_CA_FILE` (for an organization's own CA).
- **Elliptic-curve recipients:** encryption to EC certificates uses ephemeral-static ECDH (RFC 5753: X9.63 KDF with SHA-256, AES-256 key wrap). Decryption also accepts the SHA-1 to SHA-512 KDF variants OpenSSL and Outlook use.
- **Trust and revocation:** admins add their organization's own authorities in Admin console → Security policies → S/MIME certificate authorities. For a signer whose certificate chains to a trusted authority, the authority's CRL is downloaded (cached 6 hours; public addresses only, 10 MB at most). A revoked certificate isn't trusted, and isn't kept for encrypting to its owner. CRL addresses from untrusted certificates are never fetched.
- **Not yet:** AuthEnvelopedData (AES-GCM) and OCSP.

## Not yet implemented (needs infrastructure decisions)
- **Production spam filtering.** The heuristic classifier is a baseline; plan an rspamd adapter behind the `Classifier` interface.

## Health checks
- **Web:** `GET /login` returns 200.
- **DB:** `select 1` via the app pool.
- **Worker:** the `jobs` table should show no stale `running` rows older than 10 minutes (the worker auto-recovers these).
- **SMTP:** a TCP connect to `SMTP_INBOUND_PORT` returns a `220 … Bishnoi ESMTP` banner.

A dedicated `/api/health` endpoint is a pending item.
