/**
 * POP3 server (RFC 1939, CAPA/STLS RFC 2449/2595, AUTH PLAIN RFC 5034) for
 * mail apps that download mail. It serves the Inbox of the person's own
 * mailbox. What a client's "delete" does is the person's choice (Settings →
 * Mail apps): keep the message, keep it marked read, or move it to Trash.
 * POP never deletes outright, so retention and legal holds are unaffected.
 */
import net from "node:net";
import tls from "node:tls";
import { limitConnections, preAuthDeadlineMs } from "./limits";
import { and, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db";
import { publish } from "../platform/realtime";
import { folderByKind } from "../org/provisioning";
import { authenticateClient, clientCredentialStamp, type ClientUser } from "./auth";
import { popMessages, rawOf } from "./imap-store";

export interface Pop3Options { tls?: { key: Buffer; cert: Buffer }; implicitTls?: boolean; allowPlaintext?: boolean; hostname?: string }
type Item = { id: string; rawBlobKey: string | null; size: number; deleted: boolean };

/** Dot-stuffing and CRLF line endings for a multi-line response. */
function multiline(body: Buffer): Buffer {
  const s = body.toString("latin1").replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
  return Buffer.from(s.endsWith("\r\n") ? `${s}.\r\n` : `${s}\r\n.\r\n`, "latin1");
}

class PopSession {
  private buf = "";
  private user: ClientUser | null = null;
  private pendingUser = "";
  private items: Item[] = [];
  private busy = false;
  private secure: boolean;
  private failures = 0;
  private authWait = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Sign in within this long of connecting, however much is sent meanwhile. */
  private authDeadline: ReturnType<typeof setTimeout> | undefined;
  /** What the sign-in is re-checked against (suspension, revoked app password…), like IMAP. */
  private cred: { appPasswordId: string | null; stamp: string | null; checkedAt: number } | null = null;

  constructor(private socket: net.Socket | tls.TLSSocket, private opts: Pop3Options) {
    this.secure = Boolean(opts.implicitTls);
    this.listen(socket);
    this.touch();
    this.authDeadline = setTimeout(() => { if (!this.user) { this.socket.end("-ERR Sign-in took too long\r\n"); this.socket.destroy(); } }, preAuthDeadlineMs());
    this.send(`+OK ${opts.hostname ?? "Bishnoi"} POP3 ready`);
  }
  /** Data, errors and close for the connection (again on the TLS socket after STLS: an unhandled "error" would end the process). */
  private listen(socket: net.Socket | tls.TLSSocket) {
    socket.on("data", (d: Buffer) => {
      this.buf += d.toString("latin1");
      // Bytes keep arriving while a command (sign-in…) runs: don't let them pile up without limit.
      if (this.buf.length > 64 * 1024) { this.buf = ""; socket.destroy(); return; }
      this.touch(); void this.pump();
    });
    socket.on("error", () => { clearTimeout(this.timer); clearTimeout(this.authDeadline); });
    socket.on("close", () => { clearTimeout(this.timer); clearTimeout(this.authDeadline); });
  }
  private touch() { clearTimeout(this.timer); this.timer = setTimeout(() => this.socket.end("-ERR Timed out\r\n"), 10 * 60_000); }
  private send(line: string | Buffer) { this.socket.write(typeof line === "string" ? `${line}\r\n` : line); }
  private canAuth() { return this.secure || this.opts.allowPlaintext; }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
        // The connection is ending (sign-in no longer valid, QUIT, too many failures): pipelined lines after that
        // aren't run, so nothing is done for a session that has been signed out.
        if (this.socket.writableEnded || this.socket.destroyed) { this.buf = ""; break; }
        const line = this.buf.slice(0, nl).replace(/\r$/, "");
        this.buf = this.buf.slice(nl + 1);
        if (line.length > 512) { this.send("-ERR Line too long"); continue; }
        await this.handle(line).catch((e: unknown) => { console.error("[pop3]", e); this.send("-ERR Something went wrong"); });
      }
      // A line that never ends: close rather than keep buffering it.
      if (this.buf.length > 8192) { this.buf = ""; this.socket.end("-ERR Line too long\r\n"); this.socket.destroy(); }
    } finally { this.busy = false; }
  }

  private async signIn(user: string, pass: string) {
    try {
      const who = await authenticateClient(user, pass, "pop", this.socket.remoteAddress ?? null);
      const appPasswordId = who.appPasswordId ?? null;
      this.cred = { appPasswordId, stamp: await clientCredentialStamp(who.userId, { appPasswordId }), checkedAt: Date.now() };
      this.user = who;
      clearTimeout(this.authDeadline);
      const { rows } = await popMessages(this.user.mailboxId);
      this.items = rows.map((r) => ({ id: r.id, rawBlobKey: r.rawBlobKey, size: r.sizeBytes, deleted: false }));
      this.send(`+OK ${this.items.length} messages`);
    } catch (e) {
      this.send(`-ERR [AUTH] ${(e as Error).message}`);
      if (++this.failures >= 3) this.socket.end();
    }
  }

  /**
   * False (and the connection closed) once the account or app password no longer allows this session: checked
   * before commands at most once a minute, and always before QUIT applies deletions.
   */
  private async stillSignedIn(every = 60_000): Promise<boolean> {
    const c = this.cred;
    if (!c || !this.user || Date.now() - c.checkedAt < every) return true;
    c.checkedAt = Date.now();
    const stamp = await clientCredentialStamp(this.user.userId, { appPasswordId: c.appPasswordId });
    if (stamp !== null && stamp === c.stamp) return true;
    this.user = null;
    this.socket.end("-ERR Your sign-in is no longer valid; sign in again\r\n");
    return false;
  }

  private item(arg: string | undefined) {
    const n = Number(arg);
    const it = Number.isInteger(n) && n >= 1 ? this.items[n - 1] : undefined;
    return it && !it.deleted ? { n, it } : null;
  }

  private async handle(line: string): Promise<void> {
    if (this.authWait) {
      this.authWait = false;
      const parts = Buffer.from(line, "base64").toString("utf8").split("\x00");
      return parts.length === 3 ? this.signIn(parts[1]!, parts[2]!) : this.send("-ERR Invalid PLAIN response");
    }
    const [cmdRaw, ...args] = line.split(" ");
    const cmd = (cmdRaw ?? "").toUpperCase();
    if (this.user && !(await this.stillSignedIn(cmd === "QUIT" ? 0 : 60_000))) return;
    if (cmd === "QUIT") return this.quit();
    if (cmd === "CAPA") return this.send(["+OK", "USER", "UIDL", "TOP", "RESP-CODES", "AUTH-RESP-CODE", ...(this.canAuth() ? ["SASL PLAIN"] : []), ...(!this.secure && this.opts.tls ? ["STLS"] : []), "IMPLEMENTATION Bishnoi", "."].join("\r\n"));
    if (!this.user) {
      if (cmd === "STLS") {
        if (this.secure || !this.opts.tls) return this.send("-ERR STLS isn't available");
        this.send("+OK Begin TLS");
        this.buf = "";
        const sock = new tls.TLSSocket(this.socket, { isServer: true, key: this.opts.tls.key, cert: this.opts.tls.cert });
        this.socket.removeAllListeners("data");
        this.socket = sock; this.secure = true;
        this.listen(sock);
        return;
      }
      if (!this.canAuth() && (cmd === "USER" || cmd === "PASS" || cmd === "AUTH")) return this.send("-ERR Use STLS or the SSL/TLS port to sign in");
      if (cmd === "USER") { this.pendingUser = args.join(" "); return this.send("+OK"); }
      if (cmd === "PASS") { if (!this.pendingUser) return this.send("-ERR USER first"); return this.signIn(this.pendingUser, args.join(" ")); }
      if (cmd === "AUTH") {
        if ((args[0] ?? "").toUpperCase() !== "PLAIN") return this.send("-ERR Only PLAIN is supported");
        if (args[1]) { this.authWait = true; return this.handle(args[1]); }
        this.authWait = true; return this.send("+ ");
      }
      return this.send("-ERR Sign in first");
    }
    const live = this.items.filter((i) => !i.deleted);
    switch (cmd) {
      case "STAT": return this.send(`+OK ${live.length} ${live.reduce((s, i) => s + i.size, 0)}`);
      case "NOOP": return this.send("+OK");
      case "RSET": this.items.forEach((i) => (i.deleted = false)); return this.send("+OK");
      case "LIST": case "UIDL": {
        const col = (n: number, i: Item) => (cmd === "LIST" ? `${n} ${i.size}` : `${n} ${i.id}`);
        if (args[0]) { const x = this.item(args[0]); return this.send(x ? `+OK ${col(x.n, x.it)}` : "-ERR No such message"); }
        return this.send(["+OK", ...this.items.map((i, k) => (i.deleted ? null : col(k + 1, i))).filter(Boolean), "."].join("\r\n"));
      }
      case "RETR": case "TOP": {
        const x = this.item(args[0]);
        if (!x) return this.send("-ERR No such message");
        let raw = await rawOf(x.it);
        if (cmd === "TOP") {
          const lines = Math.max(0, Number(args[1] ?? 0));
          const s = raw.toString("latin1");
          const cut = s.search(/\r?\n\r?\n/);
          const head = cut < 0 ? s : s.slice(0, cut + (s[cut] === "\r" ? 4 : 2));
          const body = cut < 0 ? "" : s.slice(head.length).split(/\r?\n/).slice(0, lines).join("\r\n");
          raw = Buffer.from(head + body, "latin1");
        }
        this.send(`+OK ${cmd === "RETR" ? `${x.it.size} octets` : "top of message follows"}`);
        return this.send(multiline(raw));
      }
      case "DELE": { const x = this.item(args[0]); if (!x) return this.send("-ERR No such message"); x.it.deleted = true; return this.send(`+OK Message ${x.n} deleted`); }
      default: return this.send("-ERR Unknown command");
    }
  }

  /** UPDATE state: apply the person's choice for messages the client deleted. */
  private async quit() {
    if (this.user) {
      const ids = this.items.filter((i) => i.deleted).map((i) => i.id);
      if (ids.length) {
        const db = getDb();
        const u = await db.query.users.findFirst({ where: eq(schema.users.id, this.user.userId), columns: { popDeleteAction: true } });
        const action = u?.popDeleteAction ?? "keep";
        const where = and(eq(schema.messages.mailboxId, this.user.mailboxId), inArray(schema.messages.id, ids));
        if (action === "read") await db.update(schema.messages).set({ isRead: true }).where(where);
        if (action === "trash") {
          const [inbox, trash] = [await folderByKind(db, this.user.mailboxId, "inbox"), await folderByKind(db, this.user.mailboxId, "trash")];
          await db.update(schema.messages).set({ folderId: trash.id, trashedAt: new Date(), trashedFromFolderId: inbox.id }).where(and(where, eq(schema.messages.folderId, inbox.id)));
        }
        if (action !== "keep") await publish({ type: "mail.changed", mailboxId: this.user.mailboxId });
      }
    }
    this.socket.end("+OK Bye\r\n");
  }
}

export function createPop3Server(opts: Pop3Options): net.Server {
  const handler = (socket: net.Socket) => new PopSession(socket, opts);
  if (opts.implicitTls) {
    if (!opts.tls) throw new Error("Implicit TLS needs a key and certificate");
    return limitConnections(tls.createServer({ key: opts.tls.key, cert: opts.tls.cert }, handler));
  }
  return limitConnections(net.createServer(handler));
}
