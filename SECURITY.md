# Security

| Threat | Control | Where |
|---|---|---|
| Credential theft | scrypt (N=2¹⁵, r=8, p=1) password hashes. Session tokens are 256-bit random values stored only as SHA-256. httpOnly, SameSite=Lax cookies (Secure in production) | `security/crypto.ts`, `auth/service.ts`, `api/http.ts` |
| Brute force | 8 failed logins per address per 15 min → 429. Dummy hash comparison when the user is unknown, so timing doesn't leak existence. Login events are recorded | `auth/service.ts` |
| Account takeover | TOTP 2FA, with MFA-pending sessions unusable until verified. Other sessions are revoked on password change. Session list with revoke | |
| CSRF | SameSite cookies + strict Origin/Referer check on every mutation. The one exception is the SAML ACS, which the IdP posts cross-site; it authenticates the post itself (below) | `api/http.ts#assertSameOrigin` |
| SAML single sign-on | XML signatures are verified by `@node-saml/node-saml`, never by hand; the assertion must be signed by a certificate on file, with Issuer, Audience, Recipient and time conditions checked (2 min clock skew). SP-initiated only: InResponseTo must name a request issued in the last 10 minutes to the same browser (an `rm_sso` cookie, SameSite=None; Secure; HttpOnly; only its hash is stored), and each request and assertion ID is accepted once, atomically. The asserted email must be on the organization's own domains and an existing account must belong to that organization, so an IdP can't sign anyone into another tenant. IdP metadata with a DOCTYPE is refused. Return links are same-site paths only. Only the super admin can change SSO settings; "Require SSO" never applies to the super admin (break-glass) | `sso/saml.ts`, `sso/routes.ts` |
| Broken access control / tenant leaks | `requireMailbox` on every mailbox route (404 for foreign ids). All queries are scoped by `mailbox_id`. SSE filters events to the user's mailboxes | `auth/authz.ts`, `app/api/events` |
| XSS via email HTML | Server sanitize allowlist on ingest and on draft save (no script, iframe, form, event handlers, javascript: or CSS url()). Rendering happens in an iframe **without allow-scripts**, with a CSP `default-src 'none'` | `mail/sanitize.ts`, `client/mail/Reader.tsx` |
| Tracking pixels / privacy | Remote images are blocked by the iframe CSP until the user clicks "Show images" (or sets the preference) | Reader |
| Malicious attachments | Downloads get `application/octet-stream` + `attachment` + `nosniff` + `CSP sandbox`. Only png/jpeg/gif/webp may render inline. Filenames are sanitized | `api/router.ts` |
| Header injection | CR/LF rejected in subject and display names; addresses are validated; MIME is built by MailComposer | `mail/address.ts`, `compose-service.ts` |
| Spoofing / phishing | SPF/DKIM/DMARC verification, with DMARC/SPF failures pushed to Spam. A reader banner warns on DMARC failure. Send-as is limited to the mailbox's own addresses | `ingest.ts`, `spam.ts`, `compose-service.ts` |
| Open relay / abuse | The MX accepts only hosted recipients; per-IP rate limit; recipient cap; size cap | `services/smtp-inbound` |
| SQL injection | Parameterized queries only (Drizzle `sql` template tags); LIKE input is escaped | |
| Path traversal | Blob keys must match `^[a-f0-9]{64}$` | `platform/storage.ts` |
| Secrets at rest | AES-256-GCM (`APP_ENCRYPTION_KEY`, required in production) for TOTP secrets, DKIM keys and external account passwords | `security/crypto.ts` |
| Secret exposure | The env schema is server-only; no secret is sent to the client; the API never returns `password_hash`, raw blob keys or token hashes | |
| Prototype pollution | Preference deep-merge skips `__proto__`, `constructor` and `prototype`, and the result is re-validated with zod | `settings/preferences.ts` |
| Auditability | Audit log for org creation, password/MFA changes, permanent deletes and folder empties | `platform/audit.ts` |
| Mail loops | RFC 3834 auto-reply suppression; once-per-period vacation log | `jobs/handlers.ts` |

Security headers on all responses: `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy`, `Permissions-Policy`.

**Open items.**
- API-wide rate limiting (shared store).
- A Content-Security-Policy for the app shell.
- WebAuthn and recovery codes.
- Password reset with email verification.
- SAML: signed AuthnRequests, encrypted assertions, single logout.
- Malware scanning.
- A third-party penetration test before any production use.

**Reporting.** Report suspected vulnerabilities privately to the maintainers; don't open a public issue.
