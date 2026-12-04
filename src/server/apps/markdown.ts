/**
 * A small, safe Markdown subset for Streams posts and comments.
 *
 * The text is HTML-escaped first; only the markup below is turned into tags, and the
 * only attribute ever written is the href of an http(s) link. So nothing a person types
 * can inject HTML, whatever the input.
 *
 *  Blocks: paragraphs (single line breaks kept), "# " to "### " headings, "- " / "* "
 *          lists, "1. " numbered lists, "> " quotes, ``` fenced code blocks.
 *  Inline: **bold**, *italic* or _italic_, ~~strikethrough~~, `code`, [text](https://link),
 *          and bare https:// links.
 */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const link = (url: string, text: string) => `<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${text}</a>`;

/** Inline markup of one escaped line. Code spans and links are set aside first so nothing inside them is reformatted. */
export function inline(escaped: string): string {
  const held: string[] = [];
  const hold = (html: string) => `\u0000${held.push(html) - 1}\u0000`;
  let s = escaped
    .replace(/`([^`]+)`/g, (_, code: string) => hold(`<code>${code}</code>`))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)<>"]+)\)/g, (_, text: string, url: string) => hold(link(url, text)))
    .replace(/\bhttps?:\/\/[^\s<>"\u0000]+/g, (url) => {
      // A link ending a sentence keeps its full stop or comma outside.
      const trail = /[.,;:!?)]+$/.exec(url)?.[0] ?? "";
      const u = trail ? url.slice(0, -trail.length) : url;
      return hold(link(u, u)) + trail;
    });
  s = s
    .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/~~(?=\S)([^~]*?\S)~~/g, "<del>$1</del>")
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => held[Number(i)] ?? "");
}

export function renderMarkdown(text: string): string {
  const lines = text.replace(/\u0000/g, "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map((l) => inline(esc(l))).join("<br>")}</p>`); para = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flushPara();
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]!); i++) code.push(lines[i]!);
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    if (heading) { flushPara(); const level = heading[1]!.length + 2; out.push(`<h${level}>${inline(esc(heading[2]!))}</h${level}>`); continue; }
    const listOf = (re: RegExp) => {
      const items: string[] = [];
      while (i < lines.length && re.test(lines[i]!)) items.push(inline(esc(lines[i++]!.replace(re, ""))));
      i--;
      return items.map((x) => `<li>${x}</li>`).join("");
    };
    if (/^\s*[-*]\s+\S/.test(line)) { flushPara(); out.push(`<ul>${listOf(/^\s*[-*]\s+/)}</ul>`); continue; }
    if (/^\s*\d{1,3}[.)]\s+\S/.test(line)) { flushPara(); out.push(`<ol>${listOf(/^\s*\d{1,3}[.)]\s+/)}</ol>`); continue; }
    if (/^\s*>\s?/.test(line)) {
      flushPara();
      const quote: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) quote.push(inline(esc(lines[i++]!.replace(/^\s*>\s?/, ""))));
      i--;
      out.push(`<blockquote>${quote.join("<br>")}</blockquote>`);
      continue;
    }
    if (!line.trim()) { flushPara(); continue; }
    para.push(line);
  }
  flushPara();
  return `<div class="md">${out.join("")}</div>`;
}
