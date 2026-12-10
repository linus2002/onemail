import { beforeAll, describe, expect, it } from "vitest";
import { deflateRawSync } from "node:zlib";
import { DOMParser as XmlDomParser } from "@xmldom/xmldom";
import { readSpreadsheet } from "@/client/spreadsheet";

beforeAll(() => { (globalThis as { DOMParser?: unknown }).DOMParser ??= XmlDomParser; });

// A minimal zip writer (deflate or stored), enough to build a real .xlsx.
function zip(files: Record<string, string>, store = false): Uint8Array {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, "utf8"), data = store ? raw : deflateRawSync(raw), nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(store ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(store ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data); centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, end]));
}
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const xlsx = (store = false) => zip({
  "[Content_Types].xml": "<Types/>",
  "xl/workbook.xml": `<workbook ${NS}><sheets><sheet name="People" sheetId="1" r:id="rId2"/><sheet name="Other" sheetId="2" r:id="rId1"/></sheets></workbook>`,
  "xl/_rels/workbook.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
  "xl/sharedStrings.xml": `<sst ${NS}><si><t>Name</t></si><si><t>Email</t></si><si><r><t>Ada </t></r><r><t>Lovelace</t></r></si><si><t>ada</t></si><si><t>Turing, Alan</t></si></sst>`,
  "xl/worksheets/sheet1.xml": `<worksheet ${NS}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>wrong sheet</t></is></c></row></sheetData></worksheet>`,
  "xl/worksheets/sheet2.xml": `<worksheet ${NS}><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="inlineStr"><is><t>Quota (GB)</t></is></c></row>
    <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="s"><v>3</v></c><c r="D2"><v>10</v></c></row>
    <row r="4"><c r="A4" t="s"><v>4</v></c><c r="B4" t="inlineStr"><is><t>alan</t></is></c></row>
    <row r="5"/></sheetData></worksheet>`,
}, store);
const asFile = (bytes: Uint8Array | string, name: string) => new File([bytes as BlobPart], name);

describe("readSpreadsheet", () => {
  it("reads the first sheet of an .xlsx (shared, rich and inline strings, gaps, quoting)", async () => {
    for (const store of [false, true]) {
      expect(await readSpreadsheet(asFile(xlsx(store), "people.xlsx"))).toBe(
        "Name,Email,,Quota (GB)\r\nAda Lovelace,ada,,10\r\n\r\n\"Turing, Alan\",alan\r\n");
    }
  });
  it("decodes CSV as UTF-8 (with BOM) or Windows-1252", async () => {
    expect(await readSpreadsheet(asFile("﻿Name,Email\r\nJosé,jose\r\n", "a.csv"))).toBe("Name,Email\r\nJosé,jose\r\n");
    expect(await readSpreadsheet(asFile(new Uint8Array([0x4a, 0x6f, 0x73, 0xe9]), "b.csv"))).toBe("José");
  });
  it("explains unsupported files instead of importing garbage", async () => {
    await expect(readSpreadsheet(asFile(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1]), "old.xls"))).rejects.toThrow(/\.xls/);
    await expect(readSpreadsheet(asFile(zip({ "word/document.xml": "<w/>" }), "letter.docx"))).rejects.toThrow(/no worksheet/);
    await expect(readSpreadsheet(asFile(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]), "pic.png"))).rejects.toThrow(/doesn't look like a CSV/);
  });
});
