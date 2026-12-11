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
 * Where the composer's signature starts (its "-- " line), or -1. Only text above the quoted message is
 * searched; with the signature placed below the quote (`own`: the signature block the composer put in), the
 * last copy of that block after the quote is it.
 */
export function plainSignatureAt(body: string, own?: string | null): number {
  const q = body.search(PLAIN_QUOTE);
  const head = q < 0 ? body : body.slice(0, q + 1);
  const m = SIG_LINE.exec(head);
  if (m) return m.index + m[1]!.length;
  if (q >= 0 && own) {
    const i = body.lastIndexOf(own);
    if (i > q && body[i - 1] === "\n") return i;
  }
  return -1;
}

/**
 * Puts the signature (`sig`, plain text; "" takes it out) in place of the composer's current one, or else
 * above the quoted message (`aboveQuote`: a reply with the signature above the quote) or at the end.
 */
export function withPlainSignature(body: string, sig: string, opts: { aboveQuote: boolean; own?: string | null }): string {
  const block = sig ? `-- \n${sig}\n` : "";
  const at = plainSignatureAt(body, opts.own);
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
