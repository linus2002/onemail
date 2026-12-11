/**
 * The composer's own signature in a plain-text message ("-- " on a line of its own, then the signature).
 * A reply or forward also carries the quoted message, whose signature has the same "-- " line: that one is
 * part of the quote and must never be taken for the composer's (the default signature would be skipped, and
 * choosing a signature would replace the quoted one and cut off everything after it).
 */

/** Where the quoted message starts: its "On …, … wrote:" line, a "> " line or the forwarded-message header. */
export const PLAIN_QUOTE = /\n(?:On .{4,200} wrote:\n|>|-{5,} Forwarded message)/;
const SIG_LINE = /(^|\n)-- \n/;

/**
 * Where the quoted message (starting at `q`, from PLAIN_QUOTE) ends, or -1 when that can't be told. `quote`:
 * the quoted text as the composer first had it (a new reply or forward), found again as it is; otherwise the
 * last "> " line ends it (a quote without those, e.g. a forwarded message, has no end that can be told).
 */
function plainQuoteEnd(body: string, q: number, quote?: string | null): number {
  if (quote) {
    const i = body.indexOf(quote, q);
    if (i >= 0) return i + quote.length;
  }
  const re = /(^|\n)>[^\n]*(\n|$)/g;
  let end = -1;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    if (m.index >= q) end = m.index + m[0].length;
    if (m[2] === "\n") re.lastIndex--; // the next "> " line starts on that newline
  }
  return end;
}

/** The last "-- " line in body[from…] (one at `from` only when a line starts there), or -1. */
function lastSigLine(body: string, from: number): number {
  let at = -1;
  if (body.startsWith("-- \n", from) && (from === 0 || body[from - 1] === "\n")) at = from;
  for (let i = body.indexOf("\n-- \n", from); i >= 0; i = body.indexOf("\n-- \n", i + 1)) at = i + 1;
  return at;
}

/**
 * Where the composer's signature starts (its "-- " line), or -1. Text above the quoted message is searched
 * first; below it, only text after the quote's end: `own` (the signature block the composer put in), else the
 * last "-- " line there. Nothing inside the quote is ever taken. `quote`: see plainQuoteEnd.
 */
export function plainSignatureAt(body: string, own?: string | null, quote?: string | null): number {
  const q = body.search(PLAIN_QUOTE);
  const head = q < 0 ? body : body.slice(0, q + 1);
  const m = SIG_LINE.exec(head);
  if (m) return m.index + m[1]!.length;
  if (q < 0) return -1;
  const end = plainQuoteEnd(body, q, quote);
  if (end >= 0) {
    if (own) {
      const i = body.lastIndexOf(own);
      if (i >= end && (i === 0 || body[i - 1] === "\n")) return i;
    }
    return lastSigLine(body, end);
  }
  // Where the quote ends can't be told: only the exact block the composer put below it.
  if (own) {
    const i = body.lastIndexOf(own);
    if (i > q && body[i - 1] === "\n") return i;
  }
  return -1;
}

/**
 * Puts the signature (`sig`, plain text; "" takes it out) in place of the composer's current one, or else
 * above the quoted message (`aboveQuote`: a reply with the signature above the quote) or at the end.
 */
export function withPlainSignature(body: string, sig: string, opts: { aboveQuote: boolean; own?: string | null; quote?: string | null }): string {
  const block = sig ? `-- \n${sig}\n` : "";
  const at = plainSignatureAt(body, opts.own, opts.quote);
  if (at >= 0) {
    // The old signature runs to the quoted message (or the end).
    const q = body.slice(at).search(PLAIN_QUOTE);
    const end = q < 0 ? body.length : at + q + 1;
    return body.slice(0, at) + block + (q < 0 ? "" : "\n") + body.slice(end);
  }
  if (!block) return body;
  const q = opts.aboveQuote ? body.search(PLAIN_QUOTE) : -1;
  if (q >= 0) return `${body.slice(0, q).replace(/\s+$/, "")}\n\n${block}\n${body.slice(q + 1)}`;
  return `${body.replace(/\s+$/, "")}\n\n${block}`;
}

/** The signature block as withPlainSignature writes it (to find it again later). */
export const plainSignatureBlock = (sig: string) => (sig ? `-- \n${sig}\n` : "");

/**
 * The quoted message of a plain-text body as the composer starts with it (everything from the quote on), or null.
 * Without trailing whitespace: a signature put at the end trims the body's end first, so it would no longer be found.
 */
export function plainQuoteOf(body: string): string | null {
  const q = body.search(PLAIN_QUOTE);
  return q < 0 ? null : body.slice(q + 1).replace(/\s+$/, "") || null;
}
