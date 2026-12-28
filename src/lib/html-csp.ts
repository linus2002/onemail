/**
 * A previewed HTML attachment, made safe to show in the viewer's sandboxed frame (AttachmentViewer). Browser-safe.
 *
 * A Content-Security-Policy <meta> goes in front, so nothing remote may load (no tracking pixels, no scripts, no
 * fonts). A <meta> CSP only counts in the head, before any content, so it goes right after a doctype that starts the
 * page (keeping standards mode), and otherwise at the very start. A doctype after anything else (a comment, which
 * browsers end in odd ways: "<!-->", "<!--->", "--!>") doesn't count: the CSP then goes first.
 *
 * The page's own <meta http-equiv> tags (refresh to another address, its own CSP, cookies…) are disabled: every
 * "http-equiv" is renamed, wherever it is (an attribute's name can't be spelled any other way in HTML).
 *
 * CSP doesn't cover DNS prefetching, so a page could still make the browser look up a name of its choosing (a
 * tracking signal) with <link rel=dns-prefetch> or <link rel=preconnect>, or through links Chromium prefetches on its
 * own. So DNS prefetching is turned off (x-dns-prefetch-control, alongside the CSP), and every <link> element is
 * disabled (renamed): nothing it could load (style sheets, icons, prefetch, prerender) is allowed here anyway.
 */
export const HTML_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"><meta http-equiv="x-dns-prefetch-control" content="off">`;

export function withCsp(html: string): string {
  const page = html.replace(/http-equiv/gi, "data-http-equiv").replace(/<link(?=[\t\n\f\r />])/gi, "<data-link");
  // Only HTML's own whitespace may come first (\s would also take a no-break space, which is content).
  const doctype = /^\uFEFF?[\t\n\f\r ]*<!doctype[^>]*>/i.exec(page);
  return doctype ? `${doctype[0]}${HTML_CSP}${page.slice(doctype[0].length)}` : HTML_CSP + page;
}
