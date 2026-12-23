/**
 * Delimited text files (CSV, TSV) for the attachment preview's table view, and CSV imports
 * (server/apps/formats.ts parseCsvRows). Pure, browser-safe.
 *
 * CSV files are split by the separator that gives their first lines the same number of
 * cells: commas, or semicolons (Excel in many European languages saves "CSV" with
 * semicolons, and decimal commas: "1,5;2,5"), tabs or pipes.
 * Quoted cells may hold separators, line breaks and doubled quotes (""). A quote opens a
 * quoted cell only at the start of a cell; one that is never closed is an ordinary character.
 */
import { extensionOf } from "./file-kinds";

export type Delimiter = "," | ";" | "\t" | "|";

/** The separator to show a file as a table with, or null when it isn't a delimited file. */
export function tableDelimiter(contentType: string, filename: string, text: string): Delimiter | null {
  const ct = contentType.split(";")[0]!.trim().toLowerCase();
  const ext = extensionOf(filename);
  if (ext === "tsv" || ext === "tab" || ct === "text/tab-separated-values") return "\t";
  if (ext === "csv" || ct === "text/csv" || ct === "application/csv" || ct === "text/comma-separated-values") return detectDelimiter(text);
  return null;
}

const SAMPLE_LINES = 10;

/**
 * The separator that splits the first lines most consistently into more than one cell: the most lines with the
 * same number of cells, then more cells, then in the order comma, semicolon, tab, pipe. Comma when none does.
 */
export function detectDelimiter(text: string): Delimiter {
  // The first lines (a quoted cell cut here is closed by parseDelimited's handling of an unclosed quote).
  let end = 0;
  for (let n = 0; n < SAMPLE_LINES && end < text.length && end < 65_536; n++) { const nl = text.indexOf("\n", end); end = nl < 0 ? text.length : nl + 1; }
  const sample = text.slice(0, Math.min(end, 65_536));
  let best: Delimiter = ",", bestScore = [0, 0];
  for (const d of [",", ";", "\t", "|"] as const) {
    const counts = parseDelimited(sample, d).map((r) => r.length);
    if (!counts.length) continue;
    const freq = new Map<number, number>();
    for (const c of counts) if (c > 1) freq.set(c, (freq.get(c) ?? 0) + 1);
    let mode = 0, lines = 0;
    for (const [c, f] of freq) if (f > lines || (f === lines && c > mode)) { mode = c; lines = f; }
    const score = [lines / counts.length, mode];
    if (score[0]! > bestScore[0]! || (score[0] === bestScore[0] && score[1]! > bestScore[1]!)) { best = d; bestScore = score; }
  }
  return best;
}

/**
 * Rows of cells. A leading byte-order mark is dropped, and so are blank rows.
 * `truncated`: the text was cut off, so its last row may be incomplete and is left out.
 */
export function parseDelimited(input: string, delimiter: Delimiter, truncated = false): string[][] {
  const text = input.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [], cell = "", q = false;
  // Where the open quoted cell started, and the row then (not a copy: nothing is added to the row while a quote is
  // open): a quote never closed is read again as a character.
  let qStart = -1, qRow: string[] = [], literalFrom = Infinity;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length) {
      if (!q) break;
      if (truncated && rows.length) { row = []; cell = ""; q = false; break; } // cut inside a quoted cell: the partial row goes
      q = false; row = qRow; cell = ""; i = qStart - 1; literalFrom = qStart; // from here on, quotes are ordinary characters
      continue;
    }
    const ch = text[i]!;
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"' && cell === "" && i < literalFrom) { q = true; qStart = i; qRow = row; }
    else if (ch === delimiter) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  // A row without a line break after it is kept, unless the text was cut and earlier rows exist (then it may be partial).
  if ((cell || row.length) && (!truncated || rows.length === 0)) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

/** Numbers, amounts and percentages ("3,400", "-1.5", "4.5%", "$1,200.00", "(300)") are right-aligned in the table. */
export function looksNumeric(cell: string): boolean {
  return /^\(?[-+]?[$€£¥₱]?\s?\d{1,3}(?:[,\s]\d{3})*(?:\.\d+)?\)?%?$|^\(?[-+]?[$€£¥₱]?\s?\d+(?:[.,]\d+)?\)?%?$/.test(cell.trim());
}
