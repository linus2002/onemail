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

  it("takes linear time on many comments", () => {
    const started = Date.now();
    withCsp(`${"<!---->".repeat(40)}x`);
    withCsp(`${"<!---->".repeat(200_000)}x`);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
