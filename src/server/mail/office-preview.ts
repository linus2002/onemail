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
 *
 * Size: each cell's or run's text is cut at MAX_CELL characters, and building stops once
 * the page reaches MAX_HTML (a note then says the preview stops there), so a small file
 * that repeats one long text many times can't make a huge page.
 */
import { DOMParser } from "@xmldom/xmldom";
import { readZip } from "./attachment-text";
import { isLang, type Lang } from "../../lib/languages";

const MAX_INPUT = 25 * 1024 * 1024;
const MAX_ROWS = 1000, MAX_COLS = 60, MAX_SHEETS = 20, MAX_HTML = 3 * 1024 * 1024;
/** Characters of one cell's or text run's text. */
const MAX_CELL = 32 * 1024;
/** Characters taken from a workbook's shared strings in all. */
const MAX_SHARED = 8 * 1024 * 1024;
/**
 * Uncompressed XML read from the file: per part, and in all. Conversion is synchronous (it holds the server's event
 * loop), and the parsed DOM takes many times the XML's size, so this is kept well below the text extractor's limits.
 */
const MAX_PART = 6 * 1024 * 1024, MAX_PARTS = 16 * 1024 * 1024;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const naturalOrder = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
const kids = (n: Node): Element[] => Array.from((n.childNodes ?? []) as unknown as ArrayLike<Node>).filter((c): c is Element => c.nodeType === 1);
const local = (e: Element) => e.localName ?? e.nodeName.replace(/^.*:/, "");
const attrs = (e: Element) => Array.from(e.attributes as unknown as ArrayLike<Attr>);
// A missing attribute is null (xmldom's getAttribute gives "" for one that isn't there, so check it exists).
const attr = (e: Element | undefined, name: string): string | null => !e ? null
  : e.hasAttribute(name) ? e.getAttribute(name) : attrs(e).find((a) => (a.localName ?? a.name) === name.replace(/^.*:/, ""))?.value ?? null;
/** A relationship id (r:id, whatever the prefix), not a plain id="…". */
const relId = (e: Element | undefined) => (e ? attrs(e).find((a) => (a.localName ?? a.name.replace(/^.*:/, "")) === "id" && (a.prefix || a.name.includes(":")))?.value ?? null : null);
const find = (e: Node, name: string): Element[] => { const out: Element[] = []; const walk = (n: Node) => { for (const c of kids(n)) { if (local(c) === name) out.push(c); walk(c); } }; walk(e); return out; };

function parse(xml: Buffer): Document | null {
  const text = xml.toString("utf8");
  if (/<!DOCTYPE/i.test(text)) return null; // never resolve entities
  let failed = false;
  const doc = new DOMParser({ errorHandler: { error: () => { failed = true; }, fatalError: () => { failed = true; } } }).parseFromString(text, "text/xml");
  return failed || !doc?.documentElement ? null : doc;
}
const parsePart = (parts: Map<string, Buffer>, name: string) => (parts.has(name) ? parse(parts.get(name)!) : null);

/** A checked "RRGGBB" colour as CSS, or "" (anything else, including "auto", is ignored). */
const color = (v: string | null | undefined) => (v && /^[0-9a-f]{6}$/i.test(v) ? `#${v.toLowerCase()}` : "");
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
/** A number attribute; a missing, empty or non-numeric value gives the fallback. */
const num = (v: string | null | undefined, fallback = 0) => { if (v == null || !v.trim()) return fallback; const n = Number(v); return Number.isFinite(n) ? n : fallback; };
const child = (e: Element | undefined, name: string) => (e ? kids(e).find((x) => local(x) === name) : undefined);

// ---------------------------------------------------------------- one conversion's language and size budget
const LANG_INDEX: Record<Exclude<Lang, "en">, number> = { es: 0, fr: 1, de: 2, pt: 3, fil: 4 };
/** The few labels the preview writes itself: English, then es, fr, de, pt, fil. */
const LABELS: Record<string, [string, string, string, string, string]> = {
  "Slide {i} of {n}": ["Diapositiva {i} de {n}", "Diapositive {i} sur {n}", "Folie {i} von {n}", "Slide {i} de {n}", "Slide {i} sa {n}"],
  "Slide": ["Diapositiva", "Diapositive", "Folie", "Slide", "Slide"],
  "Sheet {n}": ["Hoja {n}", "Feuille {n}", "Tabelle {n}", "Planilha {n}", "Sheet {n}"],
  "Notes:": ["Notas:", "Notes :", "Notizen:", "Anotações:", "Mga tala:"],
  "Picture": ["Imagen", "Image", "Bild", "Imagem", "Larawan"],
  "Chart": ["Gráfico", "Graphique", "Diagramm", "Gráfico", "Tsart"],
  "[picture]": ["[imagen]", "[image]", "[Bild]", "[imagem]", "[larawan]"],
  "Empty sheet.": ["Hoja vacía.", "Feuille vide.", "Leeres Tabellenblatt.", "Planilha vazia.", "Walang laman ang sheet."],
  "This sheet couldn't be read.": ["No se pudo leer esta hoja.", "Impossible de lire cette feuille.", "Dieses Tabellenblatt konnte nicht gelesen werden.", "Não foi possível ler esta planilha.", "Hindi mabasa ang sheet na ito."],
  "Only the first {rows} rows and {cols} columns are shown.": ["Solo se muestran las primeras {rows} filas y {cols} columnas.", "Seules les {rows} premières lignes et {cols} premières colonnes sont affichées.", "Es werden nur die ersten {rows} Zeilen und {cols} Spalten angezeigt.", "Apenas as primeiras {rows} linhas e {cols} colunas são exibidas.", "Ang unang {rows} na row at {cols} na column lang ang ipinapakita."],
  "No text on this slide.": ["Esta diapositiva no tiene texto.", "Aucun texte sur cette diapositive.", "Auf dieser Folie ist kein Text.", "Este slide não tem texto.", "Walang teksto sa slide na ito."],
  "This document has no text to show.": ["Este documento no tiene texto que mostrar.", "Ce document ne contient aucun texte à afficher.", "Dieses Dokument enthält keinen Text, der angezeigt werden kann.", "Este documento não tem texto para mostrar.", "Walang tekstong maipapakita sa dokumentong ito."],
  "The preview stops here. Download the file to see all of it.": ["La vista previa termina aquí. Descarga el archivo para verlo completo.", "L'aperçu s'arrête ici. Téléchargez le fichier pour le voir en entier.", "Die Vorschau endet hier. Laden Sie die Datei herunter, um alles zu sehen.", "A pré-visualização termina aqui. Baixe o arquivo para ver tudo.", "Hanggang dito lang ang preview. I-download ang file para makita ang kabuuan."],
};

/** The conversion under way (conversions are synchronous, so one at a time). */
let ctx: { lang: Lang; spent: number } = { lang: "en", spent: 0 };
/** A label in the reader's language, escaped, with {placeholders} filled in. */
function L(key: string, vars: Record<string, string | number> = {}): string {
  const row = ctx.lang === "en" ? undefined : LABELS[key];
  const s = row?.[LANG_INDEX[ctx.lang as Exclude<Lang, "en">]] ?? key;
  return esc(s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)));
}
/** The page has reached its size: builders stop adding to it. */
const full = () => ctx.spent >= MAX_HTML;
/** Counts markup against the page's size. */
const spend = (s: string) => { ctx.spent += s.length; return s; };
/** Text from the document: cut at MAX_CELL characters, escaped, and counted against the page's size. */
const text = (s: string) => spend(esc(s.length > MAX_CELL ? `${s.slice(0, MAX_CELL)}…` : s));

type Kind = "word" | "sheet" | "slides";
const FONT = `Calibri,Carlito,"Segoe UI",system-ui,-apple-system,Arial,sans-serif`;

const TITLE = "<title></title>";
/** The page, with an empty <title> (filled in per request by withTitle: the converted page is shared by everyone who has the same file). */
const page = (kind: Kind, body: string) => `<!doctype html><html><head><meta charset="utf-8">${TITLE}<style>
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
.slide-wrap{max-width:960px;margin:0 auto 28px}.slide-label{margin:0 0 6px;font-size:12px;font-weight:400;color:#57606a}
.slide{position:relative;container-type:inline-size;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.15),0 6px 20px rgba(0,0,0,.08);overflow:hidden;line-height:1.15}
.shape{position:absolute;display:flex;flex-direction:column;justify-content:flex-start;overflow:hidden;padding:.6cqw .9cqw;overflow-wrap:anywhere}
.shape.mid{justify-content:center}.shape.bottom{justify-content:flex-end}.shape p{margin:0 0 .35em}.shape p:last-child{margin-bottom:0}
.shape .bu{display:inline-block;min-width:1.1em}.shape table{border-collapse:collapse;width:100%;font-size:1.4cqw}.shape td{border:1px solid #c8ccd1;padding:.4cqw .6cqw;vertical-align:top}
.shape.pic{border:1px dashed #b6bcc4;background:#f3f4f6;color:#8a929c;align-items:center;justify-content:center;font-size:1.3cqw}
.slide-notes{margin-top:8px;padding:8px 12px;background:#fff;border-radius:4px;font-size:13px;color:#57606a}.slide-notes strong{color:#1f2328;font-weight:600}
.slide-box{background:#fff;border-radius:4px;padding:16px 24px;margin-bottom:16px;box-shadow:0 1px 3px rgba(0,0,0,.12)}
@media (max-width:700px){body{padding:12px 8px}.page{padding:32px 24px;min-height:0}}
</style></head><body class="${kind}">${body}</body></html>`;

/** A zip path resolved from a folder ("ppt/slides") and a relationship target ("../notesSlides/x.xml", "/ppt/x.xml"). */
function resolvePath(dir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const segs = dir.split("/").filter(Boolean);
  for (const s of target.split("/")) { if (s === "..") segs.pop(); else if (s && s !== ".") segs.push(s); }
  return segs.join("/");
}

/** A part's relationships (from dir/_rels/name.rels): id → resolved path and type. */
function relsOf(parts: Map<string, Buffer>, path: string): Map<string, { target: string; type: string }> {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash), name = path.slice(slash + 1);
  const doc = parsePart(parts, `${dir}/_rels/${name}.rels`);
  const out = new Map<string, { target: string; type: string }>();
  for (const r of doc ? find(doc, "Relationship") : []) {
    if (/^external$/i.test(attr(r, "TargetMode") ?? "")) continue;
    out.set(attr(r, "Id") ?? "", { target: resolvePath(dir, attr(r, "Target") ?? ""), type: attr(r, "Type") ?? "" });
  }
  return out;
}

// ---------------------------------------------------------------- Word
const PAGE_BREAK = "<!--page-->";
/** Wraps each page's part of `html` on its own, so a page break inside never splits a tag. */
const wrap = (html: string, open: string, close: string) => html.split(PAGE_BREAK).map((s) => (s ? `${open}${s}${close}` : s)).join(PAGE_BREAK);
/** Something to show: text, a line break or a picture (not just empty formatting). */
const hasContent = (html: string) => /<br>|class="pic-inline/.test(html) || /\S/.test(html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, ""));
/** Content controls and custom XML wrap rows, cells and paragraphs: look through them. */
const WRAPPERS = new Set(["sdt", "sdtContent", "customXml"]);
function kidsThrough(e: Element, name: string): Element[] {
  const out: Element[] = [];
  for (const c of kids(e)) {
    const n = local(c);
    if (n === name) out.push(c);
    else if (WRAPPERS.has(n)) out.push(...kidsThrough(c, name));
  }
  return out;
}

/** Which numbered lists are numbered (ol) rather than bulleted (ul), per numId and level, from word/numbering.xml. */
type Numbering = (numId: string, level: number) => "ol" | "ul";
function wordNumbering(parts: Map<string, Buffer>): Numbering {
  const doc = parsePart(parts, "word/numbering.xml");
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
      if (full()) break;
      const name = local(c);
      if (name === "r") {
        const pr = child(c, "rPr");
        const prop = (tag: string) => child(pr, tag);
        const on = (tag: string) => { const x = prop(tag); return Boolean(x) && !/^(0|false|none)$/i.test(attr(x!, "w:val") ?? ""); };
        let html = "";
        for (const t of kids(c)) {
          const tn = local(t);
          if (tn === "t") html += text(t.textContent ?? "");
          else if (tn === "tab") html += "\t";
          else if (tn === "br" && attr(t, "w:type") === "page") html += PAGE_BREAK;
          else if (tn === "br" || tn === "cr") html += "<br>";
          else if (tn === "drawing" || tn === "pict") html += spend(`<span class="pic-inline note">${L("[picture]")}</span>`);
        }
        if (!html) continue;
        const vert = attr(prop("vertAlign"), "w:val");
        if (vert === "superscript") html = wrap(html, "<sup>", "</sup>");
        else if (vert === "subscript") html = wrap(html, "<sub>", "</sub>");
        if (on("strike") || on("dstrike")) html = wrap(html, "<s>", "</s>");
        if (on("u") && !link) html = wrap(html, "<u>", "</u>");
        if (on("i")) html = wrap(html, "<em>", "</em>");
        if (on("b")) html = wrap(html, "<strong>", "</strong>");
        const hl = attr(prop("highlight"), "w:val");
        if (hl && hl !== "none") html = wrap(html, "<mark>", "</mark>");
        const css = [
          !link && color(attr(prop("color"), "w:val")) ? `color:${color(attr(prop("color"), "w:val"))}` : "",
          prop("sz") ? `font-size:${clamp(num(attr(prop("sz"), "w:val"), 22) / 2, 6, 72)}pt` : "",
        ].filter(Boolean).join(";");
        out += css ? wrap(html, `<span style="${css}">`, "</span>") : html;
      } else if (name === "hyperlink") out += wrap(walk(c, true), `<span class="link">`, "</span>");
      else if (name === "ins" || name === "smartTag" || name === "sdt" || name === "sdtContent" || name === "fldSimple" || name === "customXml") out += walk(c, link);
    }
    return out;
  };
  return walk(p, false);
}

export type ListItem = { level: number; tag: "ol" | "ul"; html: string };
/**
 * Nested lists: a deeper item goes inside the item before it; a change between bullets and numbers starts a new
 * list. Built in one pass (a stack of open lists; an item's </li> waits until the next item at its level or above).
 */
export function listHtml(items: ListItem[]): string {
  const out: string[] = [];
  const open: { level: number; tag: "ol" | "ul" }[] = [];
  const close = () => { const top = open.pop()!; out.push(`</li></${top.tag}>`); };
  for (const it of items) {
    while (open.length && open[open.length - 1]!.level > it.level) close();
    const top = open[open.length - 1];
    if (top && top.level === it.level && top.tag !== it.tag) close();
    const cur = open[open.length - 1];
    if (cur && cur.level === it.level) out.push(`</li><li>${it.html}`);
    else { open.push({ level: it.level, tag: it.tag }); out.push(`<${it.tag}><li>${it.html}`); }
  }
  while (open.length) close();
  return out.join("");
}

function wordBlocks(container: Element, numbering: Numbering, top: boolean): string {
  const html: string[] = [];
  let list: ListItem[] = [];
  const flush = () => { if (list.length) { html.push(listHtml(list)); list = []; } };
  for (const c of kids(container)) {
    if (full()) break;
    const name = local(c);
    if (name === "p") {
      const pr = child(c, "pPr");
      const sv = attr(child(pr, "pStyle"), "w:val") ?? "";
      const title = /^Title$/i.test(sv);
      const level = title ? 1 : Number(/^Heading\s?(\d)$/i.exec(sv)?.[1] ?? 0);
      const numPr = child(pr, "numPr");
      const numId = attr(child(numPr, "numId"), "w:val") ?? "";
      // Numbering on the paragraph decides (numId 0 turns a list style's numbering off); else the list styles.
      const inList = numPr ? numId !== "0" : /^List(Bullet|Number)\d*$/i.test(sv);
      let runs = wordRuns(c);
      if (!top) runs = runs.split(PAGE_BREAK).join("");
      const breakBefore = top && Boolean(child(pr, "pageBreakBefore")) && !/^(0|false)$/i.test(attr(child(pr, "pageBreakBefore"), "w:val") ?? "");
      if (inList) {
        const item = runs.split(PAGE_BREAK).join("");
        if (hasContent(item)) {
          const lv = clamp(num(attr(child(numPr, "ilvl"), "w:val")), 0, 8);
          list.push({ level: lv, tag: numId ? numbering(numId, lv) : /Number/i.test(sv) ? "ol" : "ul", html: item });
        }
        continue;
      }
      flush();
      if (breakBefore) html.push(PAGE_BREAK);
      const jc = attr(child(pr, "jc"), "w:val") ?? "";
      const cls = [/^(center)$/.test(jc) ? "al-center" : /^(right|end)$/.test(jc) ? "al-right" : /^(both|distribute)$/.test(jc) ? "al-justify" : "", title ? "title" : /^Subtitle$/i.test(sv) ? "subtitle" : ""].filter(Boolean).join(" ");
      const ind = child(pr, "ind");
      const left = ind ? clamp(num(attr(ind, "w:left") ?? attr(ind, "w:start")) / 20, 0, 200) : 0;
      const at = `${cls ? ` class="${cls}"` : ""}${left && !level ? ` style="margin-left:${left}pt"` : ""}`;
      const h = `h${Math.min(level, 6)}`;
      // A page break inside a paragraph splits it, so each part lands on its own page (empty parts are left out).
      html.push(runs.split(PAGE_BREAK).map((piece) => (!hasContent(piece) ? "" : level ? `<${h}${at}>${piece}</${h}>` : `<p${at}>${piece}</p>`)).join(PAGE_BREAK));
    } else if (name === "tbl") {
      flush();
      const rows: string[] = [];
      for (const r of kidsThrough(c, "tr").slice(0, MAX_ROWS)) {
        if (full()) break;
        const header = Boolean(child(child(r, "trPr"), "tblHeader"));
        const cells = kidsThrough(r, "tc").slice(0, MAX_COLS).map((cell) => {
          const tcPr = child(cell, "tcPr");
          const span = clamp(num(attr(child(tcPr, "gridSpan"), "w:val"), 1), 1, MAX_COLS);
          const vMerge = child(tcPr, "vMerge");
          const continued = Boolean(vMerge) && (attr(vMerge!, "w:val") ?? "continue") === "continue";
          const tag = header ? "th" : "td";
          return `<${tag}${span > 1 ? ` colspan="${span}"` : ""}${continued ? ` class="merged"` : ""}>${continued ? "" : wordBlocks(cell, numbering, false)}</${tag}>`;
        });
        rows.push(`<tr>${cells.join("")}</tr>`);
      }
      html.push(`<table>${rows.join("")}</table>`);
    } else if (WRAPPERS.has(name)) {
      flush();
      html.push(wordBlocks(c, numbering, top));
    }
  }
  flush();
  return html.join("");
}

function word(parts: Map<string, Buffer>): string | null {
  const doc = parsePart(parts, "word/document.xml");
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

type NumberFormat = { kind: "date" | "time" | "datetime" } | { kind: "percent"; decimals: number }
  /** A duration ([h]:mm, [mm]:ss, [s]): the first unit counts past 24 hours / 60 minutes. */
  | { kind: "elapsed"; unit: "h" | "m" | "s"; seconds: boolean } | null;
/** The number format of each cell style (the c element's s="…"), from xl/styles.xml: dates, times and percentages. */
function excelFormats(parts: Map<string, Buffer>): (style: string | null) => NumberFormat {
  const doc = parsePart(parts, "xl/styles.xml");
  if (!doc) return () => null;
  const custom = new Map(find(doc, "numFmt").map((n) => [attr(n, "numFmtId") ?? "", attr(n, "formatCode") ?? ""]));
  const xfs = find(doc, "cellXfs")[0];
  const ids = xfs ? kids(xfs).filter((x) => local(x) === "xf").map((x) => attr(x, "numFmtId") ?? "0") : [];
  const known = new Map<string, NumberFormat>();
  const classify = (id: string): NumberFormat => {
    const n = Number(id);
    // A format the file writes out itself decides (East Asian workbooks spell out their built-in date formats).
    const code = custom.get(id);
    if (!code) {
      if (n === 46) return { kind: "elapsed", unit: "h", seconds: true }; // [h]:mm:ss
      if (n >= 14 && n <= 17) return { kind: "date" };
      if ((n >= 18 && n <= 21) || n === 45 || n === 47) return { kind: "time" };
      if (n === 22) return { kind: "datetime" };
      if (n === 9) return { kind: "percent", decimals: 0 };
      if (n === 10) return { kind: "percent", decimals: 2 };
      // The East Asian built-in formats (their exact form depends on the language): 32 and 33 are times, the rest dates.
      if (n === 32 || n === 33) return { kind: "time" };
      if ((n >= 27 && n <= 36) || (n >= 50 && n <= 58)) return { kind: "date" };
      return null;
    }
    const section = code.split(";")[0]!.replace(/"[^"]*"|\\.|_.|\*./g, "");
    const elapsed = /\[(h+|m+|s+)\]/i.exec(section);
    // Quoted text, escaped characters and [colour]/[$-locale] parts say nothing about the kind of number.
    const c = section.replace(/\[[^\]]*\]/g, "");
    if (elapsed) { const unit = elapsed[1]![0]!.toLowerCase() as "h" | "m" | "s"; return { kind: "elapsed", unit, seconds: unit !== "s" && /s/i.test(c) }; }
    if (c.includes("%")) return { kind: "percent", decimals: /\.(0+)/.exec(c)?.[1]?.length ?? 0 };
    const date = /[yd]/i.test(c), time = /[hs]/i.test(c);
    return date && time ? { kind: "datetime" } : date ? { kind: "date" } : time ? { kind: "time" } : null;
  };
  return (style) => {
    const id = ids[num(style, 0)] ?? "0";
    if (!known.has(id)) known.set(id, classify(id));
    return known.get(id)!;
  };
}

/**
 * An Excel serial date (days since 1900, with its leap-year quirk, or since 1904) as YYYY-MM-DD, HH:MM or both.
 * Below 1 in the 1900 system there's no real date (Excel shows the made-up "1900-01-00"): a date and time then
 * shows only its time, and a plain date its number.
 */
function excelDate(v: number, date1904: boolean, kind: "date" | "time" | "datetime"): string | null {
  if (!Number.isFinite(v) || v < 0 || v > 2958466) return null;
  if (!date1904 && v < 1 && kind !== "time") { if (kind === "date") return null; kind = "time"; }
  const DAY = 86_400_000;
  const ms = Math.round(((date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)) + (!date1904 && v < 60 ? v + 1 : v) * DAY) / 1000) * 1000;
  const iso = new Date(ms).toISOString();
  const time = iso.slice(17, 19) === "00" ? iso.slice(11, 16) : iso.slice(11, 19);
  return kind === "date" ? iso.slice(0, 10) : kind === "time" ? time : `${iso.slice(0, 10)} ${time}`;
}

/** A duration in days as [h]:mm(:ss), [m]:ss or [s]. */
function excelElapsed(days: number, unit: "h" | "m" | "s", seconds: boolean): string {
  if (Math.abs(days) > 1e7) return String(days);
  const total = Math.round(Math.abs(days) * 86_400), sign = days < 0 && total ? "-" : "";
  const two = (x: number) => String(x).padStart(2, "0");
  const ss = seconds ? `:${two(total % 60)}` : "";
  if (unit === "s") return `${sign}${total}`;
  if (unit === "m") return `${sign}${Math.floor(total / 60)}${ss}`;
  return `${sign}${Math.floor(total / 3600)}:${two(Math.floor(total / 60) % 60)}${ss}`;
}

/** A number cell as shown: its date, time or percentage format, else at most 15 significant digits (0.1 + 0.2 shows 0.3). */
function excelNumber(v: string, format: NumberFormat, date1904: boolean): string {
  const n = Number(v);
  if (!v.trim() || !Number.isFinite(n)) return v;
  if (format?.kind === "percent") return `${(n * 100).toFixed(clamp(format.decimals, 0, 10))}%`;
  if (format?.kind === "elapsed") return excelElapsed(n, format.unit, format.seconds);
  if (format) return excelDate(n, date1904, format.kind) ?? v;
  return String(Number(n.toPrecision(15)));
}

function excel(parts: Map<string, Buffer>): string | null {
  const wb = parsePart(parts, "xl/workbook.xml");
  if (!wb) return null;
  const date1904 = /^(1|true)$/i.test(attr(find(wb, "workbookPr")[0], "date1904") ?? "");
  const rels = parsePart(parts, "xl/_rels/workbook.xml.rels");
  const target = new Map((rels ? find(rels, "Relationship") : []).map((r) => [attr(r, "Id") ?? "", (attr(r, "Target") ?? "").replace(/^\/?(xl\/)?/, "xl/")]));
  const ssDoc = parsePart(parts, "xl/sharedStrings.xml");
  // Each shared string is cut at MAX_CELL characters, and only MAX_SHARED characters are taken in all.
  let sharedChars = 0;
  const shared = ssDoc ? find(ssDoc, "si").map((si) => {
    if (sharedChars >= MAX_SHARED) return "";
    let s = "";
    for (const t of find(si, "t")) { if (local(t.parentNode as Element) === "rPh") continue; s += t.textContent ?? ""; if (s.length > MAX_CELL) break; }
    s = s.slice(0, MAX_CELL);
    sharedChars += s.length;
    return s;
  }) : [];
  const formatOf = excelFormats(parts);
  const html: string[] = [];
  for (const [i, sheet] of find(wb, "sheet").slice(0, MAX_SHEETS).entries()) {
    if (full()) break;
    const path = target.get(relId(sheet) ?? "") ?? `xl/worksheets/sheet${i + 1}.xml`;
    const ws = parsePart(parts, path);
    html.push(`<h2 class="sheet">${text(attr(sheet, "name") ?? "") || L("Sheet {n}", { n: i + 1 })}</h2>`);
    if (!ws) { html.push(`<div class="sheet-box"><p class="note">${L("This sheet couldn't be read.")}</p></div>`); continue; }
    const grid = new Map<number, Map<number, { value: string; num: boolean }>>();
    let maxCol = -1, cut = false, nextRow = 1;
    for (const [ri, row] of find(ws, "row").entries()) {
      if (ri >= MAX_ROWS) { cut = true; break; }
      // Rows and cells without a reference follow the one before.
      const r = Math.trunc(num(attr(row, "r"), nextRow));
      nextRow = r + 1;
      let nextCol = 0;
      for (const c of kids(row).filter((x) => local(x) === "c")) {
        const ref = attr(c, "r");
        const col = ref && /^[A-Z]+/i.test(ref) ? colIndex(ref) : nextCol;
        nextCol = col + 1;
        if (col >= MAX_COLS) { cut = true; continue; }
        const t = attr(c, "t");
        const v = kids(c).find((x) => local(x) === "v")?.textContent ?? "";
        const isNum = (!t || t === "n") && v.trim() !== "" && Number.isFinite(Number(v));
        const value = t === "s" ? shared[num(v, -1)] ?? ""
          : t === "inlineStr" ? find(c, "t").map((x) => x.textContent ?? "").join("").slice(0, MAX_CELL)
          : t === "b" ? (v === "1" ? "TRUE" : "FALSE")
          : isNum ? excelNumber(v, formatOf(attr(c, "s")), date1904) : v;
        if (!value) continue;
        if (!grid.has(r)) grid.set(r, new Map());
        grid.get(r)!.set(col, { value, num: isNum });
        maxCol = Math.max(maxCol, col);
      }
    }
    if (!grid.size) { html.push(`<div class="sheet-box"><p class="note">${L("Empty sheet.")}</p></div>`); continue; }
    const rows = [...grid.keys()].sort((a, b) => a - b);
    const head = `<thead><tr><th></th>${Array.from({ length: maxCol + 1 }, (_, k) => `<th>${colName(k)}</th>`).join("")}</tr></thead>`;
    const td = (v?: { value: string; num: boolean }) => `<td${v?.num ? ` class="num"` : ""}>${v && !full() ? text(v.value) : ""}</td>`;
    const body: string[] = [];
    for (const r of rows) {
      if (full()) break;
      const cells = grid.get(r)!;
      body.push(spend(`<tr><th>${r}</th>${Array.from({ length: maxCol + 1 }, (_, k) => td(cells.get(k))).join("")}</tr>`));
    }
    html.push(`<div class="sheet-box"><table>${head}<tbody>${body.join("")}</tbody></table></div>`);
    if (cut) html.push(`<p class="note">${L("Only the first {rows} rows and {cols} columns are shown.", { rows: MAX_ROWS, cols: MAX_COLS })}</p>`);
  }
  return html.join("");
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

/** White or nearly: unreadable on the white slide shown when the real background (from the layout or theme) isn't known. */
function nearWhite(css: string): boolean {
  const n = parseInt(css.slice(1), 16);
  return 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255) > 225;
}

/** backdrop: the shape or the slide has a colour of its own, so light text on it is meant (and readable). */
function slideText(txBody: Element, phType: string | null, slideWidthPt: number, backdrop: boolean): string {
  const bulleted = phType === "body" || phType === "obj" || phType === "";
  const counters: number[] = [];
  return kids(txBody).filter((p) => local(p) === "p").map((p) => {
    const pPr = child(p, "pPr");
    const lvl = clamp(num(attr(pPr, "lvl")), 0, 8);
    const algn = attr(pPr, "algn") ?? "";
    let size = 0, html = "";
    for (const r of kids(p)) {
      const rn = local(r);
      if (rn === "br") { html += "<br>"; continue; }
      if (rn !== "r" && rn !== "fld") continue;
      const rPr = child(r, "rPr");
      let t = text(child(r, "t")?.textContent ?? "");
      if (!t) continue;
      const flag = (name: string) => Boolean(rPr) && /^(1|true)$/i.test(attr(rPr!, name) ?? "");
      if (rPr && (attr(rPr, "u") ?? "none") !== "none") t = `<u>${t}</u>`;
      if (flag("i")) t = `<em>${t}</em>`;
      if (flag("b")) t = `<strong>${t}</strong>`;
      if (rPr && (attr(rPr, "strike") ?? "noStrike") !== "noStrike") t = `<s>${t}</s>`;
      let c = color(attr(child(child(rPr, "solidFill"), "srgbClr"), "val"));
      if (c && !backdrop && nearWhite(c)) c = "";
      const sz = rPr && attr(rPr, "sz") ? clamp(num(attr(rPr, "sz")) / 100, 4, 200) : 0;
      if (sz && !size) size = sz;
      const css = [c ? `color:${c}` : "", sz ? `font-size:${(sz / slideWidthPt * 100).toFixed(3)}cqw` : ""].filter(Boolean).join(";");
      html += css ? `<span style="${css}">${t}</span>` : t;
    }
    const pt = size || defaultSize(phType, lvl);
    const auto = child(pPr, "buAutoNum"), char = child(pPr, "buChar");
    const none = Boolean(child(pPr, "buNone"));
    counters.length = lvl + 1;
    let bullet = "";
    if (html.trim() && !none && (auto || char || bulleted)) {
      if (auto) { counters[lvl] = (counters[lvl] ?? 0) + 1; bullet = `${counters[lvl]}.`; }
      else bullet = esc((attr(char, "char") ?? "•").slice(0, 2)) || "•";
    }
    const css = [`font-size:${(pt / slideWidthPt * 100).toFixed(3)}cqw`, lvl ? `margin-left:${(lvl * 1.6).toFixed(1)}em` : "",
      algn === "ctr" ? "text-align:center" : algn === "r" ? "text-align:right" : algn === "just" ? "text-align:justify" : "",
      phType === "title" || phType === "ctrTitle" ? "font-weight:600" : ""].filter(Boolean).join(";");
    return `<p style="${css}">${bullet ? `<span class="bu">${bullet}</span>` : ""}${html || "&nbsp;"}</p>`;
  }).join("");
}

type SlideInfo = { size: { w: number; h: number }; widthPt: number; hasBg: boolean };
/** unplaced: text of shapes with no position of their own (some exporters leave it out), shown together in one box. */
function slideShapes(container: Element, s: SlideInfo, tf: Transform, unplaced: string[]): string {
  const { size, widthPt } = s;
  let html = "";
  const place = (box: Box, cls: string, inner: string, fill = "") => {
    const b = tf(box);
    const pct = (v: number, of: number) => clamp(v / of * 100, -50, 150).toFixed(3);
    html += spend(`<div class="shape${cls}" style="left:${pct(b.x, size.w)}%;top:${pct(b.y, size.h)}%;width:${pct(b.w, size.w)}%;height:${pct(b.h, size.h)}%${fill ? `;background:${fill}` : ""}">${inner}</div>`);
  };
  for (const c of kids(container)) {
    if (full()) break;
    const name = local(c);
    if (name === "sp" || name === "cxnSp") {
      const ph = find(c, "ph")[0];
      const phType = ph ? attr(ph, "type") ?? "" : null;
      if (phType === "dt" || phType === "ftr" || phType === "sldNum") continue;
      const spPr = child(c, "spPr");
      const box = xfrmBox(child(spPr, "xfrm")) ?? (phType !== null ? defaultBox(phType, size) : null);
      const txBody = child(c, "txBody");
      const fill = color(attr(child(child(spPr, "solidFill"), "srgbClr"), "val"));
      const inner = txBody ? slideText(txBody, phType, widthPt, s.hasBg || Boolean(fill)) : "";
      const hasText = Boolean(inner.replace(/<p[^>]*>(&nbsp;)?<\/p>/g, ""));
      if (!box) { if (hasText) unplaced.push(inner); continue; }
      if (!hasText && !fill) continue;
      const anchor = attr(child(txBody, "bodyPr"), "anchor") ?? (phType === "title" || phType === "ctrTitle" ? "ctr" : "t");
      place(box, anchor === "ctr" ? " mid" : anchor === "b" ? " bottom" : "", inner, fill);
    } else if (name === "pic") {
      const box = xfrmBox(child(child(c, "spPr"), "xfrm"));
      if (box) place(box, " pic", L("Picture"));
    } else if (name === "graphicFrame") {
      const box = xfrmBox(child(c, "xfrm"));
      if (!box) continue;
      const tbl = find(c, "tbl")[0];
      if (tbl) {
        const rows = kids(tbl).filter((r) => local(r) === "tr").slice(0, MAX_ROWS).map((r) =>
          `<tr>${kids(r).filter((x) => local(x) === "tc").slice(0, MAX_COLS).map((tc) => `<td>${find(tc, "p").map((p) => find(p, "t").map((t) => text(t.textContent ?? "")).join("")).filter(Boolean).join("<br>")}</td>`).join("")}</tr>`).join("");
        place(box, "", `<table>${rows}</table>`);
      } else place(box, " pic", find(c, "chart").length ? L("Chart") : L("Picture"));
    } else if (name === "grpSp") {
      const x = child(child(c, "grpSpPr"), "xfrm");
      const outer = xfrmBox(x), chOff = child(x, "chOff"), chExt = child(x, "chExt");
      let inner = tf;
      if (outer && chOff && chExt) {
        const cx = num(attr(chOff, "x")), cy = num(attr(chOff, "y")), cw = num(attr(chExt, "cx"), 1) || 1, chh = num(attr(chExt, "cy"), 1) || 1;
        const sx = outer.w / cw, sy = outer.h / chh;
        inner = (b) => tf({ x: outer.x + (b.x - cx) * sx, y: outer.y + (b.y - cy) * sy, w: b.w * sx, h: b.h * sy });
      }
      html += slideShapes(c, s, inner, unplaced);
    }
  }
  return html;
}

const paragraphsOf = (n: Node) => find(n, "p").map((p) => find(p, "t").map((t) => text(t.textContent ?? "")).join("")).filter((t) => t.trim());

/** The slides in the deck's order (p:sldIdLst); without that list, the slide files in name order. */
function slideOrder(parts: Map<string, Buffer>, pres: Document | null): string[] {
  const list = pres ? find(pres, "sldIdLst")[0] : undefined;
  const rels = relsOf(parts, "ppt/presentation.xml");
  if (list && rels.size) {
    const out: string[] = [];
    for (const s of kids(list).filter((x) => local(x) === "sldId")) {
      const path = rels.get(relId(s) ?? "")?.target;
      if (path && parts.has(path) && !out.includes(path)) out.push(path);
    }
    return out;
  }
  return [...parts.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort(naturalOrder);
}

function powerpoint(parts: Map<string, Buffer>): string | null {
  const pres = parsePart(parts, "ppt/presentation.xml");
  const slides = slideOrder(parts, pres);
  if (!slides.length && !pres) return null;
  const sz = pres ? find(pres, "sldSz")[0] : undefined;
  const size = { w: clamp(num(attr(sz, "cx"), 12192000), 914400, 51206400), h: clamp(num(attr(sz, "cy"), 6858000), 914400, 51206400) };
  const widthPt = size.w / EMU_PER_PT;
  const html: string[] = [];
  for (const [i, name] of slides.entries()) {
    if (full()) break;
    const doc = parse(parts.get(name)!);
    const tree = doc ? find(doc, "spTree")[0] : undefined;
    const bgEl = doc ? find(doc, "bg")[0] : undefined;
    const bg = bgEl ? color(attr(find(bgEl, "srgbClr")[0], "val")) : "";
    const unplaced: string[] = [];
    let shapes = tree ? slideShapes(tree, { size, widthPt, hasBg: Boolean(bg) }, identity, unplaced) : "";
    if (unplaced.length) {
      // The first one usually is the title: it gets the top of the slide when nothing else is placed there.
      const all = shapes ? unplaced : unplaced.map((t, k) => (k === 0 ? t.replace(/<p style="/g, '<p style="font-weight:600;') : t));
      shapes += `<div class="shape" style="left:6%;top:${shapes ? 70 : 8}%;width:88%;height:${shapes ? 26 : 84}%">${all.join("")}</div>`;
    }
    // Speaker notes: the slide's own link to its notes, else the notes file with the same number.
    const linked = [...relsOf(parts, name).values()].find((r) => /\/notesSlide$/.test(r.type))?.target;
    const notesDoc = parsePart(parts, linked && parts.has(linked) ? linked : name.replace("slides/slide", "notesSlides/notesSlide"));
    const notes = notesDoc ? paragraphsOf(notesDoc).filter((t) => !/^\d+$/.test(t.trim())) : [];
    html.push(`<section class="slide-wrap"><h2 class="slide-label">${L("Slide {i} of {n}", { i: i + 1, n: slides.length })}</h2>`
      + `<div class="slide" style="aspect-ratio:${Math.round(size.w / 1000)}/${Math.round(size.h / 1000)}${bg ? `;background:${bg}` : ""}">${shapes || `<div class="shape mid" style="left:0;top:0;width:100%;height:100%"><p class="note al-center">${L("No text on this slide.")}</p></div>`}</div>`
      + `${notes.length ? `<div class="slide-notes"><strong>${L("Notes:")}</strong> ${notes.join(" ")}</div>` : ""}</section>`);
  }
  return html.join("");
}

// ---------------------------------------------------------------- OpenDocument
function odfInline(n: Node): string {
  let out = "";
  for (const c of Array.from((n.childNodes ?? []) as unknown as ArrayLike<Node>)) {
    if (c.nodeType === 3) out += text(c.nodeValue ?? "");
    else if (c.nodeType === 1) {
      const name = local(c as Element);
      if (name === "tab") out += "\t";
      else if (name === "line-break") out += "<br>";
      else if (name === "s") out += spend(" ".repeat(clamp(Math.trunc(num(attr(c as Element, "text:c"), 1)), 1, 50)));
      else if (name !== "annotation" && name !== "note") out += odfInline(c);
    }
  }
  return out;
}

/** A table's own rows: its children and those of its row groups (header rows, row groups), not nested tables' rows. */
const ROW_GROUPS = new Set(["table-header-rows", "table-row-group", "table-rows"]);
function odfRows(e: Element): Element[] {
  const out: Element[] = [];
  for (const c of kids(e)) {
    const n = local(c);
    if (n === "table-row") out.push(c);
    else if (ROW_GROUPS.has(n)) out.push(...odfRows(c));
  }
  return out;
}

/**
 * Rows of an OpenDocument table, with repeated rows and cells written out (up to MAX_ROWS × MAX_COLS); empty rows
 * left out. Every copy of a repeated cell or row counts against the page's size, so a short file that repeats one
 * long cell can't build a huge page: writing out stops as soon as the page is full.
 */
function odfTable(table: Element): string {
  const rows: string[] = [];
  for (const r of odfRows(table)) {
    if (rows.length >= MAX_ROWS || full()) break;
    const cells: string[] = [];
    for (const cell of kids(r).filter((x) => local(x) === "table-cell" || local(x) === "covered-table-cell")) {
      if (cells.length >= MAX_COLS || full()) break;
      const inner = odfBlocks(cell); // counted once as it was built
      const repeat = clamp(Math.trunc(num(attr(cell, "table:number-columns-repeated"), 1)), 1, MAX_COLS - cells.length);
      for (let k = 0; k < repeat; k++) {
        if (k && full()) break;
        cells.push(k ? spend(inner) : inner);
      }
    }
    while (cells.length && !cells[cells.length - 1]) cells.pop(); // trailing empty cells (often thousands of repeats)
    if (!cells.length) continue;
    ctx.spent += 9 * (cells.length + 1); // the row's own markup
    const row = `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
    const repeat = clamp(Math.trunc(num(attr(r, "table:number-rows-repeated"), 1)), 1, MAX_ROWS - rows.length);
    for (let k = 0; k < repeat; k++) {
      if (k && full()) break;
      rows.push(k ? spend(row) : row);
    }
  }
  return `<table>${rows.join("")}</table>`;
}

function odfBlocks(n: Node): string {
  let html = "";
  for (const c of kids(n)) {
    if (full()) break;
    const name = local(c);
    if (name === "h") { const lv = clamp(Math.trunc(num(attr(c, "text:outline-level"), 1)), 1, 6); html += `<h${lv}>${odfInline(c)}</h${lv}>`; }
    else if (name === "p") { const t = odfInline(c); if (t.trim()) html += `<p>${t}</p>`; }
    else if (name === "list") html += `<ul>${kids(c).filter((x) => local(x) === "list-item").map((li) => `<li>${odfBlocks(li)}</li>`).join("")}</ul>`;
    else if (name === "table") {
      const tname = attr(c, "table:name");
      html += `${tname && local(n as Element) === "spreadsheet" ? `<h2 class="sheet">${text(tname)}</h2>` : ""}${odfTable(c)}`;
    } else if (name === "page") html += `<h2 class="slide-label">${attr(c, "draw:name") ? text(attr(c, "draw:name")!) : L("Slide")}</h2><div class="slide-box">${odfBlocks(c)}</div>`;
    else if (["section", "frame", "text-box", "custom-shape", "g", "body", "text", "spreadsheet", "presentation", "drawing"].includes(name)) html += odfBlocks(c);
  }
  return html;
}

function openDocument(parts: Map<string, Buffer>): { html: string; kind: Kind } | null {
  const doc = parsePart(parts, "content.xml");
  const body = doc && find(doc, "body")[0];
  if (!body) return null;
  const html = odfBlocks(body);
  if (find(body, "spreadsheet").length) return { html: html.replace(/(<h2 class="sheet">.*?<\/h2>)?<table>/g, (m, h: string | undefined) => `${h ?? ""}<div class="sheet-box"><table>`).replace(/<\/table>/g, "</table></div>"), kind: "sheet" };
  if (find(body, "presentation").length) return { html, kind: "slides" };
  return { html: `<div class="page">${html}</div>`, kind: "word" };
}

/** The zip parts a preview reads. */
const WANTED = (n: string) =>
  n === "word/document.xml" || n === "word/numbering.xml"
  || /^xl\/(workbook|sharedStrings|styles)\.xml$/.test(n) || n === "xl/_rels/workbook.xml.rels" || /^xl\/worksheets\/[^/]+\.xml$/.test(n)
  || n === "ppt/presentation.xml" || n === "ppt/_rels/presentation.xml.rels"
  || /^ppt\/(slides|notesSlides)\/[^/]+\.xml$/.test(n) || /^ppt\/slides\/_rels\/[^/]+\.xml\.rels$/.test(n)
  || n === "content.xml";

/**
 * The document as a self-contained HTML page, or null when it can't be read (damaged, encrypted, old binary format).
 * lang: the reader's language, for the few labels the preview adds ("Slide 2 of 5", "Picture", …).
 */
export function officePreviewHtml(content: Buffer, filename: string, lang = "en"): string | null {
  const html = officePreviewPage(content, lang);
  return html === null ? null : withTitle(html, filename);
}

/** A page from officePreviewPage with the file's name as its <title>, escaped. */
export function withTitle(html: string, filename: string): string {
  const at = html.indexOf(TITLE);
  return at < 0 ? html : `${html.slice(0, at)}<title>${esc(filename)}</title>${html.slice(at + TITLE.length)}`;
}

/**
 * The document as a self-contained HTML page with an empty <title> (see withTitle), or null when it can't be read.
 * Nothing in it depends on who asks or what the file is called, so it can be cached by the stored file and language.
 */
export function officePreviewPage(content: Buffer, lang = "en"): string | null {
  if (content.length < 4 || content.length > MAX_INPUT || content.readUInt32LE(0) !== 0x04034b50) return null;
  const parts = readZip(content, WANTED, { maxEntry: MAX_PART, maxTotal: MAX_PARTS });
  ctx = { lang: isLang(lang) ? lang : "en", spent: 0 };
  let result: { html: string; kind: Kind } | null = null;
  const as = (kind: Kind) => (html: string | null) => (html === null ? null : { html, kind });
  try {
    result = parts.has("word/document.xml") ? as("word")(word(parts))
      : parts.has("xl/workbook.xml") ? as("sheet")(excel(parts))
      : parts.has("ppt/presentation.xml") || [...parts.keys()].some((n) => /^ppt\/slides\/[^/]+\.xml$/.test(n)) ? as("slides")(powerpoint(parts))
      : parts.has("content.xml") ? openDocument(parts) : null;
  } catch {
    return null;
  }
  if (result === null) return null;
  let body = result.html;
  if (!body.replace(/<div class="page"><\/div>/g, "").trim()) body = `<div class="page"><p class="note">${L("This document has no text to show.")}</p></div>`;
  const stop = `<p class="note">${L("The preview stops here. Download the file to see all of it.")}</p>`;
  if (body.length > MAX_HTML * 1.5) body = `${body.slice(0, MAX_HTML).replace(/<[^>]*$/, "")}${stop}`; // a last guard; building already stopped near MAX_HTML
  else if (full()) body += stop;
  return page(result.kind, body);
}
