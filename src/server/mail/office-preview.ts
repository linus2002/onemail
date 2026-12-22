/**
 * Preview of Office documents in the reader: Word (.docx), Excel (.xlsx), PowerPoint
 * (.pptx), their macro/template variants, and OpenDocument (.odt, .ods, .odp).
 *
 * The document's XML is read (readZip, with its size limits) and turned into HTML that
 * we build ourselves: every piece of text is escaped, and nothing from the file is
 * copied as markup. The only values taken over are numbers and colours we check
 * ourselves (sizes, positions, "RRGGBB" colours), never links or images. So Word
 * shows as pages with headings, formatting, numbered and bulleted lists and tables;
 * PowerPoint as slides with each text box at its place and size; Excel as sheets.
 * Pictures and charts show as labelled boxes. The browser shows the result in a frame
 * without scripts (AttachmentViewer), like any HTML preview.
 */
import { DOMParser } from "@xmldom/xmldom";
import { readZip } from "./attachment-text";

const MAX_INPUT = 25 * 1024 * 1024;
const MAX_ROWS = 1000, MAX_COLS = 60, MAX_SHEETS = 20, MAX_HTML = 3 * 1024 * 1024;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const naturalOrder = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
const kids = (n: Node): Element[] => Array.from((n.childNodes ?? []) as unknown as ArrayLike<Node>).filter((c): c is Element => c.nodeType === 1);
const local = (e: Element) => e.localName ?? e.nodeName.replace(/^.*:/, "");
// A missing attribute is null (xmldom's getAttribute gives "" for one that isn't there, so check it exists).
const attr = (e: Element | undefined, name: string): string | null => !e ? null
  : e.hasAttribute(name) ? e.getAttribute(name) : Array.from(e.attributes as unknown as ArrayLike<Attr>).find((a) => (a.localName ?? a.name) === name.replace(/^.*:/, ""))?.value ?? null;
const find = (e: Node, name: string): Element[] => { const out: Element[] = []; const walk = (n: Node) => { for (const c of kids(n)) { if (local(c) === name) out.push(c); walk(c); } }; walk(e); return out; };

function parse(xml: Buffer): Document | null {
  const text = xml.toString("utf8");
  if (/<!DOCTYPE/i.test(text)) return null; // never resolve entities
  let failed = false;
  const doc = new DOMParser({ errorHandler: { error: () => { failed = true; }, fatalError: () => { failed = true; } } }).parseFromString(text, "text/xml");
  return failed || !doc?.documentElement ? null : doc;
}

/** A checked "RRGGBB" colour as CSS, or "" (anything else, including "auto", is ignored). */
const color = (v: string | null | undefined) => (v && /^[0-9a-f]{6}$/i.test(v) ? `#${v.toLowerCase()}` : "");
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const num = (v: string | null | undefined, fallback = 0) => { const n = Number(v); return Number.isFinite(n) ? n : fallback; };
const child = (e: Element | undefined, name: string) => (e ? kids(e).find((x) => local(x) === name) : undefined);

type Kind = "word" | "sheet" | "slides";
const FONT = `Calibri,Carlito,"Segoe UI",system-ui,-apple-system,Arial,sans-serif`;

const page = (title: string, kind: Kind, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
*{box-sizing:border-box}html{background:#e9ebee}body{margin:0;padding:24px 16px;color:#1f2328;font:15px/1.45 ${FONT}}
.note{color:#57606a;font-size:12px}
/* Word: pages */
.page{background:#fff;max-width:816px;min-height:1056px;margin:0 auto 24px;padding:72px 84px;box-shadow:0 1px 3px rgba(0,0,0,.12),0 6px 20px rgba(0,0,0,.08);overflow-wrap:anywhere}
.page p{margin:0 0 10px}.page h1,.page h2,.page h3,.page h4,.page h5,.page h6{margin:18px 0 8px;font-weight:600;line-height:1.25;color:#2f5496}
.page h1{font-size:22px}.page h2{font-size:18px}.page h3{font-size:16px;color:#1f3763}.page h4,.page h5,.page h6{font-size:15px;color:#1f3763}
.page h1.title{font-size:34px;font-weight:400;color:#1f2328;margin-top:0;padding-bottom:6px;border-bottom:1px solid #d0d7de}.page p.subtitle{font-size:17px;color:#57606a}
.page ul,.page ol{margin:0 0 10px;padding-left:28px}.page li{margin:0 0 4px}.page li>ul,.page li>ol{margin:4px 0 0}
.page table{border-collapse:collapse;margin:6px 0 14px;width:100%}.page td,.page th{border:1px solid #bfc5cc;padding:5px 8px;vertical-align:top;text-align:left}
.page th{background:#f3f5f7;font-weight:600}.page td p:last-child,.page th p:last-child{margin-bottom:0}.page td.merged{border-top-color:transparent}
.al-center{text-align:center}.al-right{text-align:right}.al-justify{text-align:justify}
.link{color:#0563c1;text-decoration:underline}mark{background:#fff200;color:inherit}
.pic-inline{display:inline-block;padding:2px 8px;border:1px dashed #b6bcc4;border-radius:3px;background:#f3f4f6;color:#6b7280;font-size:12px}
/* Excel: sheets */
body.sheet{padding:16px}h2.sheet{display:inline-block;margin:0 0 -1px;padding:6px 14px;font-size:13px;font-weight:600;background:#fff;border:1px solid #c8ccd1;border-bottom-color:#fff;border-radius:6px 6px 0 0;color:#1f2328}
.sheet-box{background:#fff;border:1px solid #c8ccd1;overflow:auto;margin-bottom:24px}
.sheet-box table{border-collapse:separate;border-spacing:0;font-size:13px}.sheet-box td,.sheet-box th{border-right:1px solid #e1e4e8;border-bottom:1px solid #e1e4e8;padding:4px 10px;white-space:pre;max-width:420px;overflow:hidden;text-overflow:ellipsis}
.sheet-box th{position:sticky;background:#f3f5f7;color:#57606a;font-weight:400;text-align:center;font-size:12px}.sheet-box thead th{top:0;z-index:1}.sheet-box tbody th{left:0;text-align:right;min-width:40px}
.sheet-box td.num{text-align:right;font-variant-numeric:tabular-nums}
/* PowerPoint: slides */
.slide-wrap{max-width:960px;margin:0 auto 28px}.slide-label{margin:0 0 6px;font-size:12px;color:#57606a}
.slide{position:relative;container-type:inline-size;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.15),0 6px 20px rgba(0,0,0,.08);overflow:hidden;line-height:1.15}
.shape{position:absolute;display:flex;flex-direction:column;justify-content:flex-start;overflow:hidden;padding:.6cqw .9cqw;overflow-wrap:anywhere}
.shape.mid{justify-content:center}.shape.bottom{justify-content:flex-end}.shape p{margin:0 0 .35em}.shape p:last-child{margin-bottom:0}
.shape .bu{display:inline-block;min-width:1.1em}.shape table{border-collapse:collapse;width:100%;font-size:1.4cqw}.shape td{border:1px solid #c8ccd1;padding:.4cqw .6cqw;vertical-align:top}
.shape.pic{border:1px dashed #b6bcc4;background:#f3f4f6;color:#8a929c;align-items:center;justify-content:center;font-size:1.3cqw}
.slide-notes{margin-top:8px;padding:8px 12px;background:#fff;border-radius:4px;font-size:13px;color:#57606a}.slide-notes strong{color:#1f2328;font-weight:600}
.slide-box{background:#fff;border-radius:4px;padding:16px 24px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,.12)}h2.slide{font-size:12px;font-weight:400;color:#57606a;margin:0 0 6px}
@media (max-width:700px){body{padding:12px 8px}.page{padding:32px 24px;min-height:0}}
</style></head><body class="${kind}">${body}</body></html>`;

// ---------------------------------------------------------------- Word
const PAGE_BREAK = "<!--page-->";

/** Which numbered lists are numbered (ol) rather than bulleted (ul), per numId and level, from word/numbering.xml. */
type Numbering = (numId: string, level: number) => "ol" | "ul";
function wordNumbering(parts: Map<string, Buffer>): Numbering {
  const doc = parts.get("word/numbering.xml") && parse(parts.get("word/numbering.xml")!);
  if (!doc) return () => "ul";
  const formats = new Map<string, Map<number, string>>();
  for (const an of find(doc, "abstractNum")) {
    const levels = new Map<number, string>();
    for (const lvl of kids(an).filter((x) => local(x) === "lvl")) levels.set(num(attr(lvl, "w:ilvl")), attr(child(lvl, "numFmt"), "w:val") ?? "bullet");
    formats.set(attr(an, "w:abstractNumId") ?? "", levels);
  }
  const abstractOf = new Map(find(doc, "num").map((n) => [attr(n, "w:numId") ?? "", attr(child(n, "abstractNumId"), "w:val") ?? ""]));
  return (numId, level) => {
    const f = formats.get(abstractOf.get(numId) ?? "")?.get(level) ?? "bullet";
    return f === "bullet" || f === "none" ? "ul" : "ol";
  };
}

function wordRuns(p: Element): string {
  const walk = (n: Element, link: boolean): string => {
    let out = "";
    for (const c of kids(n)) {
      const name = local(c);
      if (name === "r") {
        const pr = child(c, "rPr");
        const prop = (tag: string) => child(pr, tag);
        const on = (tag: string) => { const x = prop(tag); return Boolean(x) && !/^(0|false|none)$/i.test(attr(x!, "w:val") ?? ""); };
        let text = "";
        for (const t of kids(c)) {
          const tn = local(t);
          if (tn === "t") text += esc(t.textContent ?? "");
          else if (tn === "tab") text += "\t";
          else if (tn === "br" && attr(t, "w:type") === "page") text += PAGE_BREAK;
          else if (tn === "br" || tn === "cr") text += "<br>";
          else if (tn === "drawing" || tn === "pict") text += `<span class="pic-inline note">[picture]</span>`;
        }
        if (!text) continue;
        const vert = attr(prop("vertAlign"), "w:val");
        if (vert === "superscript") text = `<sup>${text}</sup>`;
        else if (vert === "subscript") text = `<sub>${text}</sub>`;
        if (on("strike") || on("dstrike")) text = `<s>${text}</s>`;
        if (on("u") && !link) text = `<u>${text}</u>`;
        if (on("i")) text = `<em>${text}</em>`;
        if (on("b")) text = `<strong>${text}</strong>`;
        const hl = attr(prop("highlight"), "w:val");
        if (hl && hl !== "none") text = `<mark>${text}</mark>`;
        const css = [
          !link && color(attr(prop("color"), "w:val")) ? `color:${color(attr(prop("color"), "w:val"))}` : "",
          prop("sz") ? `font-size:${clamp(num(attr(prop("sz"), "w:val"), 22) / 2, 6, 72)}pt` : "",
        ].filter(Boolean).join(";");
        out += css ? `<span style="${css}">${text}</span>` : text;
      } else if (name === "hyperlink") out += `<span class="link">${walk(c, true)}</span>`;
      else if (name === "ins" || name === "smartTag" || name === "sdt" || name === "sdtContent" || name === "fldSimple") out += walk(c, link);
    }
    return out;
  };
  return walk(p, false);
}

type ListItem = { level: number; tag: "ol" | "ul"; html: string };
/** Nested lists: a deeper item goes inside the item before it; a change between bullets and numbers starts a new list. */
function listHtml(items: ListItem[]): string {
  let i = 0;
  const level = (lv: number): string => {
    const tag = items[i]!.tag;
    let out = "";
    while (i < items.length && items[i]!.level >= lv) {
      const it = items[i]!;
      if (it.level > lv) { const nested = level(it.level); out = out.endsWith("</li>") ? `${out.slice(0, -5)}${nested}</li>` : out + nested; continue; }
      if (it.tag !== tag && out) break;
      out += `<li>${it.html}</li>`;
      i++;
    }
    return `<${tag}>${out}</${tag}>`;
  };
  let html = "";
  while (i < items.length) html += level(items[i]!.level);
  return html;
}

function wordBlocks(container: Element, numbering: Numbering, top: boolean): string {
  let html = "";
  let list: ListItem[] = [];
  const flush = () => { if (list.length) { html += listHtml(list); list = []; } };
  for (const c of kids(container)) {
    const name = local(c);
    if (name === "p") {
      const pr = child(c, "pPr");
      const sv = attr(child(pr, "pStyle"), "w:val") ?? "";
      const title = /^Title$/i.test(sv);
      const level = title ? 1 : Number(/^Heading\s?(\d)$/i.exec(sv)?.[1] ?? 0);
      const numPr = child(pr, "numPr");
      const numId = attr(child(numPr, "numId"), "w:val") ?? "";
      const inList = (Boolean(numPr) && numId !== "0") || /^List/i.test(sv);
      let text = wordRuns(c);
      if (!top) text = text.split(PAGE_BREAK).join("");
      const breakBefore = top && Boolean(child(pr, "pageBreakBefore")) && !/^(0|false)$/i.test(attr(child(pr, "pageBreakBefore"), "w:val") ?? "");
      if (inList && text.trim()) {
        const lv = clamp(num(attr(child(numPr, "ilvl"), "w:val")), 0, 8);
        list.push({ level: lv, tag: numId ? numbering(numId, lv) : /Number/i.test(sv) ? "ol" : "ul", html: text.split(PAGE_BREAK).join("") });
        continue;
      }
      flush();
      if (breakBefore) html += PAGE_BREAK;
      const jc = attr(child(pr, "jc"), "w:val") ?? "";
      const cls = [/^(center)$/.test(jc) ? "al-center" : /^(right|end)$/.test(jc) ? "al-right" : /^(both|distribute)$/.test(jc) ? "al-justify" : "", title ? "title" : /^Subtitle$/i.test(sv) ? "subtitle" : ""].filter(Boolean).join(" ");
      const ind = child(pr, "ind");
      const left = ind ? clamp(num(attr(ind, "w:left") ?? attr(ind, "w:start")) / 20, 0, 200) : 0;
      const attrs = `${cls ? ` class="${cls}"` : ""}${left && !level ? ` style="margin-left:${left}pt"` : ""}`;
      // A page break inside a paragraph splits it, so each part lands on its own page.
      const pieces = text.split(PAGE_BREAK);
      html += pieces.map((piece) => (level ? `<h${Math.min(level, 6)}${attrs}>${piece}</h${Math.min(level, 6)}>` : piece.trim() ? `<p${attrs}>${piece}</p>` : "")).join(PAGE_BREAK);
    } else if (name === "tbl") {
      flush();
      const rows = kids(c).filter((r) => local(r) === "tr").slice(0, MAX_ROWS);
      html += `<table>${rows.map((r) => {
        const header = Boolean(child(child(r, "trPr"), "tblHeader"));
        return `<tr>${kids(r).filter((x) => local(x) === "tc").slice(0, MAX_COLS).map((cell) => {
          const tcPr = child(cell, "tcPr");
          const span = clamp(num(attr(child(tcPr, "gridSpan"), "w:val"), 1), 1, MAX_COLS);
          const vMerge = child(tcPr, "vMerge");
          const continued = Boolean(vMerge) && (attr(vMerge!, "w:val") ?? "continue") === "continue";
          const tag = header ? "th" : "td";
          return `<${tag}${span > 1 ? ` colspan="${span}"` : ""}${continued ? ` class="merged"` : ""}>${continued ? "" : wordBlocks(cell, numbering, false)}</${tag}>`;
        }).join("")}</tr>`;
      }).join("")}</table>`;
    } else if (name === "sdt" || name === "sdtContent" || name === "customXml") {
      flush();
      html += wordBlocks(c, numbering, top);
    }
  }
  flush();
  return html;
}

function word(parts: Map<string, Buffer>): string | null {
  const doc = parts.get("word/document.xml") && parse(parts.get("word/document.xml")!);
  const body = doc && find(doc, "body")[0];
  if (!body) return null;
  const pages = wordBlocks(body, wordNumbering(parts), true).split(PAGE_BREAK).filter((p, i, all) => p.trim() || all.length === 1);
  return pages.map((p) => `<div class="page">${p}</div>`).join("");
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
    if (!ws) { html += `<div class="sheet-box"><p class="note">This sheet couldn't be read.</p></div>`; continue; }
    const grid = new Map<number, Map<number, { value: string; num: boolean }>>();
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
        grid.get(r)!.set(col, { value, num: (!t || t === "n") && /^-?\d+(\.\d+)?(E[-+]?\d+)?$/i.test(value) });
        maxCol = Math.max(maxCol, col);
      }
    }
    if (!grid.size) { html += `<div class="sheet-box"><p class="note">Empty sheet.</p></div>`; continue; }
    const rows = [...grid.keys()].sort((a, b) => a - b);
    const head = `<thead><tr><th></th>${Array.from({ length: maxCol + 1 }, (_, k) => `<th>${colName(k)}</th>`).join("")}</tr></thead>`;
    const td = (v?: { value: string; num: boolean }) => `<td${v?.num ? ` class="num"` : ""}>${esc(v?.value ?? "")}</td>`;
    html += `<div class="sheet-box"><table>${head}<tbody>${rows.map((r) => `<tr><th>${r}</th>${Array.from({ length: maxCol + 1 }, (_, k) => td(grid.get(r)!.get(k))).join("")}</tr>`).join("")}</tbody></table></div>`;
    if (cut) html += `<p class="note">Only the first ${MAX_ROWS} rows and ${MAX_COLS} columns are shown.</p>`;
  }
  return html;
}

// ---------------------------------------------------------------- PowerPoint
const EMU_PER_PT = 12700;
type Box = { x: number; y: number; w: number; h: number };
/** Maps a shape's coordinates into the slide's (groups have their own coordinate space). */
type Transform = (b: Box) => Box;
const identity: Transform = (b) => b;

function xfrmBox(x: Element | undefined): Box | null {
  const off = child(x, "off"), ext = child(x, "ext");
  if (!off || !ext) return null;
  return { x: num(attr(off, "x")), y: num(attr(off, "y")), w: num(attr(ext, "cx")), h: num(attr(ext, "cy")) };
}

/** Where a placeholder without its own position usually sits (in slide fractions), from its type. */
function defaultBox(type: string, size: { w: number; h: number }): Box {
  const f = (x: number, y: number, w: number, h: number) => ({ x: x * size.w, y: y * size.h, w: w * size.w, h: h * size.h });
  if (type === "ctrTitle") return f(0.1, 0.28, 0.8, 0.22);
  if (type === "subTitle") return f(0.15, 0.53, 0.7, 0.16);
  if (type === "title") return f(0.06, 0.05, 0.88, 0.16);
  return f(0.06, 0.24, 0.88, 0.68);
}

/** Default text size (pt) of a placeholder type and level, as in the usual Office theme. */
function defaultSize(type: string | null, lvl: number): number {
  if (type === "ctrTitle") return 54;
  if (type === "title") return 40;
  if (type === "subTitle") return 22;
  if (type === "body" || type === "obj" || type === "") return [28, 24, 20, 18, 18][Math.min(lvl, 4)]!;
  return 18;
}

function slideText(txBody: Element, phType: string | null, slideWidthPt: number): string {
  const bulleted = phType === "body" || phType === "obj" || phType === "";
  const counters: number[] = [];
  return kids(txBody).filter((p) => local(p) === "p").map((p) => {
    const pPr = child(p, "pPr");
    const lvl = clamp(num(attr(pPr, "lvl")), 0, 8);
    const algn = attr(pPr, "algn") ?? "";
    let size = 0, text = "";
    for (const r of kids(p)) {
      const rn = local(r);
      if (rn === "br") { text += "<br>"; continue; }
      if (rn !== "r" && rn !== "fld") continue;
      const rPr = child(r, "rPr");
      let t = esc(child(r, "t")?.textContent ?? "");
      if (!t) continue;
      const flag = (name: string) => Boolean(rPr) && /^(1|true)$/i.test(attr(rPr!, name) ?? "");
      if (rPr && (attr(rPr, "u") ?? "none") !== "none") t = `<u>${t}</u>`;
      if (flag("i")) t = `<em>${t}</em>`;
      if (flag("b")) t = `<strong>${t}</strong>`;
      if (rPr && (attr(rPr, "strike") ?? "noStrike") !== "noStrike") t = `<s>${t}</s>`;
      const c = color(attr(child(child(rPr, "solidFill"), "srgbClr"), "val"));
      const sz = rPr && attr(rPr, "sz") ? clamp(num(attr(rPr, "sz")) / 100, 4, 200) : 0;
      if (sz && !size) size = sz;
      const css = [c ? `color:${c}` : "", sz ? `font-size:${(sz / slideWidthPt * 100).toFixed(3)}cqw` : ""].filter(Boolean).join(";");
      text += css ? `<span style="${css}">${t}</span>` : t;
    }
    const pt = size || defaultSize(phType, lvl);
    const auto = child(pPr, "buAutoNum"), char = child(pPr, "buChar");
    const none = Boolean(child(pPr, "buNone"));
    counters.length = lvl + 1;
    let bullet = "";
    if (text.trim() && !none && (auto || char || bulleted)) {
      if (auto) { counters[lvl] = (counters[lvl] ?? 0) + 1; bullet = `${counters[lvl]}.`; }
      else bullet = esc((attr(char, "char") ?? "•").slice(0, 2)) || "•";
    }
    const css = [`font-size:${(pt / slideWidthPt * 100).toFixed(3)}cqw`, lvl ? `margin-left:${(lvl * 1.6).toFixed(1)}em` : "",
      algn === "ctr" ? "text-align:center" : algn === "r" ? "text-align:right" : algn === "just" ? "text-align:justify" : "",
      phType === "title" || phType === "ctrTitle" ? "font-weight:600" : ""].filter(Boolean).join(";");
    return `<p style="${css}">${bullet ? `<span class="bu">${bullet}</span>` : ""}${text || "&nbsp;"}</p>`;
  }).join("");
}

/** unplaced: text of shapes with no position of their own (some exporters leave it out), shown together in one box. */
function slideShapes(container: Element, size: { w: number; h: number }, slideWidthPt: number, tf: Transform, unplaced: string[]): string {
  let html = "";
  const place = (box: Box, cls: string, inner: string, fill = "") => {
    const b = tf(box);
    const pct = (v: number, of: number) => clamp(v / of * 100, -50, 150).toFixed(3);
    html += `<div class="shape${cls}" style="left:${pct(b.x, size.w)}%;top:${pct(b.y, size.h)}%;width:${pct(b.w, size.w)}%;height:${pct(b.h, size.h)}%${fill ? `;background:${fill}` : ""}">${inner}</div>`;
  };
  for (const c of kids(container)) {
    const name = local(c);
    if (name === "sp" || name === "cxnSp") {
      const ph = find(c, "ph")[0];
      const phType = ph ? attr(ph, "type") ?? "" : null;
      if (phType === "dt" || phType === "ftr" || phType === "sldNum") continue;
      const spPr = child(c, "spPr");
      const box = xfrmBox(child(spPr, "xfrm")) ?? (phType !== null ? defaultBox(phType, size) : null);
      const txBody = child(c, "txBody");
      const text = txBody ? slideText(txBody, phType, slideWidthPt) : "";
      const fill = color(attr(child(child(spPr, "solidFill"), "srgbClr"), "val"));
      const hasText = Boolean(text.replace(/<p[^>]*>(&nbsp;)?<\/p>/g, ""));
      if (!box) { if (hasText) unplaced.push(text); continue; }
      if (!hasText && !fill) continue;
      const anchor = attr(child(txBody, "bodyPr"), "anchor") ?? (phType === "title" || phType === "ctrTitle" ? "ctr" : "t");
      place(box, anchor === "ctr" ? " mid" : anchor === "b" ? " bottom" : "", text, fill);
    } else if (name === "pic") {
      const box = xfrmBox(child(child(c, "spPr"), "xfrm"));
      if (box) place(box, " pic", "Picture");
    } else if (name === "graphicFrame") {
      const box = xfrmBox(child(c, "xfrm"));
      if (!box) continue;
      const tbl = find(c, "tbl")[0];
      if (tbl) {
        const rows = kids(tbl).filter((r) => local(r) === "tr").slice(0, MAX_ROWS).map((r) =>
          `<tr>${kids(r).filter((x) => local(x) === "tc").slice(0, MAX_COLS).map((tc) => `<td>${find(tc, "p").map((p) => find(p, "t").map((t) => esc(t.textContent ?? "")).join("")).filter(Boolean).join("<br>")}</td>`).join("")}</tr>`).join("");
        place(box, "", `<table>${rows}</table>`);
      } else place(box, " pic", find(c, "chart").length ? "Chart" : "Picture");
    } else if (name === "grpSp") {
      const x = child(child(c, "grpSpPr"), "xfrm");
      const outer = xfrmBox(x), chOff = child(x, "chOff"), chExt = child(x, "chExt");
      let inner = tf;
      if (outer && chOff && chExt) {
        const cx = num(attr(chOff, "x")), cy = num(attr(chOff, "y")), cw = num(attr(chExt, "cx"), 1) || 1, chh = num(attr(chExt, "cy"), 1) || 1;
        const sx = outer.w / cw, sy = outer.h / chh;
        inner = (b) => tf({ x: outer.x + (b.x - cx) * sx, y: outer.y + (b.y - cy) * sy, w: b.w * sx, h: b.h * sy });
      }
      html += slideShapes(c, size, slideWidthPt, inner, unplaced);
    }
  }
  return html;
}

const paragraphsOf = (n: Node) => find(n, "p").map((p) => find(p, "t").map((t) => esc(t.textContent ?? "")).join("")).filter((t) => t.trim());

function powerpoint(parts: Map<string, Buffer>): string | null {
  const slides = [...parts.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(naturalOrder);
  if (!slides.length) return null;
  const pres = parts.get("ppt/presentation.xml") && parse(parts.get("ppt/presentation.xml")!);
  const sz = pres ? find(pres, "sldSz")[0] : undefined;
  const size = { w: clamp(num(attr(sz, "cx"), 12192000), 914400, 51206400), h: clamp(num(attr(sz, "cy"), 6858000), 914400, 51206400) };
  const widthPt = size.w / EMU_PER_PT;
  return slides.map((name, i) => {
    const doc = parse(parts.get(name)!);
    const tree = doc ? find(doc, "spTree")[0] : undefined;
    const bgEl = doc ? find(doc, "bg")[0] : undefined;
    const bg = bgEl ? color(attr(find(bgEl, "srgbClr")[0], "val")) : "";
    const unplaced: string[] = [];
    let shapes = tree ? slideShapes(tree, size, widthPt, identity, unplaced) : "";
    if (unplaced.length) {
      // The first one usually is the title: it gets the top of the slide when nothing else is placed there.
      const all = shapes ? unplaced : unplaced.map((t, k) => (k === 0 ? t.replace(/<p style="/g, '<p style="font-weight:600;') : t));
      shapes += `<div class="shape" style="left:6%;top:${shapes ? 70 : 8}%;width:88%;height:${shapes ? 26 : 84}%">${all.join("")}</div>`;
    }
    const notesName = name.replace("slides/slide", "notesSlides/notesSlide");
    const notesDoc = parts.get(notesName) && parse(parts.get(notesName)!);
    const notes = notesDoc ? paragraphsOf(notesDoc).filter((t) => !/^\d+$/.test(t.trim())) : [];
    return `<section class="slide-wrap"><h2 class="slide-label">Slide ${i + 1} of ${slides.length}</h2>`
      + `<div class="slide" style="aspect-ratio:${Math.round(size.w / 1000)}/${Math.round(size.h / 1000)}${bg ? `;background:${bg}` : ""}">${shapes || `<div class="shape mid" style="left:0;top:0;width:100%;height:100%"><p class="note al-center">No text on this slide.</p></div>`}</div>`
      + `${notes.length ? `<div class="slide-notes"><strong>Notes:</strong> ${notes.join(" ")}</div>` : ""}</section>`;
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

function openDocument(parts: Map<string, Buffer>): { html: string; kind: Kind } | null {
  const doc = parts.get("content.xml") && parse(parts.get("content.xml")!);
  const body = doc && find(doc, "body")[0];
  if (!body) return null;
  const html = odfBlocks(body);
  if (find(body, "spreadsheet").length) return { html: html.replace(/(<h2 class="sheet">.*?<\/h2>)?<table>/g, (m, h: string | undefined) => `${h ?? ""}<div class="sheet-box"><table>`).replace(/<\/table>/g, "</table></div>"), kind: "sheet" };
  if (find(body, "presentation").length) return { html, kind: "slides" };
  return { html: `<div class="page">${html}</div>`, kind: "word" };
}

/** The document as a self-contained HTML page, or null when it can't be read (damaged, encrypted, old binary format). */
export function officePreviewHtml(content: Buffer, filename: string): string | null {
  if (content.length < 4 || content.length > MAX_INPUT || content.readUInt32LE(0) !== 0x04034b50) return null;
  const parts = readZip(content, (n) =>
    n === "word/document.xml" || n === "word/numbering.xml" || /^xl\/(workbook|sharedStrings)\.xml$/.test(n) || n === "xl/_rels/workbook.xml.rels" || /^xl\/worksheets\/[^/]+\.xml$/.test(n)
    || n === "ppt/presentation.xml" || /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(n) || n === "content.xml");
  let result: { html: string; kind: Kind } | null = null;
  const as = (kind: Kind) => (html: string | null) => (html === null ? null : { html, kind });
  try {
    result = parts.has("word/document.xml") ? as("word")(word(parts))
      : parts.has("xl/workbook.xml") ? as("sheet")(excel(parts))
      : [...parts.keys()].some((n) => n.startsWith("ppt/slides/")) ? as("slides")(powerpoint(parts))
      : parts.has("content.xml") ? openDocument(parts) : null;
  } catch {
    return null;
  }
  if (result === null) return null;
  let body = result.html;
  if (!body.replace(/<div class="page"><\/div>/g, "").trim()) body = `<div class="page"><p class="note">This document has no text to show.</p></div>`;
  if (body.length > MAX_HTML) body = `${body.slice(0, MAX_HTML).replace(/<[^>]*$/, "")}<p class="note">The preview stops here. Download the file to see all of it.</p>`;
  return page(filename, result.kind, body);
}
