/**
 * IMAP4rev1 server (RFC 3501) for mail apps, with IDLE (2177), MOVE (6851),
 * UIDPLUS (4315), SPECIAL-USE (6154), NAMESPACE (2342), ID (2971),
 * UNSELECT (3691), LITERAL+ (7888), SASL-IR (4959), CONDSTORE and QRESYNC (7162)
 * and AUTH=PLAIN.
 *
 * Sessions keep a snapshot of the selected folder (UIDs in order + flags) so
 * sequence numbers stay stable between commands; NOOP/CHECK/IDLE compare it
 * with the database and report EXPUNGE / EXISTS / FETCH FLAGS changes. IDLE
 * listens to the same realtime events as the web app, so new mail is pushed.
 */
import net from "node:net";
import tls from "node:tls";
import { limitConnections, preAuthDeadlineMs } from "./limits";
import { AppError } from "../platform/errors";
import { subscribe, type StampedEvent } from "../platform/realtime";
import { authenticateClient, ClientAuthError, clientCredentialStamp, type ClientUser } from "./auth";
import * as store from "./imap-store";
import { requireMailbox } from "../auth/authz";
import { bodyStructure, cachedRaw, envelope, findPart, headerFields, iliteral, inSet, istr, joinParts, parseMime, parseMimeCached, parseSequenceSet, toSequenceSet, type MimePart } from "./mime";

export interface ImapOptions { tls?: { key: Buffer; cert: Buffer }; implicitTls?: boolean; allowPlaintext?: boolean; maxMessageBytes?: number; hostname?: string }

type Tok = { t: "atom"; v: string } | { t: "str"; v: string } | { t: "lit"; v: Buffer } | { t: "list"; v: Tok[] };
const MAX_LINE = 64 * 1024;
const AUTH_TIMEOUT_MS = 60_000;
const IDLE_TIMEOUT_MS = 30 * 60_000;
const SESSION_TIMEOUT_MS = 30 * 60_000;

class ParseError extends Error {}
class NeedMore { constructor(public literal?: { size: number; sync: boolean; at: number }) {} }

/** Parse one command starting at buf[0]; literals are read in place. */
export function parseCommand(buf: Buffer, maxLiteral: number): { toks: Tok[]; used: number } | NeedMore {
  let i = 0;
  // Where the last complete literal ended: the line-length limit counts only the text after it (a large APPEND whose
  // literal ends exactly at a chunk boundary is waiting for its closing CRLF, not overlong).
  let litEnd = 0;
  const peek = () => buf[i];
  const parseList = (close: number): Tok[] => {
    const out: Tok[] = [];
    for (;;) {
      if (i >= buf.length) throw new NeedMore();
      const c = buf[i]!;
      if (c === 0x20) { i++; continue; }
      if (c === close) { i++; return out; }
      if (c === 0x0d || c === 0x0a) {
        if (close !== 0) throw new ParseError("Unbalanced parentheses");
        return out;
      }
      out.push(parseTok());
    }
  };
  const parseTok = (): Tok => {
    const c = peek()!;
    if (c === 0x28) { i++; return { t: "list", v: parseList(0x29) }; }
    if (c === 0x22) {
      i++;
      const bytes: number[] = [];
      for (;;) {
        if (i >= buf.length) throw new NeedMore();
        const d = buf[i++]!;
        if (d === 0x5c) { if (i >= buf.length) throw new NeedMore(); bytes.push(buf[i++]!); continue; }
        if (d === 0x22) break;
        if (d === 0x0d || d === 0x0a) throw new ParseError("Unterminated string");
        bytes.push(d);
      }
      return { t: "str", v: Buffer.from(bytes).toString("utf8") };
    }
    if (c === 0x7b) {
      const end = buf.indexOf("}", i);
      if (end < 0) throw new NeedMore();
      const m = /^\{(\d+)(\+?)\}$/.exec(buf.subarray(i, end + 1).toString("latin1"));
      if (!m) throw new ParseError("Bad literal");
      const size = Number(m[1]);
      if (size > maxLiteral) throw new ParseError("Literal too large");
      if (buf[end + 1] === undefined || buf[end + 2] === undefined) throw new NeedMore();
      if (buf[end + 1] !== 0x0d || buf[end + 2] !== 0x0a) throw new ParseError("Bad literal");
      const start = end + 3;
      if (buf.length < start + size) throw new NeedMore({ size, sync: !m[2], at: start });
      i = start + size;
      litEnd = i;
      return { t: "lit", v: Buffer.from(buf.subarray(start, start + size)) };
    }
    // Atom; brackets may contain spaces and parentheses (BODY[HEADER.FIELDS (FROM)]<0.100>).
    const start = i;
    let depth = 0;
    while (i < buf.length) {
      const d = buf[i]!;
      if (d === 0x5b) depth++;
      else if (d === 0x5d) depth--;
      else if (depth === 0 && (d === 0x20 || d === 0x28 || d === 0x29 || d === 0x0d || d === 0x0a)) break;
      i++;
    }
    if (i >= buf.length) throw new NeedMore();
    return { t: "atom", v: buf.subarray(start, i).toString("utf8") };
  };
  try {
    const toks = parseList(0);
    if (buf[i] === 0x0d) i++;
    if (buf[i] !== 0x0a) throw new NeedMore();
    return { toks, used: i + 1 };
  } catch (e) {
    if (e instanceof NeedMore) {
      if (buf.length - litEnd > MAX_LINE && !e.literal) throw new ParseError("Line too long");
      return e;
    }
    throw e;
  }
}

/**
 * IMAP LIST wildcards: "*" matches anything, "%" anything but the "/" separator. Dynamic programming over
 * pattern and name (bounded work for any pattern; a regex built from it could backtrack for ages).
 */
export function listMatch(pattern: string, name: string): boolean {
  let prev = new Array<boolean>(name.length + 1).fill(false);
  prev[0] = true;
  for (const c of pattern) {
    const cur = new Array<boolean>(name.length + 1).fill(false);
    if (c === "*" || c === "%") {
      cur[0] = prev[0]!;
      for (let j = 1; j <= name.length; j++) cur[j] = prev[j]! || (cur[j - 1]! && (c === "*" || name[j - 1] !== "/"));
    } else {
      for (let j = 1; j <= name.length; j++) cur[j] = prev[j - 1]! && name[j - 1] === c;
    }
    prev = cur;
  }
  return prev[name.length]!;
}

const tv = (t: Tok | undefined): string => (!t ? "" : t.t === "lit" ? t.v.toString("utf8") : t.t === "list" ? "" : t.v);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function imapDate(d: Date) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}
function parseDate(s: string): Date {
  const m = /^"?(\d{1,2})-([A-Za-z]{3})-(\d{4})(?: (\d\d):(\d\d):(\d\d) ([+-]\d{4}))?"?$/.exec(s.trim());
  if (!m) throw new ParseError("Bad date");
  const mon = MONTHS.findIndex((x) => x.toLowerCase() === m[2]!.toLowerCase());
  if (mon < 0) throw new ParseError("Bad date");
  if (!m[4]) return new Date(Date.UTC(Number(m[3]), mon, Number(m[1])));
  const off = Number(m[7]!.slice(0, 3)) * 60 + Math.sign(Number(m[7]!.slice(0, 3)) || 1) * Number(m[7]!.slice(3));
  return new Date(Date.UTC(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) - off * 60_000);
}

const flagList = (s: store.Snap | store.MsgRow, kind: string | null) => {
  const f: string[] = [];
  if (s.seen) f.push("\\Seen");
  if (s.answered) f.push("\\Answered");
  if (s.flagged) f.push("\\Flagged");
  if (s.deleted) f.push("\\Deleted");
  if (kind === "drafts") f.push("\\Draft");
  if (s.forwarded) f.push("$Forwarded");
  f.push(...s.keywords);
  return `(${f.join(" ")})`;
};

type Selected = { box: store.Box; readOnly: boolean; snap: store.Snap[] };

/** SELECT … (QRESYNC (uidvalidity modseq [known-uids] [(seq-match-data)])); seq-match-data is accepted and not needed (we keep a vanished log). */
type Qresync = { uidValidity: number; modseq: number; knownUids: string | null };
function parseQresync(t: Tok | undefined): Qresync {
  if (t?.t !== "list") throw new ParseError("Bad QRESYNC parameters");
  const [v, m, k] = t.v;
  const uidValidity = Number(tv(v)), modseq = Number(tv(m));
  if (!/^\d+$/.test(tv(v)) || !/^\d+$/.test(tv(m)) || uidValidity < 1) throw new ParseError("Bad QRESYNC parameters");
  let knownUids: string | null = null;
  if (k && k.t !== "list") {
    knownUids = tv(k);
    if (!/^[0-9*:,]+$/.test(knownUids)) throw new ParseError("Bad QRESYNC known UIDs");
  }
  return { uidValidity, modseq, knownUids };
}

class Session {
  private buf: Buffer = Buffer.alloc(0);
  /** Chunks received since the last parse, joined once when enough has arrived (joining on every chunk copies a 40 MB APPEND thousands of times). */
  private chunks: Buffer[] = [];
  private chunkBytes = 0;
  /** Bytes the command being received needs before parsing it again is worth it (the end of the literal it is waiting for). */
  private needBytes = 0;
  private busy = false;
  private pendingLiteralAck = -1;
  private user: ClientUser | null = null;
  private sel: Selected | null = null;
  private idle: { tag: string; stop: () => void } | null = null;
  private authWait: { tag: string } | null = null;
  private failures = 0;
  /** What the sign-in was checked against, re-checked now and then: a suspension or a revoked app password ends the session. */
  private cred: { appPasswordId: string | null; stamp: string | null; checkedAt: number } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Sign in within this long of connecting, however much is sent meanwhile (a byte at a time can't keep a socket forever). */
  private authDeadline: ReturnType<typeof setTimeout> | undefined;
  private secure: boolean;
  private closed = false;
  /** CONDSTORE turned on for this connection (ENABLE, SELECT (CONDSTORE), or a CONDSTORE command): FETCH responses then carry MODSEQ. */
  private condstore = false;
  /** QRESYNC turned on (ENABLE QRESYNC; implies CONDSTORE): expunges are reported as VANISHED, SELECT can resync. */
  private qresync = false;

  constructor(private socket: net.Socket | tls.TLSSocket, private opts: ImapOptions) {
    this.secure = Boolean(opts.implicitTls);
    socket.on("data", (d: Buffer) => this.onData(d));
    socket.on("error", () => this.close());
    socket.on("close", () => this.close());
    this.touch();
    this.authDeadline = setTimeout(() => { if (!this.user) { this.write("* BYE Sign-in took too long\r\n"); this.socket.end(); this.close(); } }, preAuthDeadlineMs());
    this.write(`* OK [CAPABILITY ${this.caps()}] ${opts.hostname ?? "Bishnoi"} IMAP ready\r\n`);
  }

  private caps() {
    const c = ["IMAP4rev1", "LITERAL+", "SASL-IR", "IDLE", "MOVE", "UIDPLUS", "SPECIAL-USE", "NAMESPACE", "ID", "UNSELECT", "CHILDREN", "ENABLE", "CONDSTORE", "QRESYNC"];
    if (!this.secure && this.opts.tls) c.push("STARTTLS");
    if (this.secure || this.opts.allowPlaintext) c.push("AUTH=PLAIN"); else c.push("LOGINDISABLED");
    return c.join(" ");
  }
  private write(s: string | Buffer) { if (!this.closed) this.socket.write(s); }
  /** Waits while a lot is still queued for a slow client, so a big FETCH doesn't pile the mailbox up in memory. */
  private async drained() {
    if (this.closed || this.socket.writableLength < 4 * 1024 * 1024) return;
    await new Promise<void>((resolve) => { const done = () => { this.socket.off("drain", done); this.socket.off("close", done); resolve(); }; this.socket.on("drain", done); this.socket.on("close", done); });
  }
  private touch() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.write("* BYE Autologout; idle for too long\r\n"); this.socket.end(); }, this.idle ? IDLE_TIMEOUT_MS : this.user ? SESSION_TIMEOUT_MS : AUTH_TIMEOUT_MS);
  }
  private close() { if (this.closed) return; this.closed = true; clearTimeout(this.timer); clearTimeout(this.authDeadline); this.idle?.stop(); this.idle = null; }

  /**
   * Most a client may have waiting to be read: before sign-in one line with its small literals, after it one message's
   * worth (one APPEND) plus its line. Bytes sent while a command runs, or literal after literal, count too.
   */
  private maxBuffered() { return this.user ? (this.opts.maxMessageBytes ?? 40 * 1024 * 1024) + MAX_LINE : MAX_LINE; }
  private onData(d: Buffer) {
    if (this.closed) return;
    this.chunks.push(d);
    this.chunkBytes += d.length;
    if (this.buf.length + this.chunkBytes > this.maxBuffered()) {
      this.write("* BYE Too much data\r\n");
      this.socket.destroy();
      this.close();
      return;
    }
    this.touch();
    if (this.buf.length + this.chunkBytes < this.needBytes) return; // still inside a literal: nothing new to parse
    void this.pump();
  }
  /** Joins what arrived since the last parse onto the buffer. */
  private takeChunks() {
    if (!this.chunks.length) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, ...this.chunks]) : this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
    this.chunks = [];
    this.chunkBytes = 0;
  }

  private async pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (this.takeChunks(); !this.closed && this.buf.length; this.takeChunks()) {
        // IDLE and AUTHENTICATE continuations are plain lines.
        if (this.idle || this.authWait) {
          const nl = this.buf.indexOf("\n");
          if (nl < 0) { if (this.buf.length > MAX_LINE) { this.write("* BYE Line too long\r\n"); this.socket.destroy(); this.close(); } break; }
          const line = this.buf.subarray(0, nl).toString("utf8").replace(/\r$/, "");
          this.buf = this.buf.subarray(nl + 1);
          if (this.idle) { if (line.toUpperCase() === "DONE") { const t = this.idle.tag; this.idle.stop(); this.idle = null; this.write(`${t} OK IDLE terminated\r\n`); } }
          else await this.finishAuth(line);
          continue;
        }
        let r: ReturnType<typeof parseCommand>;
        try {
          r = parseCommand(this.buf, this.user ? this.opts.maxMessageBytes ?? 40 * 1024 * 1024 : 8192);
        } catch (e) {
          const nl = this.buf.indexOf("\n");
          const tag = /^(\S+)/.exec(this.buf.subarray(0, Math.max(0, nl)).toString("latin1"))?.[1] ?? "*";
          this.buf = nl >= 0 ? this.buf.subarray(nl + 1) : Buffer.alloc(0);
          this.write(`${tag} BAD ${(e as Error).message}\r\n`);
          // A refused literal's bytes may already be on their way: reading them as commands would be wrong (RFC 7888).
          if (/Literal too large|Line too long/.test((e as Error).message)) { this.write("* BYE Closing the connection\r\n"); this.socket.destroy(); this.close(); break; }
          continue;
        }
        if (r instanceof NeedMore) {
          this.needBytes = r.literal ? r.literal.at + r.literal.size : 0;
          if (r.literal?.sync && this.pendingLiteralAck !== r.literal.at) { this.pendingLiteralAck = r.literal.at; this.write("+ Ready for literal data\r\n"); }
          break;
        }
        this.pendingLiteralAck = -1;
        this.needBytes = 0;
        this.buf = this.buf.subarray(r.used);
        await this.run(r.toks);
      }
    } finally {
      this.busy = false;
    }
  }

  private async run(toks: Tok[]) {
    const tag = tv(toks[0]);
    const cmd = tv(toks[1]).toUpperCase();
    const args = toks.slice(2);
    if (!tag || !cmd || toks[0]!.t !== "atom") return this.write(`${tag || "*"} BAD Missing command\r\n`);
    try {
      if (this.user && !(await this.stillSignedIn())) return;
      await this.dispatch(tag, cmd, args);
    } catch (e) {
      if (e instanceof ParseError) this.write(`${tag} BAD ${e.message}\r\n`);
      else if (e instanceof ClientAuthError) this.write(`${tag} NO [AUTHENTICATIONFAILED] ${e.message}\r\n`);
      else if (e instanceof AppError) this.write(`${tag} NO ${e.code === "quota_exceeded" ? "[OVERQUOTA] " : e.code === "forbidden" ? "[NOPERM] " : e.code === "not_found" ? "[NONEXISTENT] " : ""}${e.message}\r\n`);
      else { console.error("[imap]", e); this.write(`${tag} NO [SERVERBUG] Something went wrong\r\n`); }
    }
  }

  /**
   * False (and the connection closed) once the account or app password no longer allows this session. Checked at
   * most once a minute while commands come in; an idling connection every few minutes (10k idle sessions would
   * otherwise mean a query every few milliseconds).
   */
  private async stillSignedIn(every = 60_000): Promise<boolean> {
    const c = this.cred;
    if (!c || !this.user || Date.now() - c.checkedAt < every) return true;
    c.checkedAt = Date.now();
    const stamp = await clientCredentialStamp(this.user.userId, { appPasswordId: c.appPasswordId });
    if (stamp !== null && stamp === c.stamp) return true;
    this.write("* BYE Your sign-in is no longer valid; sign in again\r\n");
    this.socket.end();
    this.close();
    return false;
  }

  private need(state: "auth" | "selected") {
    if (!this.user) throw new ParseError("Sign in first");
    if (state === "selected" && !this.sel) throw new ParseError("Select a folder first");
  }

  private async login(tag: string, user: string, pass: string) {
    if (!this.secure && !this.opts.allowPlaintext) throw new ParseError("Use STARTTLS or the SSL/TLS port to sign in");
    let who: ClientUser;
    try {
      who = await authenticateClient(user, pass, "imap", this.socket.remoteAddress ?? null);
    } catch (e) {
      if (++this.failures >= 3) { this.write(`${tag} NO [AUTHENTICATIONFAILED] ${(e as Error).message}\r\n* BYE Too many failed attempts\r\n`); this.socket.end(); return; }
      throw e;
    }
    // Signed in only once the stamp the session is re-checked against is known: if reading it fails (a database
    // blip), the command fails and the session stays signed out, rather than signed in and never re-checked.
    const appPasswordId = who.appPasswordId ?? null;
    const stamp = await clientCredentialStamp(who.userId, { appPasswordId });
    this.cred = { appPasswordId, stamp, checkedAt: Date.now() };
    this.user = who;
    clearTimeout(this.authDeadline);
    this.write(`${tag} OK [CAPABILITY ${this.caps()}] Signed in\r\n`);
  }

  private async finishAuth(line: string) {
    const { tag } = this.authWait!;
    this.authWait = null;
    if (line === "*") return this.write(`${tag} BAD Authentication cancelled\r\n`);
    await this.plain(tag, line);
  }
  private async plain(tag: string, b64: string) {
    const parts = Buffer.from(b64, "base64").toString("utf8").split("\x00");
    if (parts.length !== 3) return this.write(`${tag} BAD Invalid PLAIN response\r\n`);
    try { await this.login(tag, parts[1]!, parts[2]!); } catch (e) { if (e instanceof ClientAuthError) this.write(`${tag} NO [AUTHENTICATIONFAILED] ${e.message}\r\n`); else throw e; }
  }

  // ---------------------------------------------------------------- dispatch
  private async dispatch(tag: string, cmd: string, a: Tok[]) {
    switch (cmd) {
      case "CAPABILITY": this.write(`* CAPABILITY ${this.caps()}\r\n${tag} OK Done\r\n`); return;
      case "NOOP": case "CHECK": if (this.sel) await this.sync(); this.write(`${tag} OK Done\r\n`); return;
      case "LOGOUT": this.write(`* BYE Logging out\r\n${tag} OK Done\r\n`); this.socket.end(); return;
      case "ID": this.write(`* ID ("name" "Bishnoi")\r\n${tag} OK Done\r\n`); return;
      case "ENABLE": {
        const asked = a.map((x) => tv(x).toUpperCase());
        const on: string[] = [];
        if (asked.includes("CONDSTORE")) { this.condstore = true; on.push("CONDSTORE"); }
        if (asked.includes("QRESYNC")) { this.condstore = true; this.qresync = true; on.push("QRESYNC"); }
        this.write(`* ENABLED${on.map((x) => ` ${x}`).join("")}\r\n${tag} OK Done\r\n`);
        return;
      }
      case "STARTTLS": {
        if (this.secure || !this.opts.tls) throw new ParseError("STARTTLS isn't available");
        this.write(`${tag} OK Begin TLS negotiation\r\n`);
        this.buf = Buffer.alloc(0);
        this.chunks = []; this.chunkBytes = 0; this.needBytes = 0;
        const sock = new tls.TLSSocket(this.socket, { isServer: true, key: this.opts.tls.key, cert: this.opts.tls.cert });
        this.socket.removeAllListeners("data");
        this.socket = sock;
        this.secure = true;
        sock.on("data", (d: Buffer) => this.onData(d));
        sock.on("error", () => this.close());
        return;
      }
      case "LOGIN": {
        if (this.user) throw new ParseError("Already signed in");
        return this.login(tag, tv(a[0]), tv(a[1]));
      }
      case "AUTHENTICATE": {
        if (this.user) throw new ParseError("Already signed in");
        if (tv(a[0]).toUpperCase() !== "PLAIN") return this.write(`${tag} NO Only PLAIN is supported\r\n`);
        if (!this.secure && !this.opts.allowPlaintext) throw new ParseError("Use STARTTLS or the SSL/TLS port to sign in");
        if (a[1]) return this.plain(tag, tv(a[1]));
        this.authWait = { tag };
        this.write("+ \r\n");
        return;
      }
    }
    this.need("auth");
    const userId = this.user!.userId;
    switch (cmd) {
      case "NAMESPACE": this.write(`* NAMESPACE (("" "/")) NIL (("Shared/" "/"))\r\n${tag} OK Done\r\n`); return;
      case "LIST": case "LSUB": return this.list(tag, cmd, a);
      case "STATUS": {
        const box = await this.box(tv(a[0]));
        const s = await store.status(box);
        const want = a[1]?.t === "list" ? a[1].v.map((x) => tv(x).toUpperCase()) : [];
        const items = want.map((w) => (w === "MESSAGES" ? `MESSAGES ${s.messages}` : w === "UNSEEN" ? `UNSEEN ${s.unseen}` : w === "UIDNEXT" ? `UIDNEXT ${s.uidNext}` : w === "UIDVALIDITY" ? `UIDVALIDITY ${s.uidValidity}` : w === "RECENT" ? "RECENT 0" : w === "HIGHESTMODSEQ" ? `HIGHESTMODSEQ ${s.highestModseq}` : "")).filter(Boolean);
        this.write(joinParts(["* STATUS ", istr(box.path), ` (${items.join(" ")})\r\n${tag} OK Done\r\n`]));
        return;
      }
      case "SELECT": case "EXAMINE": {
        let qr: Qresync | null = null;
        if (a[1]?.t === "list") {
          const p = a[1].v;
          for (let i = 0; i < p.length; i++) {
            const k = tv(p[i]).toUpperCase();
            if (k === "CONDSTORE") this.condstore = true;
            else if (k === "QRESYNC") {
              if (!this.qresync) throw new ParseError("ENABLE QRESYNC first");
              qr = parseQresync(p[++i]);
            } else throw new ParseError(`Unknown ${cmd} parameter ${k}`);
          }
        }
        return this.select(tag, cmd === "EXAMINE", tv(a[0]), qr);
      }
      case "CREATE": await store.createFolder(userId, tv(a[0])); this.write(`${tag} OK Created\r\n`); return;
      case "DELETE": await store.deleteFolder(userId, await this.box(tv(a[0]))); this.write(`${tag} OK Deleted\r\n`); return;
      case "RENAME": await store.renameFolder(userId, await this.box(tv(a[0])), tv(a[1])); this.write(`${tag} OK Renamed\r\n`); return;
      // RFC 3501 / 9051: NO when the subscription can't be changed (RFC 5530 NOPERM): a shared folder's is its owner's.
      case "SUBSCRIBE": case "UNSUBSCRIBE":
        if (await store.setSubscribed(userId, await this.box(tv(a[0])), cmd === "SUBSCRIBE")) this.write(`${tag} OK Done\r\n`);
        else this.write(`${tag} NO [NOPERM] Only the mailbox owner can change subscriptions\r\n`);
        return;
      case "APPEND": return this.append(tag, a);
      case "IDLE": return this.startIdle(tag);
    }
    this.need("selected");
    // A folder of someone else's mailbox: access can be taken away (or cut to read only) while it is selected
    // (Settings → Delegation, Admin → Shared mailboxes); checked with each command, so it ends at once.
    if (this.sel!.box.path.startsWith("Shared/") && !(await this.selStillAllowed())) {
      this.sel = null;
      this.write(`${tag} NO [NOPERM] You no longer have access to this mailbox\r\n`);
      return;
    }
    switch (cmd) {
      case "CLOSE": {
        // What is flagged \Deleted now, not in this session's last snapshot (another client may have undeleted it since).
        if (!this.sel!.readOnly) {
          const fresh = await store.snapshot(this.sel!.box.folderId!).catch(() => []);
          await store.removeMessages(this.sel!.box, fresh.filter((s) => s.deleted).map((s) => s.uid), userId).catch(() => []);
        }
        this.sel = null; this.write(`${tag} OK Closed\r\n`); return;
      }
      case "UNSELECT": this.sel = null; this.write(`${tag} OK Done\r\n`); return;
      case "EXPUNGE": return this.expunge(tag, null);
      case "SEARCH": return this.search(tag, a, false);
      case "FETCH": return this.fetch(tag, a, false);
      case "STORE": return this.storeCmd(tag, a, false);
      case "COPY": case "MOVE": return this.copyMove(tag, cmd, a, false);
      case "UID": {
        const sub = tv(a[0]).toUpperCase();
        const rest = a.slice(1);
        if (sub === "FETCH") return this.fetch(tag, rest, true);
        if (sub === "SEARCH") return this.search(tag, rest, true);
        if (sub === "STORE") return this.storeCmd(tag, rest, true);
        if (sub === "COPY" || sub === "MOVE") return this.copyMove(tag, sub, rest, true);
        if (sub === "EXPUNGE") return this.expunge(tag, this.uidsFor(tv(rest[0]), true));
        throw new ParseError("Unknown UID command");
      }
    }
    throw new ParseError(`Unknown command ${cmd}`);
  }

  private async box(path: string) {
    const b = await store.findBox(this.user!.userId, path);
    if (!b) throw new AppError("not_found", "No such folder");
    return b;
  }

  private async list(tag: string, cmd: string, a: Tok[]) {
    const ref = tv(a[0]);
    const pattern = ref + tv(a[1]);
    if (cmd === "LIST" && pattern === "") { this.write(`* LIST (\\Noselect) "/" ""\r\n${tag} OK Done\r\n`); return; }
    if (pattern.length > 1000) throw new ParseError("Pattern too long");
    const ci = /^inbox/i.test(pattern);
    const re = { test: (path: string) => listMatch(ci ? pattern.toLowerCase() : pattern, ci ? path.toLowerCase() : path) };
    const out: (string | Buffer)[] = [];
    for (const b of await store.listBoxes(this.user!.userId)) {
      const path = b.kind === "inbox" && !b.path.includes("/") ? "INBOX" : b.path;
      if (!re.test(path)) continue;
      if (cmd === "LSUB" && !b.subscribed) continue;
      const attrs = [b.folderId ? null : "\\Noselect", b.hasChildren ? "\\HasChildren" : "\\HasNoChildren", b.specialUse, cmd === "LIST" && b.subscribed ? "\\Subscribed" : null].filter(Boolean);
      out.push(`* ${cmd} (${attrs.join(" ")}) "/" `, istr(path), "\r\n");
    }
    out.push(`${tag} OK Done\r\n`);
    this.write(joinParts(out));
  }

  /** The selected folder's mailbox can still be opened; read only from now on if its access was cut to reading. */
  private async selStillAllowed(): Promise<boolean> {
    const sel = this.sel!;
    let permission: string;
    try { permission = (await requireMailbox(this.user!.userId, sel.box.mailboxId, "read")).permission; } catch (e) {
      if (e instanceof AppError && (e.code === "not_found" || e.code === "forbidden")) return false;
      throw e;
    }
    if (permission === "read") { sel.readOnly = true; sel.box = { ...sel.box, readOnly: true, canSend: false }; }
    return true;
  }

  private async select(tag: string, examine: boolean, path: string, qr: Qresync | null) {
    // RFC 7162 §3.2.11: say so when selecting another folder closes the current one.
    if (this.sel) this.write("* OK [CLOSED] Previous mailbox closed\r\n");
    this.sel = null;
    const box = await this.box(path);
    if (!box.folderId) throw new AppError("invalid_input", "That folder can't be selected");
    const fresh = await store.refreshBox(box);
    const snap = await store.snapshot(box.folderId);
    const readOnly = examine || box.readOnly;
    this.sel = { box: fresh, readOnly, snap };
    const firstUnseen = snap.findIndex((s) => !s.seen);
    // Tags are keywords; new keywords become new tags (\*).
    const keywords = (await store.mailboxKeywords(box.mailboxId)).join(" ");
    // QRESYNC: what vanished and what changed since the client's last sync, if its UIDs are still valid.
    const resync: string[] = [];
    if (qr && qr.uidValidity === fresh.uidValidity) {
      const within = qr.knownUids ? parseSequenceSet(qr.knownUids, Math.max(1, fresh.uidNext - 1)) : null;
      const gone = await store.vanishedSince(box.folderId, qr.modseq, within);
      if (gone) resync.push(`* VANISHED (EARLIER) ${gone}`);
      snap.forEach((s, i) => {
        if (s.modseq > qr.modseq && (!within || inSet(within, s.uid))) resync.push(`* ${i + 1} FETCH (UID ${s.uid} FLAGS ${flagList(s, box.kind)} MODSEQ (${s.modseq}))`);
      });
    }
    this.write([
      `* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft $Forwarded${keywords ? ` ${keywords}` : ""})`,
      `* OK [PERMANENTFLAGS (${readOnly ? "" : `\\Answered \\Flagged \\Deleted \\Seen $Forwarded${keywords ? ` ${keywords}` : ""} \\*`})] Flags permitted`,
      `* ${snap.length} EXISTS`, "* 0 RECENT",
      ...(firstUnseen >= 0 ? [`* OK [UNSEEN ${firstUnseen + 1}] First unseen`] : []),
      `* OK [UIDVALIDITY ${fresh.uidValidity}] UIDs valid`, `* OK [UIDNEXT ${fresh.uidNext}] Predicted next UID`,
      `* OK [HIGHESTMODSEQ ${await store.highestModseq(box.folderId)}] Highest`,
      ...resync,
      `${tag} OK [${readOnly ? "READ-ONLY" : "READ-WRITE"}] ${examine ? "EXAMINE" : "SELECT"} completed`,
    ].join("\r\n") + "\r\n");
  }

  /** Report what changed in the selected folder since the last look. */
  private async sync() {
    const sel = this.sel!;
    const now = await store.snapshot(sel.box.folderId!);
    const nowByUid = new Map(now.map((s) => [s.uid, s]));
    const lines: string[] = [];
    lines.push(...this.dropFromSnap((s) => !nowByUid.has(s.uid)));
    sel.snap.forEach((old, i) => {
      const cur = nowByUid.get(old.uid)!;
      if (cur.modseq !== old.modseq || cur.seen !== old.seen || cur.answered !== old.answered || cur.flagged !== old.flagged || cur.deleted !== old.deleted || cur.forwarded !== old.forwarded || cur.keywords.join(" ") !== old.keywords.join(" ")) {
        sel.snap[i] = cur;
        lines.push(`* ${i + 1} FETCH (UID ${cur.uid} FLAGS ${flagList(cur, sel.box.kind)}${this.condstore ? ` MODSEQ (${cur.modseq})` : ""})`);
      }
    });
    const max = sel.snap.length ? sel.snap[sel.snap.length - 1]!.uid : 0;
    const added = now.filter((s) => s.uid > max);
    if (added.length) { sel.snap.push(...added); this.seqCache = null; lines.push(`* ${sel.snap.length} EXISTS`); }
    if (lines.length) this.write(lines.join("\r\n") + "\r\n");
  }

  /** Message set → UIDs present in the snapshot. */
  private uidsFor(set: string, uid: boolean): number[] {
    const snap = this.sel!.snap;
    if (!snap.length) return [];
    if (uid) {
      const ranges = parseSequenceSet(set, snap[snap.length - 1]!.uid);
      return snap.filter((s) => inSet(ranges, s.uid)).map((s) => s.uid);
    }
    const ranges = parseSequenceSet(set, snap.length);
    return snap.filter((_s, i) => inSet(ranges, i + 1)).map((s) => s.uid);
  }
  /** Position of each UID in the selected folder, built once per change of the snapshot (a scan per message would be quadratic). */
  private seqCache: { snap: store.Snap[]; map: Map<number, number> } | null = null;
  private seqOf(uid: number) {
    const snap = this.sel!.snap;
    if (this.seqCache?.snap !== snap) this.seqCache = { snap, map: new Map(snap.map((s, i) => [s.uid, i + 1])) };
    return this.seqCache.map.get(uid) ?? 0;
  }

  // ---------------------------------------------------------------- FETCH
  private async fetch(tag: string, a: Tok[], byUid: boolean) {
    const uids = this.uidsFor(tv(a[0]), byUid);
    let items = a[1]?.t === "list" ? a[1].v.map(tv) : [tv(a[1])];
    // CONDSTORE: FETCH … (CHANGEDSINCE n) returns only messages changed after n, with their MODSEQ.
    let changedSince: number | null = null;
    let vanished = false;
    if (a[2]?.t === "list") {
      const mods = a[2].v.map(tv);
      for (let i = 0; i < mods.length; i++) {
        const k = mods[i]!.toUpperCase();
        if (k === "CHANGEDSINCE") {
          if (!/^\d+$/.test(mods[i + 1] ?? "")) throw new ParseError("Bad CHANGEDSINCE");
          changedSince = Number(mods[++i]);
        } else if (k === "VANISHED") vanished = true;
        else throw new ParseError(`Unknown FETCH modifier ${k}`);
      }
      if (changedSince === null) throw new ParseError("FETCH modifiers need CHANGEDSINCE");
      // QRESYNC: UID FETCH … (CHANGEDSINCE n VANISHED) also reports the UIDs in the set that vanished since n.
      if (vanished && (!byUid || !this.qresync)) throw new ParseError("VANISHED needs UID FETCH and ENABLE QRESYNC");
      this.condstore = true;
      if (!items.some((x) => x.toUpperCase() === "MODSEQ")) items.push("MODSEQ");
    }
    if (items.some((x) => x.toUpperCase() === "MODSEQ")) this.condstore = true;
    const macro: Record<string, string[]> = { ALL: ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE"], FAST: ["FLAGS", "INTERNALDATE", "RFC822.SIZE"], FULL: ["FLAGS", "INTERNALDATE", "RFC822.SIZE", "ENVELOPE", "BODY"] };
    if (items.length === 1 && macro[items[0]!.toUpperCase()]) items = macro[items[0]!.toUpperCase()]!;
    if (byUid && !items.some((x) => x.toUpperCase() === "UID")) items.unshift("UID");
    const needsRaw = items.some((x) => /^(BODY|RFC822|ENVELOPE)/i.test(x) && x.toUpperCase() !== "RFC822.SIZE");
    const needsSize = items.some((x) => x.toUpperCase() === "RFC822.SIZE");
    const sel = this.sel!;
    if (vanished) {
      const fresh = await store.refreshBox(sel.box);
      const gone = await store.vanishedSince(sel.box.folderId!, changedSince!, parseSequenceSet(tv(a[0]), Math.max(1, fresh.uidNext - 1)));
      if (gone) this.write(`* VANISHED (EARLIER) ${gone}\r\n`);
    }
    let rows = await store.messageRows(sel.box.folderId!, uids);
    if (changedSince !== null) rows = rows.filter((r) => r.modseq > changedSince!);
    // With CONDSTORE on, a response that carries FLAGS also carries MODSEQ.
    if (this.condstore && items.some((x) => x.toUpperCase() === "FLAGS") && !items.some((x) => x.toUpperCase() === "MODSEQ")) items.push("MODSEQ");
    const markSeen: number[] = [];
    for (const row of rows) {
      const seq = this.seqOf(row.uid);
      if (!seq) continue;
      // Stored messages never change, so their bytes and parsed tree are cached; web drafts are built afresh.
      const cacheKey = row.rawBlobKey ? `${row.id}:${row.rawBlobKey}` : null;
      const raw = needsRaw || (needsSize && !row.rawBlobKey) ? (cacheKey && cachedRaw(cacheKey)) || await store.rawOf(row) : null;
      let mime: MimePart | null = null;
      const tree = () => (mime ??= cacheKey ? parseMimeCached(cacheKey, raw!) : parseMime(raw!));
      // Each item is built as one buffer, then items are joined with single spaces.
      const parts: Buffer[] = [];
      const add = (...p: (string | Buffer)[]) => parts.push(joinParts(p));
      let flagsAt = -1;
      let setSeen = false;
      for (const item of items) {
        const up = item.toUpperCase();
        if (up === "UID") add(`UID ${row.uid}`);
        else if (up === "FLAGS") { flagsAt = parts.length; add(`FLAGS ${flagList(row, sel.box.kind)}`); }
        else if (up === "MODSEQ") add(`MODSEQ (${row.modseq})`);
        else if (up === "INTERNALDATE") add(`INTERNALDATE "${imapDate(row.receivedAt)}"`);
        else if (up === "RFC822.SIZE") add(`RFC822.SIZE ${raw ? raw.length : row.sizeBytes}`);
        else if (up === "ENVELOPE") add("ENVELOPE ", ...envelope(tree()));
        else if (up === "BODYSTRUCTURE") add("BODYSTRUCTURE ", ...bodyStructure(tree(), true));
        else if (up === "BODY") add("BODY ", ...bodyStructure(tree(), false));
        else if (up === "RFC822") { add("RFC822 ", iliteral(raw!)); setSeen = true; }
        else if (up === "RFC822.HEADER") add("RFC822.HEADER ", iliteral(tree().header));
        else if (up === "RFC822.TEXT") { add("RFC822.TEXT ", iliteral(tree().body)); setSeen = true; }
        else {
          const m = /^BODY(\.PEEK)?\[([^\]]*)\](?:<(\d+)(?:\.(\d+))?>)?$/i.exec(item);
          if (!m) throw new ParseError(`Unknown fetch item ${item}`);
          let data = this.section(tree(), raw!, m[2]!);
          let label = `BODY[${m[2]!.toUpperCase()}]`;
          if (m[3] !== undefined) {
            const start = Number(m[3]);
            data = data.subarray(start, m[4] !== undefined ? start + Number(m[4]) : undefined);
            label += `<${start}>`;
          }
          add(`${label} `, iliteral(data));
          if (!m[1]) setSeen = true;
        }
      }
      if (setSeen && !row.seen && !sel.readOnly) {
        // Reading the body marks it seen; report the new flags in the same response.
        markSeen.push(row.uid);
        const f = Buffer.from(`FLAGS ${flagList({ ...row, seen: true }, sel.box.kind)}`);
        if (flagsAt >= 0) parts[flagsAt] = f; else parts.push(f);
      }
      const joined: (string | Buffer)[] = [`* ${seq} FETCH (`];
      parts.forEach((p, i) => { if (i) joined.push(" "); joined.push(p); });
      joined.push(")\r\n");
      this.write(joinParts(joined));
      await this.drained();
    }
    if (markSeen.length) {
      await store.storeFlags(sel.box, markSeen, "add", ["\\Seen"]);
      for (const u of markSeen) { const s = sel.snap[this.seqOf(u) - 1]; if (s) s.seen = true; }
    }
    this.write(`${tag} OK FETCH completed\r\n`);
  }

  private section(root: MimePart, raw: Buffer, spec: string): Buffer {
    const s = spec.trim();
    if (!s) return raw;
    const m = /^((?:\d+\.)*\d+)?\.?(HEADER\.FIELDS\.NOT|HEADER\.FIELDS|HEADER|TEXT|MIME)?\s*(?:\((.*)\))?$/i.exec(s);
    if (!m) throw new ParseError("Bad section");
    const path = m[1] ? m[1].split(".").map(Number) : [];
    const what = (m[2] ?? "").toUpperCase();
    let part = path.length ? findPart(root, path) : root;
    if (!part) return Buffer.alloc(0);
    if (!what) return path.length ? part.body : raw;
    if (what === "MIME") return part.header;
    if (path.length && part.message) part = part.message; // HEADER / TEXT of an attached message
    if (what === "TEXT") return part.body;
    if (what === "HEADER") return part.header;
    const fields = (m[3] ?? "").split(/\s+/).map((f) => f.replace(/^"|"$/g, "")).filter(Boolean);
    return headerFields(part.header, fields, what === "HEADER.FIELDS.NOT");
  }

  // ---------------------------------------------------------------- SEARCH
  private parseSearch(toks: Tok[], byUidSet: (s: string, uid: boolean) => number[]): store.Crit {
    let i = 0;
    const next = () => toks[i++];
    const str = () => tv(next());
    const one = (): store.Crit => {
      const t = next();
      if (!t) throw new ParseError("Incomplete search");
      if (t.t === "list") return { k: "and", cs: this.parseSearchList(t.v, byUidSet) };
      const k = tv(t).toUpperCase();
      const text = (field: "from" | "to" | "cc" | "bcc" | "subject" | "body" | "text"): store.Crit => ({ k: "text", field, value: str() });
      const date = (which: "internal" | "sent", op: "before" | "on" | "since"): store.Crit => ({ k: "date", which, op, date: parseDate(str()) });
      switch (k) {
        case "ALL": case "OLD": return { k: "all" };
        case "RECENT": return { k: "none" };
        case "KEYWORD": case "UNKEYWORD": return { k: "keyword", keyword: str(), not: k === "UNKEYWORD" };
        case "NEW": case "UNSEEN": return { k: "flag", flag: "seen", not: true };
        case "SEEN": return { k: "flag", flag: "seen", not: false };
        case "ANSWERED": case "UNANSWERED": return { k: "flag", flag: "answered", not: k.startsWith("UN") };
        case "FLAGGED": case "UNFLAGGED": return { k: "flag", flag: "flagged", not: k.startsWith("UN") };
        case "DELETED": case "UNDELETED": return { k: "flag", flag: "deleted", not: k.startsWith("UN") };
        case "DRAFT": case "UNDRAFT": return { k: "flag", flag: "draft", not: k.startsWith("UN") };
        case "FROM": return text("from"); case "TO": return text("to"); case "CC": return text("cc"); case "BCC": return text("bcc");
        case "SUBJECT": return text("subject"); case "BODY": return text("body"); case "TEXT": return text("text");
        case "HEADER": { const name = str(); return { k: "header", name, value: str() }; }
        case "BEFORE": return date("internal", "before"); case "ON": return date("internal", "on"); case "SINCE": return date("internal", "since");
        case "SENTBEFORE": return date("sent", "before"); case "SENTON": return date("sent", "on"); case "SENTSINCE": return date("sent", "since");
        case "LARGER": return { k: "size", op: "larger", n: Number(str()) };
        case "SMALLER": return { k: "size", op: "smaller", n: Number(str()) };
        case "NOT": return { k: "not", c: one() };
        case "OR": { const x = one(); return { k: "or", a: x, b: one() }; }
        case "UID": return { k: "uids", uids: byUidSet(str(), true) };
        case "MODSEQ": {
          // MODSEQ [entry-name entry-type] n: the optional entry (per-flag mod-sequences) is accepted and ignored.
          let v = str();
          if (!/^\d+$/.test(v)) { str(); v = str(); }
          if (!/^\d+$/.test(v)) throw new ParseError("Bad MODSEQ");
          this.condstore = true;
          return { k: "modseq", n: Number(v) };
        }
        default:
          if (/^[0-9*:,]+$/.test(k)) return { k: "uids", uids: byUidSet(k, false) };
          throw new ParseError(`Unknown search key ${k}`);
      }
    };
    const out: store.Crit[] = [];
    while (i < toks.length) out.push(one());
    return out.length === 1 ? out[0]! : { k: "and", cs: out };
  }
  private parseSearchList(toks: Tok[], f: (s: string, uid: boolean) => number[]): store.Crit[] {
    const c = this.parseSearch(toks, f);
    return c.k === "and" ? c.cs : [c];
  }

  private async search(tag: string, a: Tok[], byUid: boolean) {
    let toks = a;
    if (tv(toks[0]).toUpperCase() === "CHARSET") toks = toks.slice(2);
    const crit = this.parseSearch(toks.length ? toks : [{ t: "atom", v: "ALL" }], (s, uid) => this.uidsFor(s, uid));
    const res = await store.searchWithModseq(this.sel!.box, crit);
    const hits = new Set(res.uids);
    const out = this.sel!.snap.map((s, i) => (hits.has(s.uid) ? (byUid ? s.uid : i + 1) : 0)).filter(Boolean);
    // RFC 7162: a search with MODSEQ reports the highest mod-sequence of what it found.
    const usedModseq = JSON.stringify(crit).includes('"k":"modseq"');
    const tail = usedModseq && out.length ? ` (MODSEQ ${res.maxModseq})` : "";
    this.write(`* SEARCH${out.length ? " " + out.join(" ") : ""}${tail}\r\n${tag} OK SEARCH completed\r\n`);
  }

  // ---------------------------------------------------------------- STORE / COPY / MOVE / EXPUNGE
  private async storeCmd(tag: string, a: Tok[], byUid: boolean) {
    const sel = this.sel!;
    if (sel.readOnly) throw new AppError("forbidden", "The folder is read-only");
    let uids = this.uidsFor(tv(a[0]), byUid);
    // CONDSTORE: STORE set (UNCHANGEDSINCE n) … changes only messages not changed since n; the rest are reported as MODIFIED.
    let rest = a.slice(1);
    let modified: number[] = [];
    if (rest[0]?.t === "list") {
      const mods = rest[0].v.map(tv);
      const at = mods.findIndex((x) => x.toUpperCase() === "UNCHANGEDSINCE");
      if (at < 0 || !/^\d+$/.test(mods[at + 1] ?? "")) throw new ParseError("Bad STORE modifier");
      const limit = Number(mods[at + 1]);
      this.condstore = true;
      const now = new Map((await store.snapshot(sel.box.folderId!)).map((s) => [s.uid, s.modseq]));
      modified = uids.filter((u) => (now.get(u) ?? 0) > limit);
      uids = uids.filter((u) => !modified.includes(u));
      rest = rest.slice(1);
    }
    const what = tv(rest[0]).toUpperCase();
    const m = /^([+-]?)FLAGS(\.SILENT)?$/.exec(what);
    if (!m) throw new ParseError("Bad STORE");
    const flags = rest[1]?.t === "list" ? rest[1].v.map(tv) : rest.slice(1).map(tv);
    if (uids.length) await store.storeFlags(sel.box, uids, m[1] === "+" ? "add" : m[1] === "-" ? "remove" : "set", flags);
    const fresh = new Map((await store.snapshot(sel.box.folderId!)).map((s) => [s.uid, s]));
    const lines: string[] = [];
    for (const u of uids) {
      const i = this.seqOf(u) - 1;
      const cur = fresh.get(u);
      if (i < 0 || !cur) continue;
      sel.snap[i] = cur;
      // .SILENT drops FLAGS, but with CONDSTORE the new MODSEQ is still reported.
      if (!m[2]) lines.push(`* ${i + 1} FETCH (${byUid ? `UID ${u} ` : ""}FLAGS ${flagList(cur, sel.box.kind)}${this.condstore ? ` MODSEQ (${cur.modseq})` : ""})`);
      else if (this.condstore) lines.push(`* ${i + 1} FETCH (${byUid ? `UID ${u} ` : ""}MODSEQ (${cur.modseq}))`);
    }
    const mod = modified.length ? `[MODIFIED ${modified.map((u) => (byUid ? u : this.seqOf(u))).join(",")}] ` : "";
    this.write((lines.length ? lines.join("\r\n") + "\r\n" : "") + `${tag} OK ${mod}STORE completed\r\n`);
  }

  private async copyMove(tag: string, cmd: string, a: Tok[], byUid: boolean) {
    const sel = this.sel!;
    const uids = this.uidsFor(tv(a[0]), byUid);
    const dst = await this.box(tv(a[1]));
    if (!dst.folderId) throw new AppError("invalid_input", "That folder can't hold messages");
    if (cmd === "MOVE" && sel.readOnly) throw new AppError("forbidden", "The folder is read-only");
    const fresh = await store.refreshBox(dst);
    const pairs = cmd === "MOVE" ? await store.moveMessages(sel.box, uids, dst, this.user!.userId) : await store.copyMessages(sel.box, uids, dst);
    const code = pairs.length ? `[COPYUID ${fresh.uidValidity} ${toSequenceSet(pairs.map(([s]) => s))} ${toSequenceSet(pairs.map(([, d]) => d))}] ` : "";
    if (cmd === "COPY") return this.write(`${tag} OK ${code}COPY completed\r\n`);
    this.write(`* OK ${code}Moved\r\n`);
    this.reportExpunged(pairs.map(([s]) => s));
    this.write(`${tag} OK MOVE completed\r\n`);
  }

  private reportExpunged(uids: number[]) {
    const gone = new Set(uids);
    const lines = this.dropFromSnap((s) => gone.has(s.uid));
    if (lines.length) this.write(lines.join("\r\n") + "\r\n");
  }

  /** Remove messages from the snapshot; the responses are EXPUNGE per message, or one VANISHED with QRESYNC. */
  private dropFromSnap(gone: (s: store.Snap) => boolean): string[] {
    const sel = this.sel!;
    const lines: string[] = [];
    const uids: number[] = [];
    for (let i = sel.snap.length - 1; i >= 0; i--) {
      if (!gone(sel.snap[i]!)) continue;
      uids.push(sel.snap[i]!.uid);
      lines.push(`* ${i + 1} EXPUNGE`);
      sel.snap.splice(i, 1);
      this.seqCache = null;
    }
    if (this.qresync) return uids.length ? [`* VANISHED ${toSequenceSet(uids)}`] : [];
    return lines;
  }

  private async expunge(tag: string, only: number[] | null) {
    const sel = this.sel!;
    if (sel.readOnly) throw new AppError("forbidden", "The folder is read-only");
    const fresh = await store.snapshot(sel.box.folderId!);
    const targets = fresh.filter((s) => s.deleted && (!only || only.includes(s.uid))).map((s) => s.uid);
    const removed = await store.removeMessages(sel.box, targets, this.user!.userId);
    this.reportExpunged(removed);
    this.write(`${tag} OK EXPUNGE completed\r\n`);
  }

  private async append(tag: string, a: Tok[]) {
    const box = await this.box(tv(a[0]));
    let i = 1;
    let flags: string[] = [];
    let date: Date | null = null;
    if (a[i]?.t === "list") flags = (a[i++] as { v: Tok[] }).v.map(tv);
    if (a[i] && a[i]!.t !== "lit") date = parseDate(tv(a[i++]));
    const msg = a[i];
    if (!msg || msg.t !== "lit") throw new ParseError("APPEND needs the message as a literal");
    const uid = await store.appendMessage(box, msg.v, flags, date);
    const fresh = await store.refreshBox(box);
    if (this.sel && this.sel.box.folderId === box.folderId) await this.sync();
    this.write(`${tag} OK ${uid ? `[APPENDUID ${fresh.uidValidity} ${uid}] ` : ""}APPEND completed\r\n`);
  }

  private async idleSync(idle: NonNullable<Session["idle"]>) {
    if (this.closed || this.idle !== idle || !this.sel) return;
    if (this.busy) { setTimeout(() => void this.idleSync(idle).catch(() => undefined), 200); return; }
    this.busy = true;
    try {
      if (this.idle === idle && this.sel) await this.sync();
    } finally {
      this.busy = false;
    }
    if (this.chunks.length || this.buf.length) void this.pump();
  }

  private async startIdle(tag: string) {
    this.write("+ idling\r\n");
    let t: ReturnType<typeof setTimeout> | undefined;
    const mailboxId = this.sel?.box.mailboxId;
    // The look runs under the command lock, like a command: a DONE and the next command wait for it, so a stale
    // look can't land after a later EXPUNGE (and re-add what it removed). Once this IDLE ended, it's dropped.
    let handle: NonNullable<Session["idle"]> | null = null;
    const kick = () => { clearTimeout(t); t = setTimeout(() => { if (handle) void this.idleSync(handle).catch(() => undefined); }, 300); };
    const unsub = await subscribe((ev: StampedEvent) => { if ("mailboxId" in ev && ev.mailboxId === mailboxId) kick(); });
    // fallback if a notification is missed; also where a long IDLE notices the sign-in was revoked
    const poll = setInterval(() => { void this.stillSignedIn(5 * 60_000).then((ok) => { if (ok) kick(); }, () => undefined); }, 120_000);
    const stop = () => { clearTimeout(t); clearInterval(poll); unsub(); };
    // The connection may have gone while subscribing: close() has run already, so nothing else would stop these.
    if (this.closed) { stop(); return; }
    this.idle = handle = { tag, stop };
    this.touch();
  }
}

export function createImapServer(opts: ImapOptions): net.Server {
  const handler = (socket: net.Socket) => { socket.setKeepAlive(true, 60_000); new Session(socket, opts); };
  if (opts.implicitTls) {
    if (!opts.tls) throw new Error("Implicit TLS needs a key and certificate");
    return limitConnections(tls.createServer({ key: opts.tls.key, cert: opts.tls.cert }, handler));
  }
  return limitConnections(net.createServer(handler));
}
