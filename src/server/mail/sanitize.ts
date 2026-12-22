/**
 * HTML email sanitization. Email HTML is hostile input: we strip scripts, event
 * handlers, forms, embeds and javascript: URLs, rewrite links to open safely,
 * and neutralise remote images (tracking pixels) until the user allows them.
 * The result is additionally rendered inside a sandboxed iframe with a strict CSP.
 */
import sanitizeHtml from "sanitize-html";

export interface SanitizeOptions {
  /** When false, remote <img src> is moved to data-remote-src and replaced by nothing. */
  allowRemoteImages: boolean;
  /** Maps cid:content-id references to safe same-origin URLs. */
  resolveCid?: (cid: string) => string | undefined;
}

const ALLOWED_TAGS = [
  "a", "abbr", "b", "blockquote", "br", "caption", "center", "code", "col", "colgroup", "dd", "del", "div", "dl", "dt",
  "em", "font", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins", "li", "ol", "p", "pre", "q", "s", "small",
  "span", "strike", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul",
];

const SAFE_STYLE_VALUE = [/^(?!.*(?:expression|javascript|url\s*\(|@import|behavior)).*$/i];
const STYLE_PROPS = [
  "color", "background-color", "font-size", "font-family", "font-weight", "font-style", "text-align", "text-decoration",
  "line-height", "margin", "margin-top", "margin-bottom", "margin-left", "margin-right", "padding", "padding-top",
  "padding-bottom", "padding-left", "padding-right", "border", "border-top", "border-bottom", "border-left", "border-right",
  "border-collapse", "border-color", "border-width", "border-style", "border-radius", "width", "max-width", "height",
  "vertical-align", "white-space", "display", "list-style-type", "letter-spacing",
];

export function sanitizeEmailHtml(html: string, opts: SanitizeOptions): { html: string; blockedRemoteImages: number } {
  let blocked = 0;
  const clean = sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      "*": ["style", "align", "valign", "dir", "title", "width", "height", "bgcolor", "color"],
      a: ["href", "name", "target", "rel"],
      img: ["src", "alt", "data-remote-src"],
      font: ["face", "size", "color"],
      // data-design: the signature designer's settings on a designed signature (taken off when it is filled in for sending).
      table: ["border", "cellpadding", "cellspacing", "data-design"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
    },
    allowedStyles: { "*": Object.fromEntries(STYLE_PROPS.map((p) => [p, SAFE_STYLE_VALUE])) },
    allowedSchemes: ["http", "https", "mailto", "tel", "cid", "data"],
    allowedSchemesByTag: { img: ["http", "https", "cid", "data"], a: ["http", "https", "mailto", "tel"] },
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    nonTextTags: ["script", "style", "textarea", "noscript", "title", "head", "iframe", "object", "embed", "form"],
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, target: "_blank", rel: "noopener noreferrer nofollow" },
      }),
      img: (tagName, attribs) => {
        const src = attribs.src ?? "";
        const next: Record<string, string> = { ...attribs };
        if (src.toLowerCase().startsWith("cid:")) {
          const url = opts.resolveCid?.(src.slice(4).replace(/^<|>$/g, ""));
          if (url) next.src = url;
          else delete next.src;
        } else if (/^data:/i.test(src)) {
          if (!/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src)) delete next.src;
        } else if (/^https?:/i.test(src) && !opts.allowRemoteImages) {
          blocked++;
          next["data-remote-src"] = src;
          delete next.src;
        }
        return { tagName, attribs: next };
      },
    },
  });
  return { html: clean, blockedRemoteImages: blocked };
}

/** Plain text → safe HTML for display (escapes, linkifies URLs). */
export function textToHtml(text: string): string {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const linked = escaped.replace(/\bhttps?:\/\/[^\s<>"]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer nofollow">${u}</a>`);
  return `<div style="white-space:pre-wrap;font-family:inherit">${linked}</div>`;
}

export function htmlToText(html: string): string {
  return sanitizeHtml(html.replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)[^>]*>/gi, "\n"), { allowedTags: [], allowedAttributes: {} })
    .replace(/&nbsp;| /g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function makeSnippet(text: string, max = 200): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}
