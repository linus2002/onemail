/**
 * Mail app access service: IMAP, POP3 and SMTP submission for Outlook, Apple
 * Mail, Thunderbird and phones. Run with `npm run mail-access`.
 *
 * With MAIL_TLS_KEY / MAIL_TLS_CERT (falls back to SMTP_TLS_KEY / _CERT) it
 * listens on the standard secure ports and offers STARTTLS on the plain
 * ones; without certificates it refuses passwords unless
 * MAIL_ALLOW_PLAINTEXT=true (development only). Run as many instances as
 * needed: all state is in PostgreSQL, and changes reach IDLE sessions through
 * the same LISTEN/NOTIFY channel as the web app.
 */
import "../load-env";
import { startHeartbeat } from "../../src/server/platform/heartbeat";
import type net from "node:net";
import { assertProductionMailSafety, env } from "../../src/server/env";
import { createImapServer } from "../../src/server/access/imap";
import { createPop3Server } from "../../src/server/access/pop3";
import { createSubmissionServer } from "../../src/server/access/submission";
import { createManageSieveServer } from "../../src/server/access/managesieve";
import { getPool } from "../../src/server/db";
import { guardProcess } from "../../src/server/access/process-guard";
import { loadTlsFiles } from "../../src/server/access/tls-files";

// One client's failed TLS handshake or reset socket must not end the service for everyone.
guardProcess("mail-access");

const e = env();
// Refuses to start in production with MAIL_ALLOW_PLAINTEXT=true (passwords would travel unencrypted).
assertProductionMailSafety();
const keyPath = process.env.MAIL_TLS_KEY || e.SMTP_TLS_KEY;
const certPath = process.env.MAIL_TLS_CERT || e.SMTP_TLS_CERT;
const tls = loadTlsFiles("mail-access", keyPath, certPath) ?? undefined;
const allowPlaintext = process.env.MAIL_ALLOW_PLAINTEXT === "true";
if (!tls && e.NODE_ENV === "production") {
  // Production refuses passwords without TLS, and the secure ports (993, 995, 465) only open with a certificate,
  // while automatic setup (autoconfig) still points mail apps at them: say so plainly.
  console.error("[mail-access] ERROR: no readable TLS certificate (MAIL_TLS_KEY / MAIL_TLS_CERT, or SMTP_TLS_KEY / SMTP_TLS_CERT). "
    + "IMAPS 993, POP3S 995 and SMTPS 465 are NOT listening, STARTTLS is off, and sign-ins are refused: mail apps can't connect "
    + "until a certificate is mounted (DEPLOYMENT.md → Docker and Coolify → TLS certificates).");
}
if (allowPlaintext && e.NODE_ENV === "production") console.warn("[mail-access] WARNING: MAIL_ALLOW_PLAINTEXT=true sends passwords unencrypted");

const port = (name: string, fallback: number) => Number(process.env[name] || fallback);
const host = process.env.MAIL_ACCESS_HOST || "0.0.0.0";
const hostname = e.SMTP_HOSTNAME;
const servers: { name: string; server: net.Server | ReturnType<typeof createSubmissionServer>; port: number }[] = [
  { name: "IMAP", server: createImapServer({ tls, allowPlaintext, hostname, maxMessageBytes: e.SMTP_MAX_MESSAGE_BYTES }), port: port("IMAP_PORT", 143) },
  { name: "POP3", server: createPop3Server({ tls, allowPlaintext, hostname }), port: port("POP3_PORT", 110) },
  { name: "SMTP submission", server: createSubmissionServer({ tls, allowPlaintext, hostname, maxMessageBytes: e.SMTP_MAX_MESSAGE_BYTES }), port: port("SUBMISSION_PORT", 587) },
  { name: "ManageSieve", server: createManageSieveServer({ tls, allowPlaintext, hostname }), port: port("MANAGESIEVE_PORT", 4190) },
];
if (tls) {
  servers.push(
    { name: "IMAPS", server: createImapServer({ tls, implicitTls: true, hostname, maxMessageBytes: e.SMTP_MAX_MESSAGE_BYTES }), port: port("IMAPS_PORT", 993) },
    { name: "POP3S", server: createPop3Server({ tls, implicitTls: true, hostname }), port: port("POP3S_PORT", 995) },
    { name: "SMTPS submission", server: createSubmissionServer({ tls, implicitTls: true, hostname, maxMessageBytes: e.SMTP_MAX_MESSAGE_BYTES }), port: port("SUBMISSIONS_PORT", 465) },
  );
}
for (const s of servers) {
  let listening = false;
  s.server.on("error", (err: Error) => {
    console.error(`[mail-access] ${s.name} error:`, err.message);
    // Couldn't start listening (port in use, no permission ...): exit non-zero so the supervisor notices.
    if (!listening) {
      console.error(`[mail-access] ${s.name} could not listen on ${host}:${s.port}; exiting`);
      process.exit(1);
    }
  });
  s.server.listen(s.port, host, () => {
    listening = true;
    console.log(`[mail-access] ${s.name} listening on ${host}:${s.port}`);
  });
}

const shutdown = async () => {
  for (const s of servers) s.server.close();
  setTimeout(() => process.exit(0), 3000).unref();
  await getPool().end().catch(() => undefined);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Admin console → Status sees this process (src/server/platform/heartbeat.ts).
startHeartbeat("mail-access");
