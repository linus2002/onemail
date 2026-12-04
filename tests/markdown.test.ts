import { describe, expect, it } from "vitest";
import { inline, renderMarkdown } from "@/server/apps/markdown";
import { renderPostHtml } from "@/server/apps/streams";

const md = (s: string) => renderMarkdown(s).replace(/^<div class="md">|<\/div>$/g, "");

describe("Streams Markdown", () => {
  it("formats inline text", () => {
    expect(inline("**bold** and *it* and _it2_ and ~~gone~~ and `a*b*c`")).toBe("<strong>bold</strong> and <em>it</em> and <em>it2</em> and <del>gone</del> and <code>a*b*c</code>");
    expect(inline("2 * 3 * 4 and snake_case_name")).toBe("2 * 3 * 4 and snake_case_name");
    expect(inline("see https://x.io/a_b_c, then")).toBe('see <a href="https://x.io/a_b_c" target="_blank" rel="noopener noreferrer nofollow">https://x.io/a_b_c</a>, then');
    expect(inline("[the *plan*](https://x.io/p)")).toBe('<a href="https://x.io/p" target="_blank" rel="noopener noreferrer nofollow">the *plan*</a>');
  });

  it("formats blocks", () => {
    expect(md("# Title\nline one\nline two\n\n- a\n- **b**\n\n1. first\n2. second\n> quoted\n> more")).toBe(
      "<h3>Title</h3><p>line one<br>line two</p><ul><li>a</li><li><strong>b</strong></li></ul><ol><li>first</li><li>second</li></ol><blockquote>quoted<br>more</blockquote>");
    expect(md("```\nconst x = 1 < 2 && **no**;\n```")).toBe("<pre><code>const x = 1 &lt; 2 &amp;&amp; **no**;</code></pre>");
  });

  it("never lets markup through", () => {
    const evil = md('<img src=x onerror=alert(1)> [x](javascript:alert(1)) [y](https://ok.io" onmouseover="z) **<b>**');
    expect(evil).not.toMatch(/<img|<b>|javascript:"|onmouseover="/);
    expect(evil).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(evil).toContain("[x](javascript:alert(1))");
    expect(md("a\u0000b")).toBe("<p>ab</p>");
  });

  it("still highlights mentions", () => {
    expect(renderPostHtml("**Hi** @Ben Ito", [{ displayName: "Ben Ito" }])).toBe('<div class="md"><p><strong>Hi</strong> <span class="mention">@Ben Ito</span></p></div>');
  });
});
