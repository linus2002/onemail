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

/**
 * Unsent quick-reply text, per mailbox and conversation (conversation view off, or a message on its own: per
 * message), kept when another message is opened, gone on reload. `messageId` is the message the text was started as
 * an answer to, `messageAt` that message's time (ms).
 */
export type QuickDraft = { text: string; all: boolean; messageId?: string; messageAt?: number };
const drafts = new Map<string, QuickDraft>();
const keyOf = (mailboxId: string, key: string) => `${mailboxId}:${key}`;
export const getQuickDraft = (mailboxId: string, key: string): QuickDraft | undefined => drafts.get(keyOf(mailboxId, key));
export function setQuickDraft(mailboxId: string, key: string, d: QuickDraft | null) {
  if (d && d.text.trim()) drafts.set(keyOf(mailboxId, key), d);
  else drafts.delete(keyOf(mailboxId, key));
}
/** The draft kept for a conversation, or one kept under an older key (a single message's id) moved there. */
export function takeQuickDraft(mailboxId: string, key: string, oldKeys: string[]): QuickDraft | undefined {
  const d = getQuickDraft(mailboxId, key);
  if (d) return d;
  for (const k of oldKeys) {
    const old = k !== key ? getQuickDraft(mailboxId, k) : undefined;
    if (old) { setQuickDraft(mailboxId, k, null); setQuickDraft(mailboxId, key, old); return old; }
  }
  return undefined;
}
/**
 * Which message the quick reply answers. `started` is the message the text was begun on, `shown` the newest message
 * shown now. Only a message that is really newer than the one the text was begun on takes over (and the reply says
 * so); otherwise the reply still answers the message it was begun on.
 */
export function quickReplyTarget(started: { id: string; at?: number }, shown: { id: string; at: number }, hasText: boolean): { id: string; newer: boolean } {
  if (!hasText || started.id === shown.id) return { id: shown.id, newer: false };
  const newer = started.at === undefined || shown.at > started.at;
  return { id: newer ? shown.id : started.id, newer };
}

/** r / a in the mail app while a quick reply has text: the event that moves that text into the full composer. */
export const QUICK_REPLY_HANDOFF = "relaymail:quick-reply-handoff";
/** Asks the open quick reply to carry its text into the full composer; false when there is no quick reply with text. */
export function handOffToQuickReply(mode: "reply" | "reply_all"): boolean {
  if (typeof window === "undefined") return false;
  return !window.dispatchEvent(new CustomEvent(QUICK_REPLY_HANDOFF, { detail: { mode }, cancelable: true }));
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

type Addr = { address: string };
type ReplyInfo = {
  direction: string; fromAddress: string | null; replyTo: Addr[]; toList: Addr[]; ccList: Addr[];
  smime?: { request?: { sign: boolean; encrypt: boolean }; status?: { encrypted?: unknown; signed?: unknown } } | null;
  pgp?: { request?: { sign: boolean; encrypt: boolean }; status?: { encrypted?: unknown; signed?: unknown } } | null;
};

/**
 * Whether "Reply all" would reach anyone a plain reply doesn't: someone on To/Cc besides the sender and the
 * mailbox's own addresses. A reply to my own sent message goes to its first recipient, so there it takes two.
 */
export function replyAllUseful(m: ReplyInfo, ownAddresses: string[]): boolean {
  const lc = (a: string | null | undefined) => (a ?? "").trim().toLowerCase();
  const skip = new Set(ownAddresses.map(lc));
  if (m.direction === "inbound") { skip.add(lc(m.fromAddress)); for (const r of m.replyTo) skip.add(lc(r.address)); }
  const others = new Set([...m.toList, ...m.ccList].map((a) => lc(a.address)).filter((a) => a && !skip.has(a)));
  return m.direction === "inbound" ? others.size > 0 : others.size > 1;
}

/**
 * A signed or encrypted message (S/MIME or OpenPGP): the quick reply would quote it in clear and send unsigned, so
 * such replies go through the full composer, which offers signing and encryption.
 */
export const isProtectedMessage = (m: ReplyInfo): boolean =>
  [m.smime, m.pgp].some((x) => Boolean(x?.status?.encrypted || x?.status?.signed || x?.request?.encrypt || x?.request?.sign));
