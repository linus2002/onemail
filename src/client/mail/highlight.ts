/**
 * Search-result highlighting. The server says what a search matched (SearchHighlight, from the parsed
 * query); this turns that into a matcher and marks matches in list rows (React) and in a message body (DOM).
 */
import { createElement, Fragment, type ReactNode } from "react";

export interface SearchHighlight { words: string[]; phrases: string[]; from: string[]; filename: string[] }

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const byLength = (a: string, b: string) => b.length - a.length;

/**
 * One case-insensitive pattern: `words` only match as whole words (as the full-text index does),
 * `substrings` match anywhere. Longest first, so "quarterly report" wins over "report".
 */
export function matcher(words: string[] = [], substrings: string[] = []): RegExp | null {
  const parts = [
    ...[...new Set(substrings.filter(Boolean))].sort(byLength).map(esc),
    ...[...new Set(words.filter(Boolean))].sort(byLength).map((w) => `(?<![\\p{L}\\p{N}])${esc(w)}(?![\\p{L}\\p{N}])`),
  ];
  return parts.length ? new RegExp(parts.join("|"), "giu") : null;
}

/** Matchers for each place results are shown. */
export function matchers(h: SearchHighlight | undefined) {
  if (!h) return null;
  return {
    subject: matcher(h.words, h.phrases),
    from: matcher(h.words, h.from),
    body: matcher(h.words),
    filename: matcher([], h.filename),
  };
}
export type Matchers = NonNullable<ReturnType<typeof matchers>>;

/** Splits text into plain runs and <mark className="hit"> runs. */
export function highlight(text: string, re: RegExp | null | undefined): ReactNode {
  if (!re || !text) return text;
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (!m[0]) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(createElement("mark", { key: out.length, className: "hit" }, m[0]));
    last = m.index + m[0].length;
  }
  if (!out.length) return text;
  if (last < text.length) out.push(text.slice(last));
  return createElement(Fragment, null, ...out);
}

const SKIP = new Set(["SCRIPT", "STYLE", "TEXTAREA", "TITLE", "NOSCRIPT", "MARK"]);
const MAX_MARKS = 500;

/**
 * Wraps matches in text nodes under `root` with <mark class="rm-hit">. Returns how many were marked.
 * Uses only basic DOM calls (no TreeWalker), so it behaves the same in every browser and in tests.
 */
export function markDom(root: Node, re: RegExp | null | undefined): number {
  const doc = root.ownerDocument;
  if (!re || !doc) return 0;
  const nodes: Node[] = [];
  const collect = (n: Node) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) { if (c.nodeValue?.trim()) nodes.push(c); }
      else if (c.nodeType === 1 && !SKIP.has(c.nodeName.toUpperCase())) collect(c);
    }
  };
  collect(root);
  let count = 0;
  for (const node of nodes) {
    if (count >= MAX_MARKS) break;
    const text = node.nodeValue ?? "";
    const parent = node.parentNode!;
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (!m[0] || count >= MAX_MARKS) continue;
      if (m.index > last) parent.insertBefore(doc.createTextNode(text.slice(last, m.index)), node);
      const mark = doc.createElement("mark");
      mark.setAttribute("class", "rm-hit");
      mark.appendChild(doc.createTextNode(m[0]));
      parent.insertBefore(mark, node);
      last = m.index + m[0].length;
      count++;
    }
    if (last === 0) continue;
    if (last < text.length) parent.insertBefore(doc.createTextNode(text.slice(last)), node);
    parent.removeChild(node);
  }
  return count;
}
