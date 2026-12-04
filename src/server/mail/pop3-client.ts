/**
 * A small POP3 client (RFC 1939, CAPA/STLS RFC 2449/2595) for fetching mail from
 * outside accounts that only offer POP.
 *
 * - Read-only: it never sends DELE, so mail stays on the provider.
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

export class Pop3Client {
  private socket!: net.Socket;
  private buf = Buffer.alloc(0);
  private waiters: { multi: boolean; resolve: (r: { ok: boolean; line: string; body?: Buffer }) => void; reject: (e: Error) => void }[] = [];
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
    sock.on("data", (d: Buffer) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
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
      this.buf = Buffer.alloc(0);
      this.attach(secure);
    });
  }

  private fail(e: Error) {
    if (this.closed) return;
    this.closed = e;
    for (const w of this.waiters.splice(0)) w.reject(e);
  }

  private pump() {
    while (this.waiters.length) {
      const w = this.waiters[0]!;
      const eol = this.buf.indexOf("\r\n");
      if (eol < 0) { if (this.buf.length > MAX_LINE && !w.multi) this.socket.destroy(new Error("response line too long")); return; }
      const line = this.buf.subarray(0, eol).toString("utf8");
      const ok = line.startsWith("+OK");
      if (!w.multi || !ok) {
        this.buf = this.buf.subarray(eol + 2);
        this.waiters.shift(); w.resolve({ ok, line });
        continue;
      }
      // Multi-line: the body ends with CRLF "." CRLF (or "." right after the status line).
      const start = eol + 2;
      const end = this.buf.subarray(start, start + 3).toString("latin1") === ".\r\n" ? start : this.buf.indexOf("\r\n.\r\n", start - 2);
      if (end < 0) return;
      const raw = end === start ? Buffer.alloc(0) : this.buf.subarray(start, end + 2);
      this.buf = this.buf.subarray(end === start ? start + 3 : end + 5);
      // Undo dot-stuffing.
      const body = Buffer.from(raw.toString("latin1").replace(/^\.\./gm, "."), "latin1");
      this.waiters.shift(); w.resolve({ ok, line, body });
    }
  }

  private command(cmd: string | null, multi = false) {
    if (this.closed) return Promise.reject(this.closed);
    const p = new Promise<{ ok: boolean; line: string; body?: Buffer }>((resolve, reject) => this.waiters.push({ multi, resolve, reject }));
    if (cmd !== null) this.socket.write(`${cmd}\r\n`);
    this.pump();
    return p;
  }

  private async expect(multi: boolean, message: string, cmd: string | null = null) {
    const r = await this.command(cmd, multi);
    if (!r.ok) throw new Error(`${message}: ${r.line}`);
    return r;
  }

  /** Message number → unique id, for every message on the server. */
  async uidl(): Promise<{ n: number; uid: string }[]> {
    const r = await this.expect(true, "UIDL failed (the server must support UIDL)", "UIDL");
    return r.body!.toString("latin1").split("\r\n").filter(Boolean).map((l) => { const [n, uid] = l.trim().split(/\s+/); return { n: Number(n), uid: uid ?? "" }; }).filter((x) => x.n > 0 && x.uid);
  }

  /** Message number → size in bytes. */
  async list(): Promise<Map<number, number>> {
    const r = await this.expect(true, "LIST failed", "LIST");
    return new Map(r.body!.toString("latin1").split("\r\n").filter(Boolean).map((l) => l.trim().split(/\s+/).map(Number) as [number, number]));
  }

  /** The message's header (TOP n 0), or null if the server doesn't support TOP. */
  async headers(n: number): Promise<Buffer | null> {
    const r = await this.command(`TOP ${n} 0`, true);
    return r.ok ? r.body! : null;
  }

  async retrieve(n: number): Promise<Buffer> {
    return (await this.expect(true, `Couldn't download message ${n}`, `RETR ${n}`)).body!;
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
