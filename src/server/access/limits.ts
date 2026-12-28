/**
 * Connection limits for the mail-app servers (IMAP, POP3, ManageSieve): a ceiling on open connections in
 * total and from one address, so nobody can hold every socket open. Over the limit, a connection is closed
 * at once. Settings: MAIL_MAX_CONNECTIONS (default 1000) and MAIL_MAX_CONNECTIONS_PER_IP (default 30).
 */
import type net from "node:net";
import { numEnv } from "../env";

let preAuthOverride: number | null = null;
/** Tests only: a deadline shorter than the setting allows (null: back to MAIL_PREAUTH_DEADLINE_MS). */
export function setPreAuthDeadlineMs(ms: number | null) { preAuthOverride = ms; }
/**
 * From connecting to signing in, not extended by traffic: MAIL_PREAUTH_DEADLINE_MS, default 60 s, at least 5 s
 * ("0", a typo or a tiny value would otherwise close every connection before anyone could sign in).
 */
export function preAuthDeadlineMs(): number { return preAuthOverride ?? numEnv("MAIL_PREAUTH_DEADLINE_MS", 60_000, { min: 5000 }); }

export function limitConnections<S extends net.Server>(server: S, opts: { max?: number; perIp?: number } = {}): S {
  const max = opts.max ?? Number(process.env.MAIL_MAX_CONNECTIONS || 1000);
  const perIp = opts.perIp ?? Number(process.env.MAIL_MAX_CONNECTIONS_PER_IP || 30);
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

/**
 * Open connections per address for servers that don't hand over sockets (smtp-server): take() a slot when a
 * session starts (false: over the cap, refuse it), release() when it ends. Keyed by session so a release for a
 * session that never got a slot (refused) changes nothing.
 */
export function perIpConcurrency(perIp: number) {
  const open = new Map<string, number>();
  const holders = new Map<string, string>();
  return {
    take(sessionId: string, ip: string): boolean {
      const n = (open.get(ip) ?? 0) + 1;
      if (n > perIp) return false;
      open.set(ip, n); holders.set(sessionId, ip);
      return true;
    },
    release(sessionId: string) {
      const ip = holders.get(sessionId);
      if (ip === undefined) return;
      holders.delete(sessionId);
      const left = (open.get(ip) ?? 1) - 1;
      if (left > 0) open.set(ip, left); else open.delete(ip);
    },
    count: (ip: string) => open.get(ip) ?? 0,
  };
}

/** The longest command line any of these servers accepts before the connection is closed. */
export const MAX_COMMAND_LINE = 64 * 1024;
