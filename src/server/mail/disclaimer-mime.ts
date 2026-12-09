/**
 * Domain disclaimers for mail written in a mail app (SMTP submission). The web composer adds the
 * disclaimer to the HTML before the message is built; mail apps hand us finished MIME, so here the
 * disclaimer is added to the first text/plain and first text/html body parts:
 *   - each changed part is decoded (7bit/8bit/quoted-printable/base64, its charset) and re-encoded
 *     as UTF-8 base64; everything else (other parts, attachments, preamble, epilogue) is kept byte for byte;
 *   - attachments (Content-Disposition: attachment, or a file name) and attached messages are never changed;
 *   - signed or encrypted mail (multipart/signed, multipart/encrypted, S/MIME application/pkcs7-mime)
 *     is sent unchanged, because changing it would break the signature;
 *   - a part in a charset the runtime can't decode is left as it is.
 * Strings are handled as latin1 so every byte maps to one character and survives untouched.
 */
import { disclaimerHtml } from "./compose-service";

type Ct = { type: string; params: Record<string, string> };
/** text: added to text/plain parts; block: the HTML added to text/html parts. */
type State = { plain: boolean; html: boolean; text: string; block: string };

function splitEntity(s: string): { head: string; body: string } {
  const lead = /^\r?\n/.exec(s);
  if (lead) return { head: "", body: s.slice(lead[0].length) }; // no headers at all
  const m = /\r?\n\r?\n/.exec(s);
  if (!m) return { head: s, body: "" };
  return { head: s.slice(0, m.index), body: s.slice(m.index + m[0].length) };
}

function header(head: string, name: string): string | null {
  const re = new RegExp(`^${name}:[ \\t]*((?:.*)(?:\\r?\\n[ \\t].*)*)`, "im");
  const m = re.exec(head);
  return m ? m[1]!.replace(/\r?\n[ \t]+/g, " ").trim() : null;
}

function parseCt(v: string | null): Ct {
  if (!v) return { type: "text/plain", params: {} };
  const [type, ...rest] = v.split(";");
  const params: Record<string, string> = {};
  const re = /([^=\s;]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^;\s]*)/g;
  for (const m of rest.join(";").matchAll(re)) params[m[1]!.toLowerCase()] = m[2]!.startsWith('"') ? m[2]!.slice(1, -1).replace(/\\(.)/g, "$1") : m[2]!;
  return { type: type!.trim().toLowerCase(), params };
}

const SEALED = new Set(["multipart/signed", "multipart/encrypted", "application/pkcs7-mime", "application/x-pkcs7-mime"]);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function qpDecode(body: string): Buffer {
  const s = body.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else out.push(s.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

function decodeText(bytes: Buffer, charset: string): string | null {
  try { return new TextDecoder(charset.toLowerCase() === "us-ascii" ? "utf-8" : charset).decode(bytes); }
  catch { return null; }
}

const base64Lines = (b: Buffer) => b.toString("base64").replace(/.{1,76}/g, "$&\r\n").replace(/\r\n$/, "");

/** Remove the Content-Type and Content-Transfer-Encoding headers (folded lines included). */
const withoutContentHeaders = (head: string) =>
  head.replace(/^(content-type|content-transfer-encoding):.*(?:\r?\n[ \t].*)*(?:\r?\n|$)/gim, "").replace(/\r?\n$/, "");

function rewriteLeaf(head: string, body: string, ct: Ct, kind: "plain" | "html", st: State, top: boolean): string | null {
  const cte = (header(head, "content-transfer-encoding") ?? "7bit").toLowerCase();
  const bytes = cte === "base64" ? Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ""), "base64") : cte === "quoted-printable" ? qpDecode(body) : Buffer.from(body, "latin1");
  const text = decodeText(bytes, ct.params.charset ?? "us-ascii");
  if (text === null) return null;
  let out: string;
  if (kind === "plain") out = `${text.replace(/\s+$/, "")}\r\n\r\n${st.text.replace(/\r?\n/g, "\r\n")}\r\n`;
  else {
    const block = st.block;
    const at = text.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
    out = at >= 0 ? text.slice(0, at) + block + text.slice(at) : text + block;
  }
  const rest = withoutContentHeaders(head);
  const mimeVersion = top && !/^mime-version:/im.test(head) ? ["MIME-Version: 1.0"] : [];
  const newHead = [...(rest ? [rest] : []), ...mimeVersion, `Content-Type: ${ct.type}; charset=utf-8`, "Content-Transfer-Encoding: base64"].join("\r\n");
  // Buffer → latin1 string keeps the encoded bytes as they are.
  return `${newHead}\r\n\r\n${base64Lines(Buffer.from(out, "utf8"))}`;
}

function transform(s: string, st: State, top: boolean): string {
  const { head, body } = splitEntity(s);
  const ct = parseCt(header(head, "content-type"));
  if (SEALED.has(ct.type)) return s;
  if (ct.type.startsWith("multipart/")) {
    const b = ct.params.boundary;
    if (!b) return s;
    const re = new RegExp(`(?:^|\\r?\\n)--${escapeRe(b)}(--)?[ \\t]*(?=\\r?\\n|$)`, "g");
    const marks = [...body.matchAll(re)];
    if (!marks.length) return s;
    let out = body.slice(0, marks[0]!.index); // preamble
    for (let i = 0; i < marks.length; i++) {
      const m = marks[i]!;
      out += m[0];
      const start = m.index + m[0].length;
      if (m[1] || i === marks.length - 1) { out += body.slice(start); break; } // closing delimiter: epilogue as is
      const part = body.slice(start, marks[i + 1]!.index);
      const lead = /^\r?\n/.exec(part)?.[0] ?? "";
      out += lead + transform(part.slice(lead.length), st, false);
    }
    return s.slice(0, s.length - body.length) + out;
  }
  const disp = header(head, "content-disposition") ?? "";
  const isFile = /^\s*attachment/i.test(disp) || /filename\s*\*?=/i.test(disp) || "name" in ct.params;
  const kind = ct.type === "text/plain" ? "plain" : ct.type === "text/html" ? "html" : null;
  if (!kind || isFile || st[kind]) return s;
  const rewritten = rewriteLeaf(head, body, ct, kind, st, top);
  if (rewritten === null) return s;
  st[kind] = true;
  return rewritten;
}

/** Add the disclaimer text to raw MIME. `added` is false when nothing could be changed (sealed mail, no text part). */
export function addDisclaimerToMime(raw: Buffer, disclaimer: string): { raw: Buffer; added: boolean } {
  return addFooterToMime(raw, disclaimer.trim(), disclaimerHtml(disclaimer.trim()));
}

/** Add a footer to raw MIME: `text` to the first text/plain part, `html` to the first text/html part (same rules as the disclaimer). */
export function addFooterToMime(raw: Buffer, text: string, html: string): { raw: Buffer; added: boolean } {
  const st: State = { plain: false, html: false, text: text.trim(), block: html };
  if (!st.text) return { raw, added: false };
  const out = transform(raw.toString("latin1"), st, true);
  if (!st.plain && !st.html) return { raw, added: false };
  return { raw: Buffer.from(out, "latin1"), added: true };
}
