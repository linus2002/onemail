/**
 * A small POP3 client (RFC 1939, CAPA/STLS RFC 2449/2595) for fetching mail from
 * outside accounts that only offer POP.
 *
 * - Leaves mail on the provider, unless the account says not to: then dele() marks a message that was copied, and
 *   the server removes it when the session ends with QUIT (a session that breaks off removes nothing).
 * - Encrypted: port 995 (implicit TLS), or STLS on port 110. A server without STLS
 *   is refused unless private hosts are allowed (local development), because the
 *   password would otherwise cross the network in the clear.
 * - Connects to the address vetted by vetHost (no internal networks) and checks the
 *   certificate against the typed host name.
 */
import net from "node:net";
import tls from "node:tls";
import { isIP } from "node:net";
import { AppError } from "../platform/errors";
import { SourceAuthError, vetHost } from "../migration/source";

export type Pop3Config = { host: string; port: number; secure: boolean; username: string; password: string };
const TIMEOUT_MS = 60_000;
const MAX_LINE = 64 * 1024;
/** Largest multi-line reply other than a message or a listing (e.g. TOP's headers). */
const MAX_REPLY = 8 * 1024 * 1024;
/**
 * Largest UIDL / LIST reply. A line per message, up to ~80 bytes for a long UIDL: a mailbox of a few hundred
 * thousand messages passes 8 MB, and a limit it can't fit would make every sync of it fail.
 */
const MAX_LISTING = 64 * 1024 * 1024;
/** Largest message RETR accepts by default (as importers' MAX_MESSAGE_BYTES). */
export const MAX_RETR_BYTES = 50 * 1024 * 1024;

/** A reply bigger than allowed: the connection is closed (the rest of the reply can't be skipped). */
export class Pop3TooLargeError extends Error {}

export class Pop3Client {
  private socket!: net.Socket;
  // Received bytes not yet consumed: store[0..len). Grows by doubling, so appending is linear overall
  // (concatenating on every packet copied a 50 MB message thousands of times).
  private store = Buffer.alloc(0);
  private len = 0;
  /** How far the pending multi-line reply has been searched for its end, so each packet is searched once. */
  private scanned = 0;
  private waiters: { multi: boolean; limit: number; resolve: (r: { ok: boolean; line: string; body?: Buffer }) => void; reject: (e: Error) => void }[] = [];
  private closed: Error | null = null;

  private constructor(private readonly cfg: Pop3Config) {}

  /** Connect, secure the connection and sign in. Throws SourceAuthError for a rejected password. */
  static async connect(cfg: Pop3Config, opts: { allowPlaintext?: boolean } = {}): Promise<Pop3Client> {
    if (/[\r\n\0]/.test(cfg.username + cfg.password)) throw new AppError("invalid_input", "The username and password can't contain line breaks");
    const c = new Pop3Client(cfg);
    const address = await vetHost(cfg.host);
    const servername = isIP(cfg.host) ? undefined : cfg.host;
    c.attach(cfg.secure ? tls.connect({ host: address, port: cfg.port, servername }) : net.connect({ host: address, port: cfg.port }));
    try {
      await c.expect(false, "The server didn't greet us");
      if (!cfg.secure) {
        const capa = await c.command("CAPA", true).catch(() => null);
        const stls = capa?.ok && capa.body!.toString("latin1").split(/\r?\n/).some((l) => l.trim().toUpperCase() === "STLS");
        if (stls) {
          await c.expect(false, "The server refused to start encryption", "STLS");
          await c.upgrade(address, servername);
        } else if (!(opts.allowPlaintext ?? process.env.MIGRATION_ALLOW_PRIVATE_HOSTS === "true")) {
          throw new AppError("invalid_input", "This server doesn't offer encryption on this port (no STLS). Use SSL/TLS on port 995.");
        }
      }
      const user = await c.command(`USER ${cfg.username}`);
      const pass = user.ok ? await c.command(`PASS ${cfg.password}`) : user;
      if (!pass.ok) throw new SourceAuthError(pass.line.replace(/^-ERR\s*/i, "") || "The server rejected the username or password");
      return c;
    } catch (e) {
      c.destroy();
      if (e instanceof AppError || e instanceof SourceAuthError) throw e;
      throw new Error(`Couldn't connect to ${cfg.host}:${cfg.port} (${(e as Error).message})`);
    }
  }

  private attach(sock: net.Socket) {
    this.socket = sock;
    sock.setTimeout(TIMEOUT_MS, () => sock.destroy(new Error("the server stopped answering")));
    sock.on("data", (d: Buffer) => { this.append(d); this.pump(); });
    sock.on("error", (e) => this.fail(e));
    sock.on("close", () => this.fail(new Error("the connection closed")));
  }

  private upgrade(host: string, servername: string | undefined) {
    return new Promise<void>((resolve, reject) => {
      const plain = this.socket;
      plain.removeAllListeners("data"); plain.removeAllListeners("close"); plain.removeAllListeners("error");
      plain.setTimeout(0);
      const secure = tls.connect({ socket: plain, host, servername }, () => resolve());
      secure.once("error", reject);
      this.len = 0; this.scanned = 0;
      this.attach(secure);
    });
  }

  private fail(e: Error) {
    if (this.closed) return;
    this.closed = e;
    for (const w of this.waiters.splice(0)) w.reject(e);
  }

  private append(d: Buffer) {
    if (this.len + d.length > this.store.length) {
      const next = Buffer.alloc(Math.max(this.len + d.length, this.store.length * 2, 64 * 1024));
      this.store.copy(next, 0, 0, this.len);
      this.store = next;
    }
    d.copy(this.store, this.len);
    this.len += d.length;
  }

  private consume(n: number) {
    this.store.copy(this.store, 0, n, this.len);
    this.len -= n;
    this.scanned = 0;
  }

  private pump() {
    while (this.waiters.length) {
      const w = this.waiters[0]!;
      const buf = this.store.subarray(0, this.len);
      const eol = buf.indexOf("\r\n");
      if (eol < 0) { if (this.len > MAX_LINE) this.socket.destroy(new Error("response line too long")); return; }
      const line = buf.subarray(0, eol).toString("utf8");
      const ok = line.startsWith("+OK");
      if (!w.multi || !ok) {
        this.consume(eol + 2);
        this.waiters.shift(); w.resolve({ ok, line });
        continue;
      }
      // Multi-line: the body ends with CRLF "." CRLF (or "." right after the status line).
      const start = eol + 2;
      let end = buf.subarray(start, start + 3).toString("latin1") === ".\r\n" ? start : -1;
      if (end < 0) {
        // Only the part not searched yet (plus 4 bytes, in case the terminator straddles two packets).
        end = buf.indexOf("\r\n.\r\n", Math.max(start - 2, this.scanned - 4));
        if (end < 0) {
          this.scanned = this.len;
          if (this.len - start > w.limit) this.socket.destroy(new Pop3TooLargeError(`the server's reply is larger than ${Math.round(w.limit / 1024 / 1024)} MB`));
          return;
        }
      }
      const raw = end === start ? Buffer.alloc(0) : buf.subarray(start, end + 2);
      // Undo dot-stuffing (a copy, made before consume() reuses the space).
      const body = Buffer.from(raw.toString("latin1").replace(/^\.\./gm, "."), "latin1");
      this.consume(end === start ? start + 3 : end + 5);
      this.waiters.shift(); w.resolve({ ok, line, body });
    }
  }

  private command(cmd: string | null, multi = false, limit = MAX_REPLY) {
    if (this.closed) return Promise.reject(this.closed);
    const p = new Promise<{ ok: boolean; line: string; body?: Buffer }>((resolve, reject) => this.waiters.push({ multi, limit, resolve, reject }));
    if (cmd !== null) this.socket.write(`${cmd}\r\n`);
    this.pump();
    return p;
  }

  private async expect(multi: boolean, message: string, cmd: string | null = null, limit?: number) {
    const r = await this.command(cmd, multi, limit);
    if (!r.ok) throw new Error(`${message}: ${r.line}`);
    return r;
  }

  /** Message number → unique id, for every message on the server. */
  async uidl(): Promise<{ n: number; uid: string }[]> {
    const r = await this.expect(true, "UIDL failed (the server must support UIDL)", "UIDL", MAX_LISTING);
    return r.body!.toString("latin1").split("\r\n").filter(Boolean).map((l) => { const [n, uid] = l.trim().split(/\s+/); return { n: Number(n), uid: uid ?? "" }; }).filter((x) => x.n > 0 && x.uid);
  }

  /** Message number → size in bytes. */
  async list(): Promise<Map<number, number>> {
    const r = await this.expect(true, "LIST failed", "LIST", MAX_LISTING);
    return new Map(r.body!.toString("latin1").split("\r\n").filter(Boolean).map((l) => l.trim().split(/\s+/).map(Number) as [number, number]));
  }

  /** The message's header (TOP n 0), or null if the server doesn't support TOP. */
  async headers(n: number): Promise<Buffer | null> {
    const r = await this.command(`TOP ${n} 0`, true);
    return r.ok ? r.body! : null;
  }

  /**
   * The message's bytes. A reply over maxBytes (on the wire: dot-stuffing can add a byte per line, hence the
   * margin) fails with Pop3TooLargeError and closes the connection.
   */
  async retrieve(n: number, maxBytes = MAX_RETR_BYTES): Promise<Buffer> {
    return (await this.expect(true, `Couldn't download message ${n}`, `RETR ${n}`, Math.ceil(maxBytes * 1.05) + MAX_LINE)).body!;
  }

  /** Mark a message for deletion (done by the server at QUIT). */
  async dele(n: number): Promise<void> {
    await this.expect(false, `Couldn't delete message ${n}`, `DELE ${n}`);
  }

  async count(): Promise<number> {
    const r = await this.expect(false, "STAT failed", "STAT");
    return Number(r.line.split(/\s+/)[1] ?? 0);
  }

  async quit() {
    if (!this.closed) await this.command("QUIT").catch(() => undefined);
    this.destroy();
  }

  private destroy() {
    this.socket?.destroy();
  }
}
