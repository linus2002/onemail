/**
 * Delimited text files (CSV, TSV) for the attachment preview's table view. Pure, browser-safe.
 *
 * CSV files are split by the separator their first lines use most: commas, or semicolons
 * (Excel in many European languages saves "CSV" with semicolons), tabs or pipes.
 * Quoted cells may hold separators, line breaks and doubled quotes ("").
 */

export type Delimiter = "," | ";" | "\t" | "|";

/** The separator to show a file as a table with, or null when it isn't a delimited file. */
export function tableDelimiter(contentType: string, filename: string, text: string): Delimiter | null {
  const ct = contentType.split(";")[0]!.trim().toLowerCase();
  const ext = /\.([a-z0-9]{1,10})$/i.exec(filename)?.[1]?.toLowerCase() ?? "";
  if (ext === "tsv" || ext === "tab" || ct === "text/tab-separated-values") return "\t";
  if (ext === "csv" || ct === "text/csv" || ct === "application/csv" || ct === "text/comma-separated-values") return detectDelimiter(text);
  return null;
}

/** The separator used most often, outside quotes, in the first few lines (comma when none is found). */
export function detectDelimiter(text: string): Delimiter {
  const counts: Record<Delimiter, number> = { ",": 0, ";": 0, "\t": 0, "|": 0 };
  let q = false, lines = 0;
  for (let i = 0; i < text.length && lines < 5; i++) {
    const ch = text[i]!;
    if (ch === '"') q = !q;
    else if (!q && ch === "\n") lines++;
    else if (!q && ch in counts) counts[ch as Delimiter]++;
  }
  let best: Delimiter = ",";
  for (const d of [";", "\t", "|"] as const) if (counts[d] > counts[best]) best = d;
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
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"' && cell === "") q = true;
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
