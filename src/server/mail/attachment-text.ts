/**
 * Searchable text of attachments (the `attachment:` search operator, and content rules in mail policies).
 *  - Text files: plain text, CSV/TSV, Markdown, JSON, XML, HTML, calendar, log files.
 *  - PDF (unpdf / PDF.js): the text layer of up to MAX_PDF_PAGES pages. Scanned PDFs (images only) have none.
 *  - Office Open XML (.docx, .xlsx, .pptx and their macro/template variants) and OpenDocument
 *    (.odt, .ods, .odp): these are zip files of XML, unzipped here with size limits.
 * Old binary Office files (.doc, .xls, .ppt) and password-protected documents aren't read.
 * Never throws: an unreadable file simply has no searchable text.
 */
import { inflateRawSync } from "node:zlib";
import { htmlToText } from "./sanitize";

const MAX_INPUT = 2 * 1024 * 1024; // text files
const MAX_DOC_INPUT = 25 * 1024 * 1024; // PDF and Office files
const MAX_OUTPUT = 200_000;
const MAX_PDF_PAGES = 200;
const PDF_BUDGET_MS = 15_000;
const MAX_ZIP_ENTRY = 20 * 1024 * 1024; // uncompressed, per XML part (guards against zip bombs)
const MAX_ZIP_TOTAL = 40 * 1024 * 1024;
const TEXT_TYPES = /^(text\/|application\/(json|xml|csv|x-yaml|yaml|ld\+json|javascript|x-sh|rtf))/i;
const TEXT_EXT = /\.(txt|text|csv|tsv|md|markdown|json|xml|html?|ics|vcf|log|ya?ml|ini|cfg|conf|sql|rtf)$/i;
const PDF_EXT = /\.pdf$/i;
const OFFICE_EXT = /\.(docx|docm|dotx|xlsx|xlsm|xltx|pptx|pptm|potx|ppsx|odt|ods|odp)$/i;

const tidy = (text: string) => {
  // Postgres text can't hold NUL; collapse whitespace so the stored text stays compact.
  const t = text.replace(/\0/g, "").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return t ? t.slice(0, MAX_OUTPUT) : null;
};

function plainText(content: Buffer, contentType: string, filename: string): string | null {
  if (!content.length || content.length > MAX_INPUT) return null;
  // Bytes that are mostly control characters aren't text, whatever the label says.
  const sample = content.subarray(0, 4096);
  let control = 0;
  for (const b of sample) if (b < 9 || (b > 13 && b < 32)) control++;
  if (control > sample.length * 0.05) return null;
  let text = content.toString("utf8");
  if (text.includes("�")) text = content.toString("latin1"); // not valid UTF-8: most likely Windows-1252 / Latin-1
  if (/html?$/i.test(filename) || /^text\/html/i.test(contentType)) text = htmlToText(text);
  return tidy(text);
}

// ---------------------------------------------------------------- zip (Office / OpenDocument)

/** Central-directory entries looked at, and wanted parts unpacked, at most per archive (real documents have far fewer). */
const MAX_ZIP_ENTRIES_SCANNED = 10_000;
const MAX_ZIP_PARTS_TRIED = 500;
/** What reading one wanted part costs against the work budget, whatever its size (the per-part overhead). */
const ZIP_PART_COST = 16 * 1024;

/**
 * Reads named parts of a zip archive (stored or deflated), within the size limits (lower ones may be given).
 *
 * The sizes in the central directory are the sender's word, so they only pre-filter. The real cost is bounded by a work
 * budget: every part costs a fixed amount plus the larger of what it inflated to and the compressed bytes read for it
 * (kept or not; a part that hits the per-part cap counts the whole cap), and reading stops once it passes twice the
 * total limit. Counting the compressed input matters: a long stream of empty deflate blocks inflates to nothing but
 * still takes time to read. The compressed bytes read in all are capped at twice the archive's size too. A name
 * already read isn't read again, and only so many directory entries and wanted parts are looked at. Without this, a
 * directory listing the same small, highly compressed part thousands of times would inflate it thousands of times.
 */
export function readZip(buf: Buffer, want: (name: string) => boolean, limits: { maxEntry?: number; maxTotal?: number } = {}): Map<string, Buffer> {
  const MAX_ENTRY = Math.min(limits.maxEntry ?? MAX_ZIP_ENTRY, MAX_ZIP_ENTRY), MAX_TOTAL = Math.min(limits.maxTotal ?? MAX_ZIP_TOTAL, MAX_ZIP_TOTAL);
  const MAX_WORK = 2 * MAX_TOTAL;
  const out = new Map<string, Buffer>();
  const seen = new Set<string>();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) return out;
  const count = Math.min(buf.readUInt16LE(eocd + 10), MAX_ZIP_ENTRIES_SCANNED);
  let p = buf.readUInt32LE(eocd + 16);
  // Compressed bytes read in all: entries may all point at the same data, so this is capped apart from the archive size.
  const MAX_READ = 2 * buf.length;
  let total = 0, work = 0, tried = 0, read = 0;
  for (let n = 0; n < count && p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50; n++) {
    const flags = buf.readUInt16LE(p + 8), method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;
    if (seen.has(name) || !want(name)) continue;
    seen.add(name);
    if (flags & 1 /* encrypted */ || usize > MAX_ENTRY || total + usize > MAX_TOTAL) continue;
    if (++tried > MAX_ZIP_PARTS_TRIED || work >= MAX_WORK) break;
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    if (read + data.length > MAX_READ) break;
    read += data.length;
    work += ZIP_PART_COST;
    // Never more than what is left of the budget (or the total), whatever the entry claims.
    const cap = Math.max(1, Math.min(MAX_ENTRY, MAX_TOTAL - total, MAX_WORK - work));
    try {
      const body = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: cap }) : null;
      // Inflating costs what came out or what went in, whichever is more (empty blocks inflate to nothing).
      work += Math.max(body?.length ?? 0, data.length);
      if (body && body.length <= MAX_ENTRY && total + body.length <= MAX_TOTAL) { out.set(name, body); total += body.length; }
    } catch (err) {
      // A damaged part is skipped; one that ran into the cap cost the whole cap.
      work += Math.max(data.length, (err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError ? cap : 0);
    }
  }
  return out;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };
/** Text of an XML part: paragraph, row, cell and slide-text ends become line breaks, tags are dropped. */
export function xmlText(xml: string): string {
  return xml
    .replace(/<(w:tab|text:tab)\b[^>]*\/>/g, " ")
    .replace(/<\/(w:p|a:p|text:p|text:h|si|row|table:table-row)>|<(w:br|text:line-break)\b[^>]*\/>/g, "\n")
    .replace(/<\/(c|table:table-cell)>/g, "\t")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") { const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
}

const naturalOrder = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

function officeText(content: Buffer): string | null {
  if (content.length > MAX_DOC_INPUT || content.readUInt32LE(0) !== 0x04034b50) return null;
  const parts = readZip(content, (n) =>
    /^word\/(document|footnotes|endnotes|header\d*|footer\d*)\.xml$/.test(n)
    || /^xl\/(sharedStrings|workbook)\.xml$/.test(n) || /^xl\/worksheets\/sheet\d+\.xml$/.test(n)
    || /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(n)
    || n === "content.xml");
  if (!parts.size) return null;
  const names = [...parts.keys()].sort(naturalOrder);
  const pieces: string[] = [];
  for (const n of names) {
    let xml = parts.get(n)!.toString("utf8");
    // Worksheets: only inline strings (<is>); shared strings come from sharedStrings.xml, numbers aren't useful to search.
    if (/^xl\/worksheets\//.test(n)) xml = (xml.match(/<is>[\s\S]*?<\/is>/g) ?? []).join("\n");
    // Workbook: just the sheet names.
    if (n === "xl/workbook.xml") xml = (xml.match(/<sheet\b[^>]*\bname="([^"]*)"/g) ?? []).map((s) => s.replace(/^.*name="([^"]*)".*$/, "$1")).join("\n");
    pieces.push(xmlText(xml));
  }
  return tidy(pieces.join("\n"));
}

// ---------------------------------------------------------------- PDF

/** Rejects once `deadline` passes: the time budget holds even for one slow step (opening the file, one page). */
function before<T>(p: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("PDF reading took too long")), Math.max(0, deadline - Date.now())); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** A PDF's text; `complete` is false when the time ran out before the end (the text is the pages read so far). */
async function pdfText(content: Buffer, budgetMs = PDF_BUDGET_MS): Promise<{ text: string | null; complete: boolean }> {
  if (content.length > MAX_DOC_INPUT || content.subarray(0, 1024).indexOf("%PDF-") < 0) return { text: null, complete: true };
  const { getDocumentProxy } = await import("unpdf");
  const deadline = Date.now() + budgetMs;
  const loading = getDocumentProxy(new Uint8Array(content), { isEvalSupported: false, stopAtErrors: false } as never);
  const doc = await before(loading, deadline).catch(async (e: unknown) => {
    // Too slow to open: cleaned up whenever it does finish.
    void loading.then((d) => (d as unknown as { destroy?: () => Promise<void> }).destroy?.(), () => undefined);
    throw e;
  });
  const out: string[] = [];
  try {
    let size = 0;
    for (let i = 1; i <= Math.min(doc.numPages, MAX_PDF_PAGES); i++) {
      if (size > MAX_OUTPUT) break;
      if (Date.now() > deadline) return { text: tidy(out.join("\n")), complete: false };
      const page = await before(doc.getPage(i), deadline);
      const tc = await before(page.getTextContent(), deadline);
      const text = tc.items.map((it) => ("str" in it ? `${it.str}${it.hasEOL ? "\n" : " "}` : "")).join("");
      out.push(text);
      size += text.length;
      page.cleanup();
    }
    return { text: tidy(out.join("\n")), complete: true };
  } catch (e) {
    // Out of time part-way: the pages read so far (an error that isn't the deadline: unreadable from there on).
    if (out.length) return { text: tidy(out.join("\n")), complete: Date.now() <= deadline };
    if (Date.now() > deadline) return { text: null, complete: false };
    throw e;
  } finally {
    await (doc as unknown as { destroy?: () => Promise<void> }).destroy?.().catch(() => undefined);
  }
}

// ----------------------------------------------------------------

/** Searchable text of an attachment, or null when it has none we can read. */
export async function attachmentText(content: Buffer, contentType: string, filename: string, opts: { pdfBudgetMs?: number } = {}): Promise<string | null> {
  return (await readAttachmentText(content, contentType, filename, opts)).text;
}

/**
 * The same, saying whether it was read to the end: a PDF whose time budget ran out has `complete: false` (incoming
 * mail stores no text for it then, so the backfill reads it in full later).
 */
export async function readAttachmentText(content: Buffer, contentType: string, filename: string, opts: { pdfBudgetMs?: number } = {}): Promise<{ text: string | null; complete: boolean }> {
  if (!content.length) return { text: null, complete: true };
  try {
    if (/^application\/pdf$/i.test(contentType) || PDF_EXT.test(filename)) return await pdfText(content, opts.pdfBudgetMs);
    if (OFFICE_EXT.test(filename) || /officedocument|opendocument|ms-(excel|word|powerpoint)\.[a-z.]*macro/i.test(contentType)) return { text: officeText(content), complete: true };
    if (TEXT_TYPES.test(contentType) || TEXT_EXT.test(filename)) return { text: plainText(content, contentType, filename), complete: true };
  } catch { /* unreadable: no searchable text */ }
  return { text: null, complete: true };
}

/**
 * Maintenance: give older PDF and Office attachments (stored before documents were read) their searchable text.
 * A batch per run; an attachment with no readable text gets "" so it isn't tried again.
 */
export async function backfillDocumentText(limit = 200, budgetMs = 10 * 60_000): Promise<number> {
  // A batch takes at most budgetMs (the rest waits for the next run), well inside the maintenance job's time limit.
  const stopAt = Date.now() + budgetMs;
  const { getDb } = await import("../db");
  const { blobStore } = await import("../platform/storage");
  const { sql } = await import("drizzle-orm");
  const rows = (await getDb().execute(sql`select id, blob_key, content_type, filename from attachments
    where text_content is null and is_inline = false and scan_status <> 'infected' and size_bytes <= ${MAX_DOC_INPUT}
      and (filename ~* '\\.(pdf|docx|docm|dotx|xlsx|xlsm|xltx|pptx|pptm|potx|ppsx|odt|ods|odp)$' or content_type ilike 'application/pdf')
    order by created_at desc limit ${limit}`)).rows as { id: string; blob_key: string; content_type: string; filename: string }[];
  let done = 0;
  for (const r of rows) {
    if (Date.now() > stopAt) break;
    const data = await blobStore().get(r.blob_key).catch(() => null);
    const text = data ? await attachmentText(data, r.content_type, r.filename) : null;
    await getDb().execute(sql`update attachments set text_content = ${text ?? ""} where id = ${r.id} and text_content is null`);
    done++;
  }
  return done;
}
