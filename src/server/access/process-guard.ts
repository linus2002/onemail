/**
 * Keeps a connection-serving process (mail-access, dav) up when one client's connection fails in a way nothing
 * handled: a TLS handshake that goes wrong, a socket reset mid-write. Such an error concerns that connection only,
 * so it is logged and the process carries on serving everyone else. Any other uncaught exception leaves the process
 * in an unknown state: it is logged and the process exits non-zero, for the supervisor to restart it. Unhandled
 * promise rejections follow the same rule (Node's own default is to crash on them): a connection's is logged, any
 * other (a lost database pool, a failed start) exits rather than leave a half-working process heartbeating.
 */
const CONNECTION_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "ECONNABORTED", "EHOSTUNREACH", "ENETUNREACH", "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END", "ERR_STREAM_PREMATURE_CLOSE", "ERR_TLS_HANDSHAKE_TIMEOUT", "ERR_SOCKET_CLOSED"]);

/** Whether an error comes from one client's socket or TLS session, not from the process itself. */
export function isConnectionError(err: unknown): boolean {
  const e = err as { code?: unknown; library?: unknown; reason?: unknown } | null;
  if (!e || typeof e !== "object") return false;
  const code = typeof e.code === "string" ? e.code : "";
  return CONNECTION_CODES.has(code) || code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_") || e.library === "SSL routines";
}

let installed = false;
export function guardProcess(name: string) {
  if (installed) return;
  installed = true;
  process.on("uncaughtException", (err) => {
    if (isConnectionError(err)) { console.warn(`[${name}] a client connection failed:`, (err as Error).message); return; }
    console.error(`[${name}] uncaught exception; exiting`, err);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    if (isConnectionError(reason)) { console.warn(`[${name}] a client connection failed:`, (reason as Error).message); return; }
    console.error(`[${name}] unhandled promise rejection; exiting`, reason);
    process.exit(1);
  });
}
