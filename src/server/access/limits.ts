/**
 * Connection limits for the mail-app servers (IMAP, POP3, ManageSieve): a ceiling on open connections in
 * total and from one address, so nobody can hold every socket open. Over the limit, a connection is closed
 * at once. Settings: MAIL_MAX_CONNECTIONS (default 1000) and MAIL_MAX_CONNECTIONS_PER_IP (default 30).
 */
import type net from "node:net";

export function limitConnections<S extends net.Server>(server: S, opts: { max?: number; perIp?: number } = {}): S {
  const max = opts.max ?? Number(process.env.MAIL_MAX_CONNECTIONS ?? 1000);
  const perIp = opts.perIp ?? Number(process.env.MAIL_MAX_CONNECTIONS_PER_IP ?? 30);
  server.maxConnections = max;
  const open = new Map<string, number>();
  // "connection" fires for the plain socket, before any TLS handshake; first, so a refused socket never gets a greeting.
  server.prependListener("connection", (socket: net.Socket) => {
    const ip = socket.remoteAddress ?? "?";
    const n = (open.get(ip) ?? 0) + 1;
    if (n > perIp) { socket.destroy(); return; }
    open.set(ip, n);
    socket.once("close", () => { const left = (open.get(ip) ?? 1) - 1; if (left > 0) open.set(ip, left); else open.delete(ip); });
  });
  return server;
}

/** The longest command line any of these servers accepts before the connection is closed. */
export const MAX_COMMAND_LINE = 64 * 1024;
