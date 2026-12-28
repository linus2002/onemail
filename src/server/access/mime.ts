/**
 * Pure helpers for the IMAP server: modified UTF-7 folder names (RFC 3501
 * §5.1.3), IMAP string/sequence-set encoding, and a small MIME structure
 * parser for BODYSTRUCTURE, ENVELOPE and BODY[section] fetches. Everything
 * works on raw bytes (latin1) so sizes and offsets match what clients expect.
 */
import addressparser from "nodemailer/lib/addressparser";

// ---------------------------------------------------------------- modified UTF-7
export function encodeMUtf7(s: string): string {
  let out = "", buf = "";
  const flush = () => {
    if (!buf) return;
    const bytes = Buffer.alloc(buf.length * 2);
    for (let i = 0; i < buf.length; i++) bytes.writeUInt16BE(buf.charCodeAt(i), i * 2);
    out += "&" + bytes.toString("base64").replace(/=+$/, "").replace(/\//g, ",") + "-";
    buf = "";
  };
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    if (ch.length === 1 && c >= 0x20 && c <= 0x7e) { flush(); out += ch === "&" ? "&-" : ch; } else buf += ch;
  }
  flush();
  return out;
}

export function decodeMUtf7(s: string): string {
  return s.replace(/&([^-]*)-/g, (_m, b64: string) => {
    if (!b64) return "&";
    const bytes = Buffer.from(b64.replace(/,/g, "/"), "base64");
    let r = "";
    for (let i = 0; i + 1 < bytes.length; i += 2) r += String.fromCharCode(bytes.readUInt16BE(i));
    return r;
  });
}

// ---------------------------------------------------------------- IMAP output encoding
/** An IMAP string: NIL, quoted, or a literal for anything with CR/LF, 8-bit bytes or quotes-heavy content. */
export function istr(v: string | null | undefined): string | Buffer {
  if (v === null || v === undefined) return "NIL";
  if (/[\r\n\x00\x80-\uffff]/.test(v) || v.length > 900) { const b = Buffer.from(v, "utf8"); return Buffer.concat([Buffer.from(`{${b.length}}\r\n`), b]); }
  return `"${v.replace(/(["\\])/g, "\\$1")}"`;
}
export function iliteral(b: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`{${b.length}}\r\n`), b]);
}
/** Join tokens (strings or literal buffers) into one buffer. */
export function joinParts(parts: (string | Buffer)[]): Buffer {
  return Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "utf8") : p)));
}

// ---------------------------------------------------------------- sequence sets
/** Parse "1:3,7,9:*" into ranges; `max` resolves "*". Empty mailboxes give no matches (except per RFC for UID n:*). */
export function parseSequenceSet(set: string, max: number): [number, number][] {
  if (!/^[0-9*:,]+$/.test(set)) throw new Error("Invalid sequence set");
  return set.split(",").map((part) => {
    const [a, b] = part.split(":") as [string, string | undefined];
    const n = (x: string) => (x === "*" ? max : Number(x));
    const lo = n(a), hi = b === undefined ? lo : n(b);
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || hi < 0) throw new Error("Invalid sequence set");
    return [Math.min(lo, hi), Math.max(lo, hi)];
  });
}
export const inSet = (ranges: [number, number][], v: number) => ranges.some(([lo, hi]) => v >= lo && v <= hi);

/** Compact a sorted list of numbers as a sequence set ("1:3,5"). */
export function toSequenceSet(nums: number[]): string {
  const s = [...nums].sort((x, y) => x - y);
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    const start = s[i]!;
    while (i + 1 < s.length && s[i + 1] === s[i]! + 1) i++;
    out.push(start === s[i] ? String(start) : `${start}:${s[i]}`);
  }
  return out.join(",");
}

// ---------------------------------------------------------------- MIME structure
export interface MimePart {
  header: Buffer;            // raw header block including the blank line
  body: Buffer;              // raw body bytes
  headers: [string, string][]; // unfolded (lowercased name, value)
  type: string; subtype: string; params: Record<string, string>;
  disposition: { type: string; params: Record<string, string> } | null;
  encoding: string; id: string | null; description: string | null;
  children: MimePart[];      // multipart
  message: MimePart | null;  // message/rfc822
}

const CRLFCRLF = Buffer.from("\r\n\r\n"), LFLF = Buffer.from("\n\n");
/** Finds the blank line by byte search: no copy of the (possibly huge) body. */
function splitHeader(buf: Buffer): { header: Buffer; body: Buffer } {
  if (buf[0] === 13 && buf[1] === 10) return { header: buf.subarray(0, 2), body: buf.subarray(2) };
  let i = buf.indexOf(CRLFCRLF), sep = 4;
  const j = buf.indexOf(LFLF);
  if (i < 0 || (j >= 0 && j < i)) { i = j; sep = 2; }
  if (i < 0) return { header: buf, body: Buffer.alloc(0) };
  return { header: buf.subarray(0, i + sep), body: buf.subarray(i + sep) };
}

function parseHeaders(header: Buffer): [string, string][] {
  const out: [string, string][] = [];
  for (const line of header.toString("latin1").replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const k = line.indexOf(":");
    if (k > 0) out.push([line.slice(0, k).trim().toLowerCase(), line.slice(k + 1).trim()]);
  }
  return out;
}

/** "text/plain; charset=utf-8; name=\"a b\"" → value + params (RFC 2231 continuations are joined, not decoded). */
export function parseParams(v: string): { value: string; params: Record<string, string> } {
  const parts: string[] = [];
  let cur = "", q = false;
  for (const ch of v) {
    if (ch === '"') q = !q;
    if (ch === ";" && !q) { parts.push(cur); cur = ""; } else cur += ch;
  }
  parts.push(cur);
  const params: Record<string, string> = {};
  for (const p of parts.slice(1)) {
    const k = p.indexOf("=");
    if (k < 0) continue;
    params[p.slice(0, k).trim().toLowerCase()] = p.slice(k + 1).trim().replace(/^"(.*)"$/s, "$1").replace(/\\(.)/g, "$1");
  }
  return { value: parts[0]!.trim().toLowerCase(), params };
}

/** Parts nested deeper than this are treated as opaque leaves, so a message nested thousands deep can't stall the server. */
export const MAX_MIME_DEPTH = 50;

export function parseMime(buf: Buffer, defaultType = "text/plain", depth = 0): MimePart {
  const { header, body } = splitHeader(buf);
  const headers = parseHeaders(header);
  const get = (n: string) => headers.find(([k]) => k === n)?.[1];
  const ct = parseParams(get("content-type") ?? defaultType);
  let [type, subtype] = ct.value.split("/") as [string, string | undefined];
  if (!type || !subtype) { type = "text"; subtype = "plain"; }
  // Too deep: keep the type but don't look inside (a multipart without children, a message without a parsed body).
  if (depth >= MAX_MIME_DEPTH && (type === "multipart" || type === "message")) { type = "application"; subtype = "octet-stream"; }
  const disp = get("content-disposition");
  const part: MimePart = {
    header, body, headers, type, subtype, params: ct.params,
    disposition: disp ? (({ value, params }) => ({ type: value, params }))(parseParams(disp)) : null,
    encoding: (get("content-transfer-encoding") ?? "7bit").toLowerCase(), id: get("content-id") ?? null, description: get("content-description") ?? null,
    children: [], message: null,
  };
  if (type === "multipart" && ct.params.boundary) {
    // Byte search on the body itself (Buffer.indexOf), never a string copy of it per level.
    const marker = Buffer.from(`--${ct.params.boundary}`, "latin1");
    const nlMarker = Buffer.concat([Buffer.from("\n"), marker]);
    const pieces: Buffer[] = [];
    let pos = body.indexOf(marker);
    while (pos >= 0) {
      let start = body.indexOf(10, pos);
      if (start < 0) break;
      start += 1;
      if (body[pos + marker.length] === 45 && body[pos + marker.length + 1] === 45) break; // closing "--boundary--"
      let next = body.indexOf(nlMarker, start);
      if (next < 0) next = body.length;
      const end = next > start && body[next - 1] === 13 ? next - 1 : next;
      pieces.push(body.subarray(start, end));
      pos = next < body.length ? next + 1 : -1;
    }
    part.children = pieces.map((p) => parseMime(p, subtype === "digest" ? "message/rfc822" : "text/plain", depth + 1));
  } else if (type === "message" && subtype === "rfc822") {
    part.message = parseMime(body, "text/plain", depth + 1);
  }
  return part;
}

/**
 * A few recently parsed messages, so a client fetching BODYSTRUCTURE and then each section doesn't load and
 * parse the same message again per command. Bounded by count and by total bytes held.
 */
const treeCache = new Map<string, { raw: Buffer; tree: MimePart | null }>();
const TREE_CACHE_ENTRIES = 16, TREE_CACHE_BYTES = 64 * 1024 * 1024;
export function cachedRaw(key: string): Buffer | null {
  const hit = treeCache.get(key);
  if (!hit) return null;
  treeCache.delete(key); treeCache.set(key, hit); // most recently used last
  return hit.raw;
}
export function parseMimeCached(key: string, raw: Buffer): MimePart {
  let hit = treeCache.get(key);
  if (!hit || hit.raw !== raw) hit = { raw, tree: null };
  hit.tree ??= parseMime(raw);
  treeCache.delete(key); treeCache.set(key, hit);
  let bytes = 0;
  for (const v of treeCache.values()) bytes += v.raw.length;
  for (const [k, v] of treeCache) {
    if (treeCache.size <= 1 || (treeCache.size <= TREE_CACHE_ENTRIES && bytes <= TREE_CACHE_BYTES)) break;
    treeCache.delete(k); bytes -= v.raw.length;
  }
  return hit.tree;
}

/** Find a numeric section ("1", "2.3") the way IMAP numbers parts. */
export function findPart(root: MimePart, path: number[]): MimePart | null {
  let cur: MimePart = root;
  for (const n of path) {
    const host = cur.message && cur !== root ? cur.message : cur;
    if (host.type === "multipart") {
      const c = host.children[n - 1];
      if (!c) return null;
      cur = c;
    } else {
      if (n !== 1) return null;
      cur = host; // a non-multipart message's part 1 is its body
    }
  }
  return cur;
}

const lineCount = (b: Buffer) => { let n = 0; for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) n++; return n; };
const plist = (p: Record<string, string>): (string | Buffer)[] => {
  const keys = Object.keys(p);
  if (!keys.length) return ["NIL"];
  const out: (string | Buffer)[] = ["("];
  keys.forEach((k, i) => { if (i) out.push(" "); out.push(istr(k.toUpperCase()), " ", istr(p[k]!)); });
  out.push(")");
  return out;
};

function addrList(v: string | undefined): (string | Buffer)[] {
  if (!v) return ["NIL"];
  const list = addressparser(v, { flatten: true }) as { name?: string; address?: string }[];
  if (!list.length) return ["NIL"];
  const out: (string | Buffer)[] = ["("];
  for (const a of list) {
    const [mbox, host] = (a.address ?? "").split("@");
    out.push("(", istr(a.name || null), " NIL ", istr(mbox || null), " ", istr(host || null), ")");
  }
  out.push(")");
  return out;
}

export function envelope(p: MimePart): (string | Buffer)[] {
  const get = (n: string) => p.headers.find(([k]) => k === n)?.[1];
  const from = get("from");
  return ["(", istr(get("date") ?? null), " ", istr(get("subject") ?? null), " ", ...addrList(from), " ", ...addrList(get("sender") ?? from), " ", ...addrList(get("reply-to") ?? from), " ",
    ...addrList(get("to")), " ", ...addrList(get("cc")), " ", ...addrList(get("bcc")), " ", istr(get("in-reply-to") ?? null), " ", istr(get("message-id") ?? null), ")"];
}

/** BODY / BODYSTRUCTURE (extensible when ext = true). */
export function bodyStructure(p: MimePart, ext: boolean): (string | Buffer)[] {
  const disp = (): (string | Buffer)[] => (p.disposition ? ["(", istr(p.disposition.type.toUpperCase()), " ", ...plist(p.disposition.params), ")"] : ["NIL"]);
  if (p.type === "multipart") {
    const out: (string | Buffer)[] = ["("];
    for (const c of p.children) out.push(...bodyStructure(c, ext));
    if (!p.children.length) out.push(...bodyStructure({ ...p, type: "text", subtype: "plain", params: {}, children: [] }, ext));
    out.push(" ", istr(p.subtype.toUpperCase()));
    if (ext) out.push(" ", ...plist(Object.fromEntries(Object.entries(p.params))), " ", ...disp(), " NIL NIL");
    out.push(")");
    return out;
  }
  const out: (string | Buffer)[] = ["(", istr(p.type.toUpperCase()), " ", istr(p.subtype.toUpperCase()), " ", ...plist(p.params), " ", istr(p.id), " ", istr(p.description), " ", istr(p.encoding.toUpperCase()), " ", String(p.body.length)];
  if (p.type === "text") out.push(" ", String(lineCount(p.body)));
  if (p.type === "message" && p.subtype === "rfc822" && p.message) out.push(" ", ...envelope(p.message), " ", ...bodyStructure(p.message, ext), " ", String(lineCount(p.body)));
  if (ext) out.push(" NIL ", ...disp(), " NIL NIL");
  out.push(")");
  return out;
}

/** Header block restricted to (or without) the given field names, ending with the blank line. */
export function headerFields(header: Buffer, fields: string[], not: boolean): Buffer {
  const want = new Set(fields.map((f) => f.toLowerCase()));
  const lines = header.toString("latin1").split(/(?<=\n)/);
  const out: string[] = [];
  let keep = false;
  for (const line of lines) {
    if (/^\r?\n$/.test(line)) break;
    if (/^[ \t]/.test(line)) { if (keep) out.push(line); continue; }
    const name = line.slice(0, Math.max(0, line.indexOf(":"))).trim().toLowerCase();
    keep = want.has(name) !== not;
    if (keep) out.push(line);
  }
  return Buffer.from(out.join("") + "\r\n", "latin1");
}
