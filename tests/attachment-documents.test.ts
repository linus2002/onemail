import "./helpers";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { attachmentText, readZip, xmlText } from "@/server/mail/attachment-text";

/** A minimal zip writer for test files (deflated entries, CRC left 0: our reader doesn't check it, like many). */
function zip(files: Record<string, string>, opts: { store?: boolean } = {}): Buffer {
  const locals: Buffer[] = [], centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text, "utf8");
    const data = opts.store ? raw : deflateRawSync(raw);
    const n = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(opts.store ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 6); central.writeUInt16LE(opts.store ? 0 : 8, 10);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(n.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, n, data); centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** A one-page PDF with real text (Helvetica), with a correct cross-reference table. */
function pdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 20 100 Td (${text}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

describe("document text for search and content rules", () => {
  it("reads Word documents, with paragraphs and entities", async () => {
    const docx = zip({
      "[Content_Types].xml": "<Types/>",
      "word/document.xml": `<w:document><w:body><w:p><w:r><w:t>Contract for Acme &amp; Sons</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Total: </w:t></w:r><w:r><w:t>€4,500</w:t></w:r></w:p></w:body></w:document>`,
      "word/footer1.xml": "<w:ftr><w:p><w:r><w:t>Confidential</w:t></w:r></w:p></w:ftr>",
    });
    const t = await attachmentText(docx, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "contract.docx");
    expect(t).toContain("Contract for Acme & Sons\nTotal: €4,500");
    expect(t).toContain("Confidential");
  });

  it("reads Excel workbooks: sheet names, shared and inline strings", async () => {
    const xlsx = zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="Budget 2026" sheetId="1"/></sheets></workbook>`,
      "xl/sharedStrings.xml": "<sst><si><t>Marketing</t></si><si><t>Payroll</t></si></sst>",
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row><c t="s"><v>0</v></c><c><v>12345</v></c><c t="inlineStr"><is><t>Inline note</t></is></c></row></sheetData></worksheet>`,
    });
    const t = await attachmentText(xlsx, "application/octet-stream", "budget.xlsx");
    expect(t).toContain("Budget 2026");
    expect(t).toContain("Marketing\nPayroll");
    expect(t).toContain("Inline note");
    expect(t).not.toContain("12345"); // numbers aren't indexed
  });

  it("reads PowerPoint slides in order, and OpenDocument text", async () => {
    const pptx = zip({
      "ppt/slides/slide10.xml": "<p:sld><a:p><a:r><a:t>Tenth slide</a:t></a:r></a:p></p:sld>",
      "ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>Second slide</a:t></a:r></a:p></p:sld>",
    }, { store: true });
    expect(await attachmentText(pptx, "", "deck.pptx")).toMatch(/^Second slide\s+Tenth slide$/);
    const odt = zip({ "content.xml": "<office:document-content><text:p>Minutes of the board</text:p></office:document-content>" });
    expect(await attachmentText(odt, "application/vnd.oasis.opendocument.text", "minutes.odt")).toBe("Minutes of the board");
  });

  it("reads the text layer of a PDF", async () => {
    expect(await attachmentText(pdf("Quarterly invoice 4521"), "application/pdf", "invoice.pdf")).toContain("Quarterly invoice 4521");
  });

  it("never throws on damaged or disguised files, and still reads plain text", async () => {
    expect(await attachmentText(Buffer.from("not a zip at all"), "", "fake.docx")).toBeNull();
    expect(await attachmentText(Buffer.from("%PDF-1.4 garbage"), "application/pdf", "broken.pdf")).toBeNull();
    expect(await attachmentText(Buffer.from("PK\x03\x04 truncated"), "", "short.xlsx")).toBeNull();
    expect(await attachmentText(Buffer.from("name,amount\nAcme,10"), "text/csv", "a.csv")).toBe("name,amount\nAcme,10");
    expect(await attachmentText(Buffer.from([0, 1, 2, 3]), "application/octet-stream", "x.bin")).toBeNull();
  });

  it("limits what a zip can expand to (zip bombs)", () => {
    const bomb = zip({ "word/document.xml": "a".repeat(30 * 1024 * 1024) });
    expect(bomb.length).toBeLessThan(100_000);
    expect(readZip(bomb, () => true).size).toBe(0); // declared size over the per-part limit: skipped, never inflated
    expect(xmlText("<a:t>&#x41;&#66;&lt;&unknown;</a:t>")).toBe("AB<&unknown;");
  });

  it("bounds the work of a directory that lists one small bomb thousands of times with usize 0", () => {
    // One deflate stream that expands to 30 MB, and 65,535 central-directory entries pointing at it: the same wanted
    // name over and over, then many different wanted names (header1.xml, header2.xml, ...), all claiming 0 bytes.
    const stream = deflateRawSync(Buffer.alloc(30 * 1024 * 1024, 0x61));
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(stream.length, 18);
    const centrals: Buffer[] = [];
    const COUNT = 65_535;
    for (let i = 0; i < COUNT; i++) {
      const n = Buffer.from(i < 30_000 ? "content.xml" : `word/header${i}.xml`, "utf8");
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
      c.writeUInt32LE(stream.length, 20); c.writeUInt32LE(0, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(0, 42);
      centrals.push(c, n);
    }
    const cd = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(COUNT, 8); end.writeUInt16LE(COUNT, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(30 + stream.length, 16);
    const bomb = Buffer.concat([local, stream, cd, end]);
    const started = Date.now();
    const parts = readZip(bomb, (n) => n === "content.xml" || /^word\/header\d+\.xml$/.test(n));
    // Unbounded, this inflated up to 65,535 × 20 MB; with the work budget it stops after about 2 × 40 MB.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(parts.size).toBe(0);
  });

  it("counts the compressed input too: a long stream of empty deflate blocks that inflates to nothing stops quickly", () => {
    // 4 million empty stored blocks (5 bytes each: header, LEN 0, NLEN 0xffff), then a final one: 20 MB in, 0 bytes out.
    const BLOCKS = 4_000_000;
    const stream = Buffer.alloc(BLOCKS * 5 + 5);
    for (let i = 0; i <= BLOCKS; i++) { const o = i * 5; stream[o] = i === BLOCKS ? 1 : 0; stream[o + 3] = 0xff; stream[o + 4] = 0xff; }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(stream.length, 18);
    const centrals: Buffer[] = [];
    const COUNT = 5_000;
    for (let i = 0; i < COUNT; i++) {
      const n = Buffer.from(`ppt/slides/slide${i}.xml`, "utf8");
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 6); c.writeUInt16LE(8, 10);
      c.writeUInt32LE(stream.length, 20); c.writeUInt32LE(0, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(0, 42);
      centrals.push(c, n);
    }
    const cd = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(COUNT, 8); end.writeUInt16LE(COUNT, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(30 + stream.length, 16);
    const bomb = Buffer.concat([local, stream, cd, end]);
    const started = Date.now();
    const parts = readZip(bomb, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    // Each part inflates to 0 bytes; counted by what was read, only a few of the 5,000 are inflated.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(parts.size).toBeLessThanOrEqual(4);
  });
});

describe("backfill for older attachments", () => {
  it("indexes stored documents once, and marks unreadable ones so they aren't retried", async () => {
    const { resetDb } = await import("./helpers");
    const { register } = await import("@/server/auth/service");
    const { listAccessibleMailboxes } = await import("@/server/auth/authz");
    const { blobStore } = await import("@/server/platform/storage");
    const { backfillDocumentText } = await import("@/server/mail/attachment-text");
    const { getDb, schema } = await import("@/server/db");
    const { eq } = await import("drizzle-orm");
    await resetDb();
    const r = await register({ orgName: "Bf", domain: "bf.test", localPart: "ann", displayName: "Ann", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    const mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
    const put = async (filename: string, content: Buffer) => (await getDb().insert(schema.attachments).values({
      mailboxId, filename, contentType: "application/octet-stream", sizeBytes: content.length, blobKey: (await blobStore().put(content)).key,
    }).returning())[0]!.id;
    const good = await put("old.pdf", pdf("Archived purchase order"));
    const scanned = await put("scan.pdf", Buffer.from("%PDF-1.4 no text layer"));
    expect(await backfillDocumentText()).toBe(2);
    const text = async (id: string) => (await getDb().query.attachments.findFirst({ where: eq(schema.attachments.id, id) }))!.textContent;
    expect(await text(good)).toContain("Archived purchase order");
    expect(await text(scanned)).toBe("");
    expect(await backfillDocumentText()).toBe(0);
  });
});
