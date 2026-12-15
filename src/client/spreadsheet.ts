/**
 * Reads a spreadsheet file people pick for an import and returns CSV text.
 *  - CSV / text: decoded as UTF-8, or Windows-1252 when it isn't valid UTF-8 (Excel's plain "CSV" save).
 *  - Excel .xlsx: the first sheet, read in the browser (a .xlsx is a zip of XML files; unzipped
 *    with the built-in DecompressionStream, so no library is needed).
 *  - Old Excel .xls and other binary files: a clear error asking for .xlsx or CSV.
 */

import { t } from "./i18n";

const sig = (b: Uint8Array, ...bytes: number[]) => bytes.every((x, i) => b[i] === x);

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** The files in a zip archive, by name (contents read on demand). */
function zipEntries(buf: Uint8Array): Map<string, () => Promise<Uint8Array>> {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error(t("This file looks damaged: it isn't a readable Excel workbook"));
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map<string, () => Promise<Uint8Array>>();
  const dec = new TextDecoder();
  for (let n = 0; n < count && p + 46 <= buf.length && dv.getUint32(p, true) === 0x02014b50; n++) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(buf.subarray(p + 46, p + 46 + nameLen));
    out.set(name, async () => {
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const data = buf.subarray(start, start + size);
      if (method === 0) return data;
      if (method === 8) return inflateRaw(data);
      throw new Error(t("This workbook uses a compression the importer can't read; save it as CSV instead"));
    });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const xml = async (files: Map<string, () => Promise<Uint8Array>>, name: string) => {
  const get = files.get(name);
  return get ? new DOMParser().parseFromString(new TextDecoder().decode(await get()), "application/xml") : null;
};
const all = (node: Document | Element, tag: string) => Array.from(node.getElementsByTagNameNS("*", tag));
const colIndex = (ref: string) => { let n = 0; for (const ch of ref.replace(/\d+$/, "")) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };
const csvCell = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

async function xlsxToCsv(buf: Uint8Array): Promise<string> {
  const files = zipEntries(buf);
  // The first sheet in the workbook's order (not necessarily sheet1.xml).
  let sheetPath = "xl/worksheets/sheet1.xml";
  const wb = await xml(files, "xl/workbook.xml"), rels = await xml(files, "xl/_rels/workbook.xml.rels");
  const first = wb ? all(wb, "sheet")[0] : undefined;
  const rid = first?.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") ?? first?.getAttribute("r:id");
  const target = rid && rels ? all(rels, "Relationship").find((r) => r.getAttribute("Id") === rid)?.getAttribute("Target") : null;
  if (target) sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
  const sheet = await xml(files, sheetPath);
  if (!sheet) throw new Error(t("This Excel file has no worksheet the importer can read"));
  const ssDoc = await xml(files, "xl/sharedStrings.xml");
  const shared = ssDoc ? all(ssDoc, "si").map((si) => all(si, "t").map((t) => t.textContent ?? "").join("")) : [];

  const rows: string[][] = [];
  for (const row of all(sheet, "row")) {
    const r: string[] = [];
    for (const c of all(row, "c")) {
      const t = c.getAttribute("t");
      const v = all(c, "v")[0]?.textContent ?? "";
      const text = t === "s" ? shared[Number(v)] ?? "" : t === "inlineStr" ? all(c, "t").map((x) => x.textContent ?? "").join("") : t === "b" ? (v === "1" ? "TRUE" : "FALSE") : v;
      const ref = c.getAttribute("r");
      const i = ref ? colIndex(ref) : r.length;
      while (r.length < i) r.push("");
      r[i] = text;
    }
    const rowNum = Number(row.getAttribute("r"));
    if (rowNum) while (rows.length < rowNum - 1) rows.push([]); // keep blank rows so line numbers match the sheet
    rows.push(r);
  }
  while (rows.length && rows[rows.length - 1]!.every((x) => !x.trim())) rows.pop();
  return rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

export async function readSpreadsheet(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  if (sig(buf, 0x50, 0x4b, 0x03, 0x04)) return xlsxToCsv(buf); // zip: .xlsx (a Word or other zip file fails with "no worksheet")
  if (sig(buf, 0xd0, 0xcf, 0x11, 0xe0)) throw new Error(t("This is an old Excel (.xls) file. Save it as Excel Workbook (.xlsx) or CSV and choose it again."));
  if (sig(buf, 0x25, 0x50, 0x44, 0x46)) throw new Error(t("This is a PDF. Choose a CSV or Excel (.xlsx) file."));
  // Text: UTF-16 (Excel "Unicode text"), UTF-8, or Windows-1252.
  if (sig(buf, 0xff, 0xfe)) { // Excel "Unicode text": tab-separated
    const text = new TextDecoder("utf-16le").decode(buf.subarray(2));
    return text.split(/\r?\n/).map((l) => l.split("\t").map((c) => csvCell(c.replace(/^"(.*)"$/s, "$1").replace(/""/g, '"'))).join(",")).join("\r\n");
  }
  const sample = buf.subarray(0, 4096);
  if (sample.some((b) => b === 0)) throw new Error(t("This doesn't look like a CSV file. Choose a CSV or Excel (.xlsx) file."));
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^﻿/, ""); } catch { return new TextDecoder("windows-1252").decode(buf); }
}
