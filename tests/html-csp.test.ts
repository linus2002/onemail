import { describe, expect, it } from "vitest";
import { HTML_CSP, withCsp } from "@/lib/html-csp";

describe("HTML attachment previews get their CSP first", () => {
  it("goes right after a doctype that starts the page, else at the very start", () => {
    expect(withCsp("<!doctype html><p>x</p>")).toBe(`<!doctype html>${HTML_CSP}<p>x</p>`);
    expect(withCsp("\uFEFF \n<!DOCTYPE html><p>x</p>")).toBe(`\uFEFF \n<!DOCTYPE html>${HTML_CSP}<p>x</p>`);
    expect(withCsp("<p>x</p>")).toBe(`${HTML_CSP}<p>x</p>`);
  });

  it("isn't fooled by comments the browser ends early", () => {
    for (const html of ["<!--><img src=https://evil/p.gif> --><!doctype html>", "<!---><img src=https://evil/p.gif> --><!doctype html>",
      "<!-- a --!><img src=https://evil/p.gif> --><!doctype html>", "<!-- ok --><!doctype html><p>x</p>", "\u00a0<!doctype html><img src=https://evil/p.gif>"]) {
      expect(withCsp(html).startsWith(HTML_CSP)).toBe(true);
    }
  });

  it("disables the page's own meta http-equiv tags", () => {
    const out = withCsp('<meta HTTP-EQUIV="refresh" content="0;url=https://evil/"><meta content="a>b" http-equiv=refresh><meta http-equiv="Content-Security-Policy" content="default-src *">');
    expect(out.startsWith(HTML_CSP)).toBe(true);
    expect(out.slice(HTML_CSP.length)).not.toMatch(/(^|[^-])http-equiv/i);
  });

  it("turns off DNS prefetching and disables <link> (dns-prefetch, preconnect, prefetch, prerender)", () => {
    expect(HTML_CSP).toContain('<meta http-equiv="x-dns-prefetch-control" content="off">');
    const html = '<!doctype html><LINK rel="dns-prefetch" href="//t1.evil"><link\nrel=preconnect href=https://t2.evil><link rel=prefetch href=https://t3.evil/x>'
      + '<link/rel=prerender href=https://t4.evil/><p>Read the <a href="https://example.com/">link</a> and the linked file. &lt;link&gt;</p>';
    const out = withCsp(html);
    expect(out.startsWith(`<!doctype html>${HTML_CSP}`)).toBe(true);
    const body = out.slice(`<!doctype html>${HTML_CSP}`.length);
    expect(body).not.toMatch(/<link[\s/>]/i);
    expect(body).not.toMatch(/(^|[^-])http-equiv/i);
    // Text and other elements stay as they were.
    expect(body).toContain('<a href="https://example.com/">link</a> and the linked file. &lt;link&gt;');
    // A page's own prefetch-control meta can't turn it back on.
    expect(withCsp('<meta http-equiv="x-dns-prefetch-control" content="on">').slice(HTML_CSP.length)).not.toMatch(/(^|[^-])http-equiv/i);
  });

  it("takes linear time on many comments", () => {
    const started = Date.now();
    withCsp(`${"<!---->".repeat(40)}x`);
    withCsp(`${"<!---->".repeat(200_000)}x`);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
