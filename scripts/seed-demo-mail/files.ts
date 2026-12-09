/**
 * Small but real sample files for seeded mail: PDF, Word (.docx), Excel (.xlsx), CSV, PNG chart, calendar
 * invite (.ics) and plain text, built with Node's zlib only. Each opens in the usual desktop apps.
 */
import { crc32, deflateSync } from "node:zlib";

export type SampleFile = { name: string; type: string; data: Buffer };

// ---------------------------------------------------------------- ZIP (stored, for .docx / .xlsx)

function zip(entries: { name: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  // 2026-01-05 09:00 in DOS time/date
  const time = (9 << 11) | (0 << 5) | 0, date = ((2026 - 1980) << 9) | (1 << 5) | 5;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const crc = crc32(e.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(e.data.length, 18); local.writeUInt32LE(e.data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    parts.push(local, name, e.data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(e.data.length, 20); cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + e.data.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cdBuf, end]);
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const b = (s: string) => Buffer.from(s, "utf8");

// ---------------------------------------------------------------- Word

/** Paragraphs; a line starting with "# " is a bold heading, "- " a bullet. */
export function docx(name: string, title: string, lines: string[]): SampleFile {
  const para = (text: string, bold = false, size = 22) =>
    `<w:p><w:r><w:rPr>${bold ? "<w:b/>" : ""}<w:sz w:val="${size}"/></w:rPr><w:t xml:space="preserve">${xml(text)}</w:t></w:r></w:p>`;
  const body = [para(title, true, 32), ...lines.map((l) => (l.startsWith("# ") ? para(l.slice(2), true, 26) : l.startsWith("- ") ? para(`• ${l.slice(2)}`) : para(l)))].join("");
  const files = [
    { name: "[Content_Types].xml", data: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`) },
    { name: "_rels/.rels", data: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`) },
    { name: "word/document.xml", data: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`) },
  ];
  return { name, type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: zip(files) };
}

// ---------------------------------------------------------------- Excel

export function xlsx(name: string, sheet: string, rows: (string | number)[][]): SampleFile {
  const col = (i: number) => String.fromCharCode(65 + i);
  const cells = rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
    const ref = `${col(ci)}${ri + 1}`;
    return typeof v === "number" ? `<c r="${ref}"><v>${v}</v></c>` : `<c r="${ref}" t="inlineStr"${ri === 0 ? ' s="1"' : ""}><is><t>${xml(v)}</t></is></c>`;
  }).join("")}</row>`).join("");
  const files = [
    { name: "[Content_Types].xml", data: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`) },
    { name: "_rels/.rels", data: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`) },
    { name: "xl/workbook.xml", data: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xml(sheet.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`) },
    { name: "xl/_rels/workbook.xml.rels", data: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`) },
    { name: "xl/styles.xml", data: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0"/><xf fontId="1" applyFont="1"/></cellXfs></styleSheet>`) },
    { name: "xl/worksheets/sheet1.xml", data: b(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${cells}</sheetData></worksheet>`) },
  ];
  return { name, type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", data: zip(files) };
}

// ---------------------------------------------------------------- PDF

const pdfText = (s: string) => s.replace(/[^\x20-\x7e]/g, "-").replace(/([\\()])/g, "\\$1");

/** A one- or two-page PDF: a title and lines of text ("# " for a bold heading). */
export function pdf(name: string, title: string, lines: string[]): SampleFile {
  const perPage = 44;
  const all = [{ t: title, size: 16, bold: true }, { t: "", size: 11, bold: false }, ...lines.map((l) => (l.startsWith("# ") ? { t: l.slice(2), size: 12, bold: true } : { t: l, size: 10.5, bold: false }))];
  const pages: (typeof all)[] = [];
  for (let i = 0; i < all.length; i += perPage) pages.push(all.slice(i, i + perPage));
  const objs: string[] = [];
  // 1 catalog, 2 pages, 3 font, 4 bold font, then per page: page + content
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objs[1] = `<< /Type /Catalog /Pages 2 0 R >>`;
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objs[3] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`;
  objs[4] = `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>`;
  pages.forEach((p, i) => {
    let y = 760;
    const ops = p.map((l) => { const s = `BT /${l.bold ? "F2" : "F1"} ${l.size} Tf 56 ${y} Td (${pdfText(l.t)}) Tj ET`; y -= l.size + 5.5; return s; }).join("\n");
    const footer = `BT /F1 8 Tf 56 36 Td (${pdfText(`${title} - page ${i + 1} of ${pages.length}`)}) Tj ET`;
    const stream = `${ops}\n${footer}`;
    objs[pageIds[i]!] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageIds[i]! + 1} 0 R >>`;
    objs[pageIds[i]! + 1] = `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`;
  });
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let id = 1; id < objs.length; id++) { offsets[id] = Buffer.byteLength(out, "latin1"); out += `${id} 0 obj\n${objs[id]}\nendobj\n`; }
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n${offsets.slice(1).map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return { name, type: "application/pdf", data: Buffer.from(out, "latin1") };
}

// ---------------------------------------------------------------- CSV, text, calendar

export function csv(name: string, rows: (string | number)[][]): SampleFile {
  const cell = (v: string | number) => (typeof v === "number" ? String(v) : /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return { name, type: "text/csv", data: Buffer.from(rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n", "utf8") };
}

export function text(name: string, body: string): SampleFile {
  return { name, type: name.endsWith(".md") ? "text/markdown" : "text/plain", data: Buffer.from(body.replace(/\n/g, "\r\n"), "utf8") };
}

const icsDate = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
/** A calendar file (published, so opening it offers to add the event; it isn't an invitation). */
export function ics(name: string, ev: { uid: string; title: string; start: Date; minutes: number; location: string; description: string }): SampleFile {
  const esc = (s: string) => s.replace(/([,;\\])/g, "\\$1").replace(/\n/g, "\\n");
  const body = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Demo Company//Seeded mail//EN", "METHOD:PUBLISH", "BEGIN:VEVENT",
    `UID:${ev.uid}`, `DTSTAMP:${icsDate(new Date())}`, `DTSTART:${icsDate(ev.start)}`, `DTEND:${icsDate(new Date(ev.start.getTime() + ev.minutes * 60_000))}`,
    `SUMMARY:${esc(ev.title)}`, `LOCATION:${esc(ev.location)}`, `DESCRIPTION:${esc(ev.description)}`, "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n") + "\r\n";
  return { name, type: "text/calendar", data: Buffer.from(body, "utf8") };
}

// ---------------------------------------------------------------- PNG bar chart

/** A simple bar chart (no text: the email says what it shows). */
export function barChart(name: string, values: number[], color: [number, number, number] = [37, 99, 235]): SampleFile {
  const w = 560, h = 300, pad = 30;
  const px = Buffer.alloc(w * h * 3, 255);
  const set = (x: number, y: number, c: [number, number, number]) => { if (x < 0 || y < 0 || x >= w || y >= h) return; const i = (y * w + x) * 3; px[i] = c[0]; px[i + 1] = c[1]; px[i + 2] = c[2]; };
  const grid: [number, number, number] = [226, 232, 240], axis: [number, number, number] = [100, 116, 139];
  for (let g = 0; g <= 4; g++) { const y = pad + Math.round(((h - 2 * pad) * g) / 4); for (let x = pad; x < w - pad; x++) set(x, y, grid); }
  for (let x = pad; x < w - pad; x++) set(x, h - pad, axis);
  for (let y = pad; y <= h - pad; y++) set(pad, y, axis);
  const max = Math.max(...values, 1), slot = (w - 2 * pad) / values.length, bw = Math.max(6, Math.floor(slot * 0.6));
  values.forEach((v, i) => {
    const x0 = Math.round(pad + slot * i + (slot - bw) / 2), bh = Math.round(((h - 2 * pad) * v) / max);
    const shade: [number, number, number] = i % 2 ? [Math.min(255, color[0] + 40), Math.min(255, color[1] + 40), Math.min(255, color[2] + 40)] : color;
    for (let x = x0; x < x0 + bw; x++) for (let y = h - pad - bh; y < h - pad; y++) set(x, y, shade);
  });
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; px.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3); }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  return { name, type: "image/png", data: png };
}
