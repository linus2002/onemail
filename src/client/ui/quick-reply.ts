/** The reader's quick reply: building the message body, and the unsent text kept per message while the app is open. */
import { plainQuoteOf, withPlainSignature } from "../mail/plain-signature";

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Typed text as the rich editor writes it: one <div> per line, an empty line as <div><br></div>. */
export function textToHtml(text: string): string {
  return text.replace(/\r\n?/g, "\n").split("\n").map((l) => `<div>${l ? escapeHtml(l) : "<br>"}</div>`).join("");
}

/**
 * The reply's HTML as the composer would send it: the text, the signature (above the quoted message unless the
 * person puts it below) and the quoted message prepared by the server.
 */
export function quickReplyHtml(opts: { text: string; quote: string; signature?: string | null; signatureBelowQuote?: boolean }): string {
  const sig = opts.signature ? `<div data-signature="1"><br>-- <br>${opts.signature}</div>` : "";
  const own = textToHtml(opts.text.replace(/\s+$/, ""));
  return opts.signatureBelowQuote ? `${own}<br>${opts.quote}${sig}` : `${own}${sig}<br>${opts.quote}`;
}

/** The same in plain text: `quote` is the quoted message already as text, `signature` the signature's text. */
export function quickReplyPlain(opts: { text: string; quote: string; signature?: string | null; signatureBelowQuote?: boolean }): string {
  const body = `${opts.text.replace(/\s+$/, "")}\n\n${opts.quote.replace(/^\n+/, "")}`;
  return opts.signature ? withPlainSignature(body, opts.signature, { aboveQuote: !opts.signatureBelowQuote, quote: plainQuoteOf(body) }) : body;
}

/** Unsent quick-reply text, per mailbox and message: kept when another message is opened, gone on reload. */
export type QuickDraft = { text: string; all: boolean };
const drafts = new Map<string, QuickDraft>();
const keyOf = (mailboxId: string, messageId: string) => `${mailboxId}:${messageId}`;
export const getQuickDraft = (mailboxId: string, messageId: string): QuickDraft | undefined => drafts.get(keyOf(mailboxId, messageId));
export function setQuickDraft(mailboxId: string, messageId: string, d: QuickDraft | null) {
  if (d && d.text.trim()) drafts.set(keyOf(mailboxId, messageId), d);
  else drafts.delete(keyOf(mailboxId, messageId));
}
/** Some quick reply has text not sent yet (leaving the page asks first). */
export const hasQuickDrafts = () => [...drafts.values()].some((d) => d.text.trim() !== "");

/** "Ana Lima" → "Ana"; an address → its local part. */
export function firstName(name: string | null | undefined, address: string): string {
  const n = (name ?? "").trim().replace(/^"|"$/g, "");
  if (n && !n.includes("@")) return n.split(/\s+/)[0]!;
  return address.split("@")[0] || address;
}

/** Up to two letters for an avatar: the first letters of the first and last word of the name, else of the address. */
export function initials(name: string | null | undefined, address: string): string {
  const words = (name ?? "").trim().replace(/^"|"$/g, "").split(/\s+/).filter((w) => w && !w.includes("@"));
  if (words.length >= 2) return (words[0]![0]! + words[words.length - 1]![0]!).toUpperCase();
  if (words.length === 1) return words[0]![0]!.toUpperCase();
  return (address[0] ?? "?").toUpperCase();
}
