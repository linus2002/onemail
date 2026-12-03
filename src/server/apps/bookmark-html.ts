/**
 * Netscape bookmark file format (what every browser imports and exports):
 * <DL><DT><H3>Folder</H3><DL><DT><A HREF="…" ADD_DATE="…" TAGS="a,b">Title</A><DD>Description</DL></DL>.
 * Folders map to nested collections ("Work/Clients"). Only http(s) links are kept.
 */
export type ImportedBookmark = { url: string; title: string; description: string; collection: string; tags: string[] };

const decode = (s: string) => s
  .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
  .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
  .replace(/&amp;/gi, "&");
const encode = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const clean = (s: string) => decode(s.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
/** A collection path segment: no slashes, sensible length. */
export const segment = (s: string) => s.replace(/\//g, "-").replace(/\s+/g, " ").trim().slice(0, 60);

export function parseBookmarkHtml(html: string, limit = 5000): ImportedBookmark[] {
  const out: ImportedBookmark[] = [];
  const path: string[] = [];
  let pendingFolder: string | null = null;
  const re = /<h3[^>]*>([\s\S]*?)<\/h3>|<dl[^>]*>|<\/dl>|<a\s([^>]*)>([\s\S]*?)<\/a>(?:\s*<dd>([^<]*))?/gi;
  for (const m of html.matchAll(re)) {
    const tag = m[0].slice(0, 3).toLowerCase();
    if (m[1] !== undefined) pendingFolder = segment(clean(m[1])) || "Folder";
    else if (tag === "<dl") { if (pendingFolder !== null) { path.push(pendingFolder); pendingFolder = null; } }
    else if (tag === "</d") path.pop();
    else if (m[2] !== undefined) {
      const attrs = m[2];
      const href = /href\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? /href\s*=\s*'([^']*)'/i.exec(attrs)?.[1];
      const url = href ? decode(href).trim() : "";
      if (!/^https?:\/\//i.test(url) || url.length > 2000) continue;
      let host = "";
      try { host = new URL(url).hostname; } catch { continue; }
      const tags = (/tags\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? "").split(",").map((t) => decode(t).trim().slice(0, 40)).filter(Boolean).slice(0, 30);
      out.push({ url, title: (clean(m[3] ?? "") || host).slice(0, 500), description: clean(m[4] ?? "").slice(0, 5000), collection: (path.join("/") || "Imported").slice(0, 200), tags });
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function toBookmarkHtml(items: { url: string; title: string; description: string; collection: string; tags: string[]; createdAt: Date }[]): string {
  type Node = { folders: Map<string, Node>; links: typeof items };
  const root: Node = { folders: new Map(), links: [] };
  for (const b of items) {
    let n = root;
    for (const part of b.collection.split("/").map((p) => p.trim()).filter(Boolean)) {
      if (!n.folders.has(part)) n.folders.set(part, { folders: new Map(), links: [] });
      n = n.folders.get(part)!;
    }
    n.links.push(b);
  }
  const lines: string[] = [];
  const walk = (n: Node, depth: number) => {
    const pad = "    ".repeat(depth);
    lines.push(`${pad}<DL><p>`);
    for (const [name, child] of [...n.folders].sort(([a], [b]) => a.localeCompare(b))) { lines.push(`${pad}    <DT><H3>${encode(name)}</H3>`); walk(child, depth + 1); }
    for (const b of n.links) {
      lines.push(`${pad}    <DT><A HREF="${encode(b.url)}" ADD_DATE="${Math.floor(b.createdAt.getTime() / 1000)}"${b.tags.length ? ` TAGS="${encode(b.tags.join(","))}"` : ""}>${encode(b.title)}</A>`);
      if (b.description) lines.push(`${pad}    <DD>${encode(b.description)}`);
    }
    lines.push(`${pad}</DL><p>`);
  };
  walk(root, 0);
  return `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n${lines.join("\n")}\n`;
}
