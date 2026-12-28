/**
 * Suspicious link warnings: links in received mail that are likely to mislead are marked in the message HTML,
 * and the reader (client/mail/PhishingProtection.tsx) asks before opening them: "This link goes to X, not Y".
 * Nothing is fetched: the check reads the link and its text only, when the message is shown.
 *
 * A link is marked (data-link-warn, with data-link-host / data-link-shown for the question) when:
 *  - mismatch: its text is a web address or domain, and the link goes to another domain;
 *  - ip: it goes to a numeric internet address instead of a name;
 *  - lookalike: it goes to a domain made to look like one of the organization's own (lookalike.ts);
 *  - punycode: its domain is written with international characters that can imitate others (xn--);
 *  - shortener: it goes through a link shortener, which hides where it leads.
 * Links to the organization's own domains are never marked. In mail from the organization itself or from a sender
 * whose domain passed DMARC ("verified"), the low-risk kinds (shortener, punycode) are left alone.
 *
 * Runs before safe-links.ts rewrites the addresses (it keeps the other attributes), on HTML already sanitized.
 */
import { domainToASCII } from "node:url";
import { baseDomain, looksLike, readableHost } from "./lookalike";

export type LinkWarning = { kind: "mismatch" | "ip" | "lookalike" | "punycode" | "shortener"; host: string; shown?: string };
const LOW_RISK = new Set<LinkWarning["kind"]>(["shortener", "punycode"]);

export const SHORTENERS = new Set([
  "bit.ly", "bitly.com", "tinyurl.com", "t.co", "goo.gl", "ow.ly", "is.gd", "buff.ly", "rebrand.ly", "cutt.ly", "shorturl.at",
  "tiny.cc", "rb.gy", "s.id", "t.ly", "bl.ink", "short.io", "tiny.one", "v.gd", "qrco.de", "lnkd.in", "shorte.st", "adf.ly",
  "x.co", "soo.gd", "clck.ru", "u.to", "trib.al", "rotf.lol", "surl.li", "urlz.fr", "y2u.be",
]);

const decode = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;|&#160;/g, " ");
const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The domain a link's text shows, when the whole text is a web address or a bare domain ("www.bank.com/login"). */
export function shownDomain(text: string): string | null {
  const m = /^\s*(?:https?:\/\/)?(?:[^\s/@:]+@)?((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})?\.)+[\p{L}]{2,63})\.?(?::\d{1,5})?(?:[/?#][^\s]*)?\s*$/iu.exec(text);
  if (!m) return null;
  const host = domainToASCII(m[1]!.toLowerCase());
  return host || null;
}

const isIp = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[") || /^(0x[0-9a-f]+|\d{8,10})$/i.test(host);
const inDomains = (host: string, domains: Set<string>) => [...domains].some((d) => host === d || host.endsWith(`.${d}`));

/** What is misleading about a link, if anything. `orgDomains`: the organization's own; `trusted`: skip low-risk kinds. */
export function analyzeLink(href: string, text: string, opts: { orgDomains: Set<string>; trusted: boolean }): LinkWarning | null {
  let url: URL;
  try { url = new URL(href); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || inDomains(host, opts.orgDomains)) return null;
  const shown = shownDomain(text);
  let w: LinkWarning | null = null;
  if (shown && baseDomain(shown) !== baseDomain(host) && !isIp(shown)) w = { kind: "mismatch", host: readableHost(host), shown: readableHost(shown) };
  else if (isIp(host)) w = { kind: "ip", host };
  else if ([...opts.orgDomains].some((d) => looksLike(host, d))) w = { kind: "lookalike", host: readableHost(host) };
  else if (host.split(".").some((l) => l.startsWith("xn--"))) w = { kind: "punycode", host, shown: readableHost(host) };
  else if (SHORTENERS.has(baseDomain(host)) || SHORTENERS.has(host)) w = { kind: "shortener", host };
  if (w && opts.trusted && LOW_RISK.has(w.kind)) return null;
  return w;
}

/** The message HTML with misleading links marked for the reader's question. Other links are left as they are. */
export function markSuspiciousLinks(html: string, opts: { orgDomains: Set<string>; trusted: boolean }): string {
  return html.replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (whole, raw: string, inner: string) => {
    // The sender's own markers never count: only this check decides what the reader asks about.
    const attrs = raw.replace(/\sdata-link-(?:warn|host|shown)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, "");
    const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    if (!href) return attrs === raw ? whole : `<a${attrs}>${inner}</a>`;
    const text = decode(inner.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
    const w = analyzeLink(decode((href[1] ?? href[2] ?? "").trim()), text, opts);
    if (!w) return attrs === raw ? whole : `<a${attrs}>${inner}</a>`;
    const extra = ` data-link-warn="${w.kind}" data-link-host="${attr(w.host)}"${w.shown ? ` data-link-shown="${attr(w.shown)}"` : ""}`;
    return `<a${extra}${attrs}>${inner}</a>`;
  });
}
