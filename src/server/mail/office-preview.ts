/**
 * Preview of Office documents in the reader: Word (.docx), Excel (.xlsx), PowerPoint
 * (.pptx), their macro/template variants, and OpenDocument (.odt, .ods, .odp).
 *
 * The document's XML is read (readZip, with its size limits) and turned into simple
 * HTML that we build ourselves: every piece of text is escaped and no attribute,
 * style, link or image from the file is copied. So the result shows the content and
 * its structure (headings, bold/italic/underline, lists, tables, sheets, slides),
 * not the exact layout; pictures and charts are left out. The browser shows it in a
 * frame without scripts (AttachmentViewer), like any HTML preview.
 */
import { DOMParser } from "@xmldom/xmldom";
import { readZip } from "./attachment-text";

const MAX_INPUT = 25 * 1024 * 1024;
const MAX_ROWS = 1000, MAX_COLS = 60, MAX_SHEETS = 20, MAX_HTML = 3 * 1024 * 1024;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const naturalOrder = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
const kids = (n: Node): Element[] => Array.from((n.childNodes ?? []) as unknown as ArrayLike<Node>).filter((c): c is Element => c.nodeType === 1);
const local = (e: Element) => e.localName ?? e.nodeName.replace(/^.*:/, "");
const attr = (e: Element, name: string) => e.getAttribute(name) ?? Array.from(e.attributes as unknown as ArrayLike<Attr>).find((a) => (a.localName ?? a.name) === name.replace(/^.*:/, ""))?.value ?? null;
const find = (e: Node, name: string): Element[] => { const out: Element[] = []; const walk = (n: Node) => { for (const c of kids(n)) { if (local(c) === name) out.push(c); walk(c); } }; walk(e); return out; };

function parse(xml: Buffer): Document | null {
  const text = xml.toString("utf8");
  if (/<!DOCTYPE/i.test(text)) return null; // never resolve entities
  let failed = false;
  const doc = new DOMParser({ errorHandler: { error: () => { failed = true; }, fatalError: () => { failed = true; } } }).parseFromString(text, "text/xml");
  return failed || !doc?.documentElement ? null : doc;
}

const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1f2328;margin:24px auto;max-width:860px;padding:0 16px}
table{border-collapse:collapse;margin:8px 0 16px;font-size:13px}td,th{border:1px solid #d0d7de;padding:3px 8px;vertical-align:top;white-space:pre-wrap}
th{background:#f6f8fa;font-weight:600;color:#57606a}h2.sheet,h2.slide{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:#57606a;border-bottom:1px solid #d0d7de;padding-bottom:4px;margin-top:28px}
.slide-box{border:1px solid #d0d7de;border-radius:8px;padding:12px 20px;margin-bottom:16px}.note{color:#57606a;font-size:12px}p{margin:0 0 8px}li{margin:0 0 4px}
</style></head><body>${body}</body></html>`;

// ---------------------------------------------------------------- Word
function wordRuns(p: Element): string {
  let out = "";
  const walk = (n: Element) => {
    for (const c of kids(n)) {
      const name = local(c);
      if (name === "r") {
        const pr = kids(c).find((x) => local(x) === "rPr");
        const on = (tag: string) => { const x = pr && kids(pr).find((y) => local(y) === tag); return Boolean(x) && !/^(0|false|none)$/i.test(attr(x!, "w:val") ?? ""); };
        let text = "";
        for (const t of kids(c)) {
          const tn = local(t);
          if (tn === "t") text += esc(t.textContent ?? "");
          else if (tn === "tab") text += "\t";
          else if (tn === "br" || tn === "cr") text += "<br>";
          else if (tn === "drawing" || tn === "pict") text += "<span class=\"note\">[picture]</span>";
        }
        if (!text) continue;
        if (on("u")) text = `<u>${text}</u>`;
        if (on("i")) text = `<em>${text}</em>`;
        if (on("b")) text = `<strong>${text}</strong>`;
        out += text;
      } else if (name === "hyperlink" || name === "ins" || name === "smartTag" || name === "sdt" || name === "sdtContent" || name === "fldSimple") walk(c);
    }
  };
  walk(p);
  return out;
}

function wordBlocks(container: Element): string {
  let html = "";
  let list: string[] = [];
  const flush = () => { if (list.length) { html += `<ul>${list.map((l) => `<li>${l}</li>`).join("")}</ul>`; list = []; } };
  for (const c of kids(container)) {
    const name = local(c);
    if (name === "p") {
      const pr = kids(c).find((x) => local(x) === "pPr");
      const style = pr && kids(pr).find((x) => local(x) === "pStyle");
      const sv = (style && attr(style, "w:val")) ?? "";
      const level = /^Title$/i.test(sv) ? 1 : Number(/^Heading\s?(\d)$/i.exec(sv)?.[1] ?? 0);
      const inList = Boolean(pr && kids(pr).some((x) => local(x) === "numPr")) || /^List/i.test(sv);
      const text = wordRuns(c);
      if (inList) { list.push(text); continue; }
      flush();
      html += level ? `<h${Math.min(level, 6)}>${text}</h${Math.min(level, 6)}>` : text.trim() ? `<p>${text}</p>` : "";
    } else if (name === "tbl") {
      flush();
      const rows = kids(c).filter((r) => local(r) === "tr").slice(0, MAX_ROWS);
      html += `<table>${rows.map((r) => `<tr>${kids(r).filter((x) => local(x) === "tc").slice(0, MAX_COLS).map((cell) => `<td>${wordBlocks(cell)}</td>`).join("")}</tr>`).join("")}</table>`;
    } else if (name === "sdt" || name === "sdtContent" || name === "customXml") {
      flush();
      html += wordBlocks(c);
    }
  }
  flush();
  return html;
}

function word(parts: Map<string, Buffer>): string | null {
  const doc = parts.get("word/document.xml") && parse(parts.get("word/document.xml")!);
  const body = doc && find(doc, "body")[0];
  return body ? wordBlocks(body) : null;
}

// ---------------------------------------------------------------- Excel
function colIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0]?.toUpperCase() ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
const colName = (i: number) => { let s = ""; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

function excel(parts: Map<string, Buffer>): string | null {
  const wb = parts.get("xl/workbook.xml") && parse(parts.get("xl/workbook.xml")!);
  if (!wb) return null;
  const rels = parts.get("xl/_rels/workbook.xml.rels") && parse(parts.get("xl/_rels/workbook.xml.rels")!);
  const target = new Map((rels ? find(rels, "Relationship") : []).map((r) => [attr(r, "Id") ?? "", (attr(r, "Target") ?? "").replace(/^\/?(xl\/)?/, "xl/")]));
  const ssDoc = parts.get("xl/sharedStrings.xml") && parse(parts.get("xl/sharedStrings.xml")!);
  const shared = ssDoc ? find(ssDoc, "si").map((si) => find(si, "t").map((t) => t.textContent ?? "").join("")) : [];
  let html = "";
  for (const [i, sheet] of find(wb, "sheet").slice(0, MAX_SHEETS).entries()) {
    const path = target.get(attr(sheet, "r:id") ?? attr(sheet, "id") ?? "") ?? `xl/worksheets/sheet${i + 1}.xml`;
    const ws = parts.get(path) && parse(parts.get(path)!);
    html += `<h2 class="sheet">${esc(attr(sheet, "name") ?? `Sheet ${i + 1}`)}</h2>`;
    if (!ws) { html += `<p class="note">This sheet couldn't be read.</p>`; continue; }
    const grid = new Map<number, Map<number, string>>();
    let maxCol = -1, cut = false;
    const rowEls = find(ws, "row");
    for (const [ri, row] of rowEls.entries()) {
      if (ri >= MAX_ROWS) { cut = true; break; }
      const r = Number(attr(row, "r") ?? ri + 1);
      for (const c of kids(row).filter((x) => local(x) === "c")) {
        const col = colIndex(attr(c, "r") ?? "A");
        if (col >= MAX_COLS) { cut = true; continue; }
        const t = attr(c, "t");
        const v = kids(c).find((x) => local(x) === "v")?.textContent ?? "";
        const value = t === "s" ? shared[Number(v)] ?? "" : t === "inlineStr" ? find(c, "t").map((x) => x.textContent ?? "").join("") : t === "b" ? (v === "1" ? "TRUE" : "FALSE") : v;
        if (!value) continue;
        if (!grid.has(r)) grid.set(r, new Map());
        grid.get(r)!.set(col, value);
        maxCol = Math.max(maxCol, col);
      }
    }
    if (!grid.size) { html += `<p class="note">Empty sheet.</p>`; continue; }
    const rows = [...grid.keys()].sort((a, b) => a - b);
    const head = `<tr><th></th>${Array.from({ length: maxCol + 1 }, (_, k) => `<th>${colName(k)}</th>`).join("")}</tr>`;
    html += `<table>${head}${rows.map((r) => `<tr><th>${r}</th>${Array.from({ length: maxCol + 1 }, (_, k) => `<td>${esc(grid.get(r)!.get(k) ?? "")}</td>`).join("")}</tr>`).join("")}</table>`;
    if (cut) html += `<p class="note">Only the first ${MAX_ROWS} rows and ${MAX_COLS} columns are shown.</p>`;
  }
  return html;
}

// ---------------------------------------------------------------- PowerPoint
const paragraphsOf = (n: Node, pName: string, textName: string) => find(n, pName).map((p) => find(p, textName).map((t) => esc(t.textContent ?? "")).join("")).filter((t) => t.trim());

function powerpoint(parts: Map<string, Buffer>): string | null {
  const slides = [...parts.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(naturalOrder);
  if (!slides.length) return null;
  return slides.map((name, i) => {
    const doc = parse(parts.get(name)!);
    const paras = doc ? paragraphsOf(doc, "p", "t") : [];
    const notesDoc = parts.get(name.replace("slides/slide", "notesSlides/notesSlide")) && parse(parts.get(name.replace("slides/slide", "notesSlides/notesSlide"))!);
    const notes = notesDoc ? paragraphsOf(notesDoc, "p", "t").filter((t) => !/^\d+$/.test(t.trim())) : [];
    const [title, ...rest] = paras;
    return `<h2 class="slide">Slide ${i + 1}</h2><div class="slide-box">${title ? `<h3>${title}</h3>` : ""}${rest.map((p) => `<p>${p}</p>`).join("")}${!paras.length ? `<p class="note">No text on this slide.</p>` : ""}${notes.length ? `<p class="note">Notes: ${notes.join(" ")}</p>` : ""}</div>`;
  }).join("");
}

// ---------------------------------------------------------------- OpenDocument
function odfInline(n: Node): string {
  let out = "";
  for (const c of Array.from((n.childNodes ?? []) as unknown as ArrayLike<Node>)) {
    if (c.nodeType === 3) out += esc(c.nodeValue ?? "");
    else if (c.nodeType === 1) {
      const name = local(c as Element);
      if (name === "tab") out += "\t";
      else if (name === "line-break") out += "<br>";
      else if (name === "s") out += " ".repeat(Math.min(Number(attr(c as Element, "text:c") ?? 1) || 1, 50));
      else if (name !== "annotation" && name !== "note") out += odfInline(c);
    }
  }
  return out;
}

function odfBlocks(n: Node): string {
  let html = "";
  for (const c of kids(n)) {
    const name = local(c);
    if (name === "h") { const lv = Math.min(Math.max(Number(attr(c, "text:outline-level") ?? 1) || 1, 1), 6); html += `<h${lv}>${odfInline(c)}</h${lv}>`; }
    else if (name === "p") { const t = odfInline(c); if (t.trim()) html += `<p>${t}</p>`; }
    else if (name === "list") html += `<ul>${kids(c).filter((x) => local(x) === "list-item").map((li) => `<li>${odfBlocks(li)}</li>`).join("")}</ul>`;
    else if (name === "table") {
      const rows = find(c, "table-row").slice(0, MAX_ROWS);
      const tname = attr(c, "table:name");
      const body = rows.map((r) => kids(r).filter((x) => local(x) === "table-cell" || local(x) === "covered-table-cell").slice(0, MAX_COLS).map((cell) => `<td>${odfBlocks(cell)}</td>`).join(""))
        .filter((r) => r.replace(/<td><\/td>/g, ""));
      html += `${tname && local(n as Element) === "spreadsheet" ? `<h2 class="sheet">${esc(tname)}</h2>` : ""}<table>${body.map((r) => `<tr>${r}</tr>`).join("")}</table>`;
    } else if (name === "page") html += `<h2 class="slide">${esc(attr(c, "draw:name") ?? "Slide")}</h2><div class="slide-box">${odfBlocks(c)}</div>`;
    else if (["section", "frame", "text-box", "custom-shape", "g", "body", "text", "spreadsheet", "presentation", "drawing"].includes(name)) html += odfBlocks(c);
  }
  return html;
}

function openDocument(parts: Map<string, Buffer>): string | null {
  const doc = parts.get("content.xml") && parse(parts.get("content.xml")!);
  const body = doc && find(doc, "body")[0];
  return body ? odfBlocks(body) : null;
}

/** The document as a self-contained HTML page, or null when it can't be read (damaged, encrypted, old binary format). */
export function officePreviewHtml(content: Buffer, filename: string): string | null {
  if (content.length < 4 || content.length > MAX_INPUT || content.readUInt32LE(0) !== 0x04034b50) return null;
  const parts = readZip(content, (n) =>
    n === "word/document.xml" || /^xl\/(workbook|sharedStrings)\.xml$/.test(n) || n === "xl/_rels/workbook.xml.rels" || /^xl\/worksheets\/[^/]+\.xml$/.test(n)
    || /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(n) || n === "content.xml");
  let body: string | null = null;
  try {
    body = parts.has("word/document.xml") ? word(parts) : parts.has("xl/workbook.xml") ? excel(parts) : [...parts.keys()].some((n) => n.startsWith("ppt/")) ? powerpoint(parts) : parts.has("content.xml") ? openDocument(parts) : null;
  } catch {
    return null;
  }
  if (body === null) return null;
  if (!body.trim()) body = `<p class="note">This document has no text to show.</p>`;
  if (body.length > MAX_HTML) body = `${body.slice(0, MAX_HTML).replace(/<[^>]*$/, "")}<p class="note">The preview stops here. Download the file to see all of it.</p>`;
  return page(filename, body);
}
