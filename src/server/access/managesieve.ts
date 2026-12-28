/**
 * ManageSieve (RFC 5804, port 4190): mail apps list, upload, check and activate Sieve scripts for the
 * person's own mailbox (mail/sieve.ts turns the active script into filters). Sign-in is like IMAP
 * (access/auth.ts): app passwords with two-factor, throttling, allowed IPs, IMAP access turned on.
 * Passwords only over TLS (STARTTLS, or the whole connection), unless MAIL_ALLOW_PLAINTEXT in development.
 */
import net from "node:net";
import tls from "node:tls";
import { authenticateClient, clientCredentialStamp, type ClientUser } from "./auth";
import { compileSieve, deleteScript, getScript, listScripts, MAX_SCRIPT_BYTES, putScript, renameScript, setActive, SIEVE_EXTENSIONS, SIEVE_FOLDER_CAP, SieveError } from "../mail/sieve";
import { AppError } from "../platform/errors";
import { managedFor, MANAGED_SETTING_ERROR } from "../mail/managed-settings";
import { limitConnections, MAX_COMMAND_LINE, preAuthDeadlineMs } from "./limits";

export interface ManageSieveOptions { tls?: { key: Buffer; cert: Buffer }; implicitTls?: boolean; allowPlaintext?: boolean; hostname?: string }

const quote = (s: string) => `"${s.replace(/[\\"]/g, "\\$&")}"`;
const literal = (s: string) => `{${Buffer.byteLength(s)}}\r\n${s}`;

type Token = string;
const CRLF = "\r\n";

class SieveSession {
  private buf = Buffer.alloc(0);
  private user: ClientUser | null = null;
  private secure: boolean;
  private busy = false;
  private failures = 0;
  private authPending = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Sign in within this long of connecting, however much is sent meanwhile (the 30-minute idle timer only applies after). */
  private authDeadline: ReturnType<typeof setTimeout> | undefined;
  /** What the sign-in is re-checked against (suspension, revoked app password…), like IMAP. */
  private cred: { appPasswordId: string | null; stamp: string | null; checkedAt: number } | null = null;

  constructor(private socket: net.Socket | tls.TLSSocket, private opts: ManageSieveOptions) {
    this.secure = Boolean(opts.implicitTls);
    this.listen(socket);
    socket.on("error", () => { clearTimeout(this.timer); clearTimeout(this.authDeadline); });
    socket.on("close", () => { clearTimeout(this.timer); clearTimeout(this.authDeadline); });
    this.authDeadline = setTimeout(() => { if (!this.user) { this.socket.end('BYE "Sign-in took too long"\r\n'); this.socket.destroy(); } }, preAuthDeadlineMs());
    this.capabilities();
    this.send(`OK "${opts.hostname ?? "Bishnoi"} ManageSieve ready"`);
  }
  private listen(s: net.Socket) {
    s.on("data", (d: Buffer) => {
      // Also capped while a command is still running (say a slow sign-in): bytes keep arriving but aren't parsed yet.
      if (this.buf.length + d.length > this.bufferLimit()) { this.buf = Buffer.alloc(0); s.destroy(); return; }
      this.buf = Buffer.concat([this.buf, d]);
      this.touch();
      void this.pump();
    });
  }
  /** The most input held at once: a short command before sign-in, a script plus its command after (and a little slack for pipelining). */
  private bufferLimit() { return (this.user ? MAX_SCRIPT_BYTES + MAX_COMMAND_LINE : MAX_COMMAND_LINE) + MAX_COMMAND_LINE; }
  private touch() { clearTimeout(this.timer); this.timer = setTimeout(() => this.socket.end('BYE "Timed out"\r\n'), 30 * 60_000); }
  private send(s: string) { this.socket.write(`${s}\r\n`); }
  private canAuth() { return this.secure || this.opts.allowPlaintext; }
  private capabilities() {
    this.send(`"IMPLEMENTATION" "Bishnoi"`);
    if (this.canAuth()) this.send(`"SASL" "PLAIN"`); else this.send(`"SASL" ""`);
    this.send(`"SIEVE" ${quote(SIEVE_EXTENSIONS.join(" "))}`);
    if (!this.secure && this.opts.tls) this.send(`"STARTTLS"`);
    this.send(`"MAXREDIRECTS" "20"`);
    this.send(`"VERSION" "1.0"`);
  }

  /**
   * One complete command (tokens), or null when more input is needed. Throws when the command can't be
   * accepted (too long, literal too large): the connection is then closed, since what follows can't be trusted.
   */
  private nextCommand(): Token[] | null {
    const cmd = this.parseCommand();
    // Before sign-in only short commands; after it, a script plus room for its command.
    if (!cmd && this.buf.length > (this.user ? MAX_SCRIPT_BYTES + MAX_COMMAND_LINE : MAX_COMMAND_LINE)) throw new Error("Line too long");
    return cmd;
  }

  private parseCommand(): Token[] | null {
    const b = this.buf;
    const out: Token[] = [];
    let i = 0;
    for (;;) {
      while (i < b.length && (b[i] === 0x20 || b[i] === 0x09)) i++;
      if (i >= b.length) return null;
      if (b[i] === 0x0d && b[i + 1] === 0x0a) { this.buf = b.subarray(i + 2); return out; }
      if (b[i] === 0x0a) { this.buf = b.subarray(i + 1); return out; }
      if (b[i] === 0x22) { // "quoted"
        let s = "", j = i + 1;
        for (; j < b.length && b[j] !== 0x22; j++) { if (b[j] === 0x5c) j++; s += String.fromCharCode(b[j]!); }
        if (j >= b.length) return null;
        out.push(Buffer.from(s, "latin1").toString("utf8")); i = j + 1; continue;
      }
      if (b[i] === 0x7b) { // {n} or {n+} CRLF data
        const close = b.indexOf(0x7d, i);
        if (close < 0) return null;
        const n = parseInt(b.subarray(i + 1, close).toString().replace("+", ""), 10);
        if (!Number.isFinite(n) || n > (this.user ? MAX_SCRIPT_BYTES + 1024 : 8192)) throw new Error("Script too large");
        let start = close + 1;
        if (b[start] === 0x0d) start++;
        if (b[start] === 0x0a) start++; else if (start >= b.length) return null;
        if (b.length < start + n) return null;
        out.push(b.subarray(start, start + n).toString("utf8")); i = start + n; continue;
      }
      let j = i;
      while (j < b.length && ![0x20, 0x0d, 0x0a].includes(b[j]!)) j++;
      if (j >= b.length) return null;
      out.push(b.subarray(i, j).toString("utf8")); i = j;
    }
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (;;) {
        let cmd: Token[] | null;
        try { cmd = this.nextCommand(); } catch (e) {
          this.buf = Buffer.alloc(0);
          this.socket.end(`BYE ${quote((e as Error).message)}${CRLF}`);
          break;
        }
        if (!cmd) break;
        if (this.authPending) { this.authPending = false; await this.finishAuth(cmd[0] ?? ""); continue; }
        if (!cmd.length) continue;
        await this.handle(cmd).catch((e: unknown) => {
          if (e instanceof SieveError || e instanceof AppError) this.send(`NO ${quote(e.message)}`);
          else { console.error("[managesieve]", e); this.send('NO "Something went wrong"'); }
        });
      }
    } finally { this.busy = false; }
  }

  private async finishAuth(b64: string) {
    if (b64 === "*") return this.send('NO "Authentication cancelled"');
    const parts = Buffer.from(b64, "base64").toString("utf8").split("\u0000");
    const [, login, pass] = parts.length === 3 ? parts : ["", parts[0] ?? "", parts[1] ?? ""];
    try {
      const who = await authenticateClient(login ?? "", pass ?? "", "imap", this.socket.remoteAddress ?? null);
      const appPasswordId = who.appPasswordId ?? null;
      this.cred = { appPasswordId, stamp: await clientCredentialStamp(who.userId, { appPasswordId }), checkedAt: Date.now() };
      this.user = who;
      clearTimeout(this.authDeadline);
      this.send('OK "Signed in"');
    } catch (e) {
      this.send(`NO ${quote((e as Error).message)}`);
      if (++this.failures >= 3) this.socket.end('BYE "Too many failures"\r\n');
    }
  }

  /** False (and the connection closed) once the account or app password no longer allows this session; checked at most once a minute. */
  private async stillSignedIn(every = 60_000): Promise<boolean> {
    const c = this.cred;
    if (!c || !this.user || Date.now() - c.checkedAt < every) return true;
    c.checkedAt = Date.now();
    const stamp = await clientCredentialStamp(this.user.userId, { appPasswordId: c.appPasswordId });
    if (stamp !== null && stamp === c.stamp) return true;
    this.user = null;
    this.socket.end('BYE "Your sign-in is no longer valid; sign in again"\r\n');
    return false;
  }

  private async handle([verb, ...a]: Token[]) {
    const cmd = verb!.toUpperCase();
    if (cmd === "LOGOUT") { this.send('OK "Bye"'); this.socket.end(); return; }
    if (cmd === "NOOP") return this.send('OK "Done"');
    if (cmd === "CAPABILITY") { this.capabilities(); return this.send('OK "Done"'); }
    if (cmd === "STARTTLS") {
      if (this.secure || !this.opts.tls) return this.send('NO "STARTTLS isn\'t available"');
      this.send('OK "Begin TLS"');
      this.buf = Buffer.alloc(0);
      this.socket.removeAllListeners("data");
      const s = new tls.TLSSocket(this.socket, { isServer: true, key: this.opts.tls.key, cert: this.opts.tls.cert });
      this.socket = s; this.secure = true;
      // A failed handshake (plain bytes after STARTTLS) is this connection's problem only: closed, never thrown.
      s.on("error", () => { clearTimeout(this.timer); s.destroy(); });
      s.on("close", () => clearTimeout(this.timer));
      this.listen(s);
      s.once("secure", () => { this.capabilities(); this.send('OK "TLS active"'); });
      return;
    }
    if (cmd === "AUTHENTICATE") {
      if (this.user) return this.send('NO "Already signed in"');
      if (!this.canAuth()) return this.send('NO "Use STARTTLS first"');
      if ((a[0] ?? "").toUpperCase() !== "PLAIN") return this.send('NO "Only PLAIN is supported"');
      if (a[1] !== undefined) return this.finishAuth(a[1]);
      this.authPending = true;
      return this.send('""');
    }
    if (!this.user) return this.send('NO "Sign in first"');
    if (!(await this.stillSignedIn())) return;
    const mb = this.user.mailboxId;
    // Filters locked or hidden by the person's mail policy (mail/managed-settings.ts): scripts can be read, not changed.
    if (["PUTSCRIPT", "SETACTIVE", "DELETESCRIPT", "RENAMESCRIPT"].includes(cmd) && (await managedFor(this.user.userId)).settings.filters !== "open") {
      return this.send(`NO ${quote(MANAGED_SETTING_ERROR)}`);
    }
    switch (cmd) {
      case "LISTSCRIPTS":
        for (const s of await listScripts(mb)) this.send(`${quote(s.name)}${s.active ? " ACTIVE" : ""}`);
        return this.send('OK "Listed"');
      case "GETSCRIPT": {
        const s = await getScript(mb, a[0] ?? "");
        if (!s) return this.send('NO (NONEXISTENT) "There is no script with that name"');
        this.send(literal(s.content));
        return this.send('OK "Done"');
      }
      case "PUTSCRIPT":
        if (a.length < 2) return this.send('NO "PUTSCRIPT needs a name and a script"');
        try { await putScript(mb, a[0]!, a[1]!); } catch (e) {
          // Too many folders to create is no script quota (RFC 5804 has no code for it): a plain NO with the reason.
          if (e instanceof AppError && e.code === "quota_exceeded") return this.send(e.details === SIEVE_FOLDER_CAP ? `NO ${quote(e.message)}` : `NO (QUOTA/MAXSCRIPTS) ${quote(e.message)}`);
          throw e;
        }
        return this.send('OK "Stored"');
      case "CHECKSCRIPT":
        compileSieve(a[0] ?? "");
        return this.send('OK "The script is fine"');
      case "SETACTIVE":
        try { await setActive(mb, a[0] ?? ""); } catch (e) {
          if (e instanceof AppError && e.code === "not_found") return this.send(`NO (NONEXISTENT) ${quote(e.message)}`);
          if (e instanceof AppError && e.code === "quota_exceeded") return this.send(`NO ${quote(e.message)}`);
          throw e;
        }
        return this.send('OK "Done"');
      case "DELETESCRIPT":
        try { await deleteScript(mb, a[0] ?? ""); } catch (e) {
          if (e instanceof AppError && e.code === "conflict") return this.send(`NO (ACTIVE) ${quote(e.message)}`);
          if (e instanceof AppError && e.code === "not_found") return this.send(`NO (NONEXISTENT) ${quote(e.message)}`);
          throw e;
        }
        return this.send('OK "Deleted"');
      case "RENAMESCRIPT":
        await renameScript(mb, a[0] ?? "", a[1] ?? "");
        return this.send('OK "Renamed"');
      case "HAVESPACE":
        return Number(a[1]) > MAX_SCRIPT_BYTES ? this.send(`NO (QUOTA/MAXSIZE) "Scripts can be at most ${MAX_SCRIPT_BYTES} bytes"`) : this.send('OK "Fine"');
      default:
        return this.send(`NO ${quote(`Unknown command ${cmd}`)}`);
    }
  }
}

export function createManageSieveServer(opts: ManageSieveOptions): net.Server {
  const handler = (socket: net.Socket) => new SieveSession(socket, opts);
  if (opts.implicitTls) {
    if (!opts.tls) throw new Error("Implicit TLS needs a key and certificate");
    return limitConnections(tls.createServer({ key: opts.tls.key, cert: opts.tls.cert }, handler));
  }
  return limitConnections(net.createServer(handler));
}
