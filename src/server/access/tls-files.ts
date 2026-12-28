import { readFileSync } from "node:fs";

export type TlsFiles = { key: Buffer; cert: Buffer };

/**
 * Reads a service's TLS key and certificate. Unset paths give null (no TLS). A file that can't be read
 * (missing, or not readable by the service's user: certbot writes privkey.pem as root with mode 0600) also
 * gives null, with a loud error, instead of throwing: a crash at start-up would restart the service in a loop
 * and take inbound mail down with it, while without TLS mail from senders that don't require TLS still arrives and
 * the log says why. Senders that do require it (MTA-STS enforce) can't deliver: smtp reports the problem with its
 * heartbeat (Admin console → Status), and our MTA-STS policies are served as "testing" meanwhile.
 */
export function loadTlsFiles(service: string, keyPath: string | undefined, certPath: string | undefined,
  log: (msg: string) => void = (m) => console.error(m)): TlsFiles | null {
  if (!keyPath || !certPath) return null;
  try {
    return { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const why = code === "EACCES" || code === "EPERM"
      ? "permission denied: the service runs as uid 1000, so copy the files with `install -o 1000 -g 1000 -m 0640` (see DEPLOYMENT.md)"
      : code === "ENOENT" ? "file not found" : (err as Error).message;
    log(`[${service}] ERROR: can't read the TLS certificate (key ${keyPath}, cert ${certPath}): ${why}. Continuing WITHOUT TLS.`);
    return null;
  }
}
