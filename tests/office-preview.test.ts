import "./helpers";
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { ZipWriter } from "@/server/platform/zip";
import { listHtml, officePreviewHtml, officePreviewPage } from "@/server/mail/office-preview";
import { officePreview, officePreviewState, setOfficeConverterForTests } from "@/server/mail/attachment-preview";
import { createSession, register } from "@/server/auth/service";
import { listAccessibleMailboxes } from "@/server/auth/authz";
import { dispatch } from "@/server/api/router";
import { blobStore } from "@/server/platform/storage";
import { getDb, schema } from "@/server/db";

const zip = (files: Record<string, string>) => { const z = new ZipWriter(); for (const [n, d] of Object.entries(files)) z.add(n, Buffer.from(d)); return z.finish(); };
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const body = (html: string) => /<body[^>]*>([\s\S]*)<\/body>/.exec(html)![1]!;

describe("Office document preview", () => {
  it("shows a Word document's headings, formatting, lists and tables, escaped", () => {
    const docx = zip({ "word/document.xml": `<w:document ${W}><w:body>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly plan</w:t></w:r></w:p>
      <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Bold</w:t></w:r><w:r><w:t xml:space="preserve"> and </w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>italic</w:t></w:r><w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t> plain</w:t></w:r></w:p>
      <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>First point</w:t></w:r></w:p>
      <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Second point</w:t></w:r></w:p>
      <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cost</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
      <w:p><w:r><w:t>&lt;script&gt;alert(1)&lt;/script&gt;</w:t></w:r><w:r><w:drawing/></w:r></w:p>
    </w:body></w:document>` });
    const html = body(officePreviewHtml(docx, "plan.docx")!);
    expect(html).toContain("<h1>Quarterly plan</h1>");
    expect(html).toContain("<p><strong>Bold</strong> and <em>italic</em> plain</p>");
    expect(html).toContain("<ul><li>First point</li><li>Second point</li></ul>");
    expect(html).toContain("<table><tr><td><p>Item</p></td><td><p>Cost</p></td></tr></table>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("[picture]");
    expect(html).not.toMatch(/<script/i);
    expect(html.startsWith('<div class="page">')).toBe(true);
  });

  it("numbers and nests Word lists, splits pages, and keeps alignment, colours and links", () => {
    const N = (id: number, lvl: number, t: string) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${lvl}"/><w:numId w:val="${id}"/></w:numPr></w:pPr><w:r><w:t>${t}</w:t></w:r></w:p>`;
    const docx = zip({
      "word/numbering.xml": `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="5"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
      "word/document.xml": `<w:document ${W}><w:body>
        <w:p><w:pPr><w:pStyle w:val="Title"/><w:jc w:val="center"/></w:pPr><w:r><w:t>Report</w:t></w:r></w:p>
        ${N(5, 0, "One")}${N(5, 1, "One a")}${N(5, 0, "Two")}
        <w:p><w:r><w:rPr><w:color w:val="C00000"/></w:rPr><w:t>Red</w:t></w:r><w:r><w:rPr><w:color w:val="red;background:url(x)"/></w:rPr><w:t>Bad</w:t></w:r><w:hyperlink r:id="rId9" xmlns:r="r"><w:r><w:t>Site</w:t></w:r></w:hyperlink><w:r><w:br w:type="page"/><w:t>Next page</w:t></w:r></w:p>
      </w:body></w:document>`,
    });
    const html = body(officePreviewHtml(docx, "report.docx")!);
    expect(html).toContain('<h1 class="al-center title">Report</h1>');
    expect(html).toContain("<ol><li>One<ul><li>One a</li></ul></li><li>Two</li></ol>");
    expect(html).toContain('<span style="color:#c00000">Red</span>Bad<span class="link">Site</span></p></div><div class="page"><p>Next page</p>');
    expect(html).not.toContain("url(");
    expect(html).not.toContain("rId9");
  });

  it("shows each sheet of a workbook as a table with row numbers and column letters", () => {
    const xlsx = zip({
      "xl/workbook.xml": '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
      "xl/sharedStrings.xml": "<sst><si><t>Rent</t></si><si><r><t>Pay</t></r><r><t>roll</t></r></si></sst>",
      "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>1200</v></c></row><row r="3"><c r="A3" t="s"><v>1</v></c><c r="B3" t="b"><v>1</v></c></row></sheetData></worksheet>',
      "xl/worksheets/sheet2.xml": '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&lt;b&gt;hi</t></is></c></row></sheetData></worksheet>',
    });
    const html = body(officePreviewHtml(xlsx, "budget.xlsx")!);
    expect(html).toContain('<h2 class="sheet">Budget</h2>');
    expect(html).toContain("<thead><tr><th></th><th>A</th><th>B</th><th>C</th></tr></thead>");
    expect(html).toContain('<tr><th>1</th><td>Rent</td><td></td><td class="num">1200</td></tr>');
    expect(html).toContain("<tr><th>3</th><td>Payroll</td><td>TRUE</td><td></td></tr>");
    expect(html).toContain('<h2 class="sheet">Notes</h2>');
    expect(html).toContain("<td>&lt;b&gt;hi</td>");
  });

  it("shows slides in order with their notes", () => {
    const sp = (texts: string[]) => `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:spTree>${texts.map((t) => `<p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp>`).join("")}</p:spTree></p:cSld></p:sld>`;
    const pptx = zip({ "ppt/slides/slide10.xml": sp(["Thanks"]), "ppt/slides/slide2.xml": sp(["Agenda", "Budget", "Hiring"]), "ppt/slides/slide1.xml": sp(["Kickoff"]),
      "ppt/notesSlides/notesSlide2.xml": sp(["Keep it short", "2"]) });
    const html = body(officePreviewHtml(pptx, "deck.pptx")!);
    expect(html.indexOf("Kickoff")).toBeLessThan(html.indexOf("Agenda"));
    expect(html.indexOf("Agenda")).toBeLessThan(html.indexOf("Thanks"));
    expect(html).toContain("Slide 2 of 3");
    expect(html).toContain('<div class="slide-notes"><strong>Notes:</strong> Keep it short</div>');
  });

  it("places slide text boxes at their position and size, with titles, bullets and pictures", () => {
    const xfrm = (x: number, y: number, w: number, h: number) => `<a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`;
    const slide = `<p:sld xmlns:p="p" xmlns:a="a"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="102030"/></a:solidFill></p:bgPr></p:bg><p:spTree>
      <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:p><a:r><a:t>Results</a:t></a:r></a:p></p:txBody></p:sp>
      <p:sp><p:nvSpPr><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(1200000, 1600000, 6000000, 3000000)}</p:spPr><p:txBody><a:p><a:r><a:rPr sz="2400" b="1"/><a:t>Reach up</a:t></a:r></a:p><a:p><a:pPr lvl="1"/><a:r><a:t>Week 6</a:t></a:r></a:p><a:p><a:pPr><a:buNone/></a:pPr><a:r><a:t>Plain</a:t></a:r></a:p></p:txBody></p:sp>
      <p:pic><p:spPr>${xfrm(8000000, 1600000, 3000000, 3000000)}</p:spPr></p:pic>
      <p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>7</a:t></a:r></a:p></p:txBody></p:sp>
    </p:spTree></p:cSld></p:sld>`;
    const pptx = zip({ "ppt/presentation.xml": '<p:presentation xmlns:p="p"><p:sldSz cx="12192000" cy="6858000"/></p:presentation>', "ppt/slides/slide1.xml": slide });
    const html = body(officePreviewHtml(pptx, "deck.pptx")!);
    expect(html).toContain('<div class="slide" style="aspect-ratio:12192/6858;background:#102030">');
    expect(html).toContain('<div class="shape mid" style="left:6.000%;top:5.000%;width:88.000%;height:16.000%"><p style="font-size:4.167cqw;font-weight:600">Results</p></div>');
    expect(html).toContain('style="left:9.843%;top:23.330%;width:49.213%;height:43.745%"');
    expect(html).toContain('<p style="font-size:2.500cqw"><span class="bu">•</span><span style="font-size:2.500cqw"><strong>Reach up</strong></span></p>');
    expect(html).toContain('<p style="font-size:2.500cqw;margin-left:1.6em"><span class="bu">•</span>Week 6</p>');
    expect(html).toContain('<p style="font-size:2.917cqw">Plain</p>');
    expect(html).toContain('<div class="shape pic" style="left:65.617%;top:23.330%;width:24.606%;height:43.745%">Picture</div>');
    expect(html).not.toContain(">7<");
  });

  it("reads OpenDocument text and refuses what it can't read", () => {
    const odt = zip({ "content.xml": '<office:document-content xmlns:office="o" xmlns:text="t"><office:body><office:text><text:h text:outline-level="2">Minutes</text:h><text:p>Present:<text:s text:c="2"/>all</text:p><text:list><text:list-item><text:p>Budget approved</text:p></text:list-item></text:list></office:text></office:body></office:document-content>' });
    const html = body(officePreviewHtml(odt, "minutes.odt")!);
    expect(html).toBe('<div class="page"><h2>Minutes</h2><p>Present:  all</p><ul><li><p>Budget approved</p></li></ul></div>');
    expect(officePreviewHtml(Buffer.from("not a zip"), "x.docx")).toBeNull();
    expect(officePreviewHtml(zip({ "word/document.xml": '<!DOCTYPE x [<!ENTITY a "b">]><w:document/>' }), "x.docx")).toBeNull();
    expect(officePreviewHtml(zip({ "readme.txt": "hi" }), "x.docx")).toBeNull();
  });

  it("is served through the preview route as an HTML document for the sandboxed frame", async () => {
    await resetDb();
    const r = await register({ orgName: "Op", domain: "op.test", localPart: "al", displayName: "Al", password: "a-very-strong-password" }, { ip: "127.0.0.1", userAgent: "vitest" });
    const cookie = `rm_session=${(await createSession(r.user.id, { ip: "127.0.0.1", userAgent: "vitest" }, false)).token}`;
    const mailboxId = (await listAccessibleMailboxes(r.user.id))[0]!.id;
    const add = async (filename: string, contentType: string, data: Buffer) => {
      const { key } = await blobStore().put(data);
      return (await getDb().insert(schema.attachments).values({ mailboxId, filename, contentType, sizeBytes: data.length, blobKey: key, scanStatus: "clean" }).returning())[0]!.id;
    };
    const get = (id: string) => { const url = `mailboxes/${mailboxId}/attachments/${id}`; return dispatch(new NextRequest(`http://localhost:3000/api/${url}?preview=1`, { headers: { cookie } }), url.split("/")); };
    const good = await get(await add("plan.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", zip({ "word/document.xml": `<w:document ${W}><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>` })));
    expect(good.status).toBe(200);
    expect(good.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(good.headers.get("x-preview-kind")).toBe("document");
    expect(good.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(await good.text()).toContain("<p>Hello</p>");
    const bad = await get(await add("broken.xlsx", "application/octet-stream", Buffer.from("PK\u0003\u0004 nope")));
    expect(bad.status).toBe(400);
    const svg = await get(await add("logo.svg", "image/svg+xml", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')));
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });
});

describe("Office document preview: limits and harder files", () => {
  const P = 'xmlns:p="p" xmlns:a="a" xmlns:r="r"';
  const slideXml = (t: string, extra = "") => `<p:sld ${P}><p:cSld>${extra}<p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const sheet = (rows: string) => zip({
    "xl/workbook.xml": '<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${rows}</sheetData></worksheet>`,
  });

  it("keeps a workbook that repeats one huge shared string in every cell small, and stops with a note", () => {
    const cells = Array.from({ length: 60 }, () => '<c t="s"><v>0</v></c>').join("");
    const xlsx = zip({
      "xl/workbook.xml": '<workbook xmlns:r="r"><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/sharedStrings.xml": `<sst><si><t>${"&amp;".repeat(1_000_000)}</t></si></sst>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${Array.from({ length: 1000 }, (_, i) => `<row r="${i + 1}">${cells}</row>`).join("")}</sheetData></worksheet>`,
    });
    const started = Date.now();
    const html = officePreviewHtml(xlsx, "big.xlsx")!;
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(html.length).toBeLessThan(4 * 1024 * 1024);
    expect(html).toContain("The preview stops here.");
    expect(body(html).match(/<\/table><\/div>/g)).toHaveLength(1); // the table is closed, not cut
  });

  it("builds deeply alternating Word lists in linear time", () => {
    const many = Array.from({ length: 100_000 }, (_, i) => ({ level: i % 2, tag: "ul" as const, html: `i${i}` }));
    const started = Date.now();
    const html = listHtml(many);
    expect(Date.now() - started).toBeLessThan(2_000); // the quadratic version took minutes
    expect(html.startsWith("<ul><li>i0<ul><li>i1</li></ul></li><li>i2<ul><li>i3</li></ul></li>")).toBe(true);
    expect(html.match(/<li>/g)).toHaveLength(100_000);
    expect(listHtml([{ level: 0, tag: "ol", html: "a" }, { level: 2, tag: "ul", html: "b" }, { level: 1, tag: "ul", html: "c" }, { level: 0, tag: "ul", html: "d" }]))
      .toBe("<ol><li>a<ul><li>b</li></ul><ul><li>c</li></ul></li></ol><ul><li>d</li></ul>");
    // Through a whole document too.
    const items = Array.from({ length: 2_000 }, (_, i) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="${i % 2}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>i${i}</w:t></w:r></w:p>`).join("");
    const doc = body(officePreviewHtml(zip({ "word/document.xml": `<w:document ${W}><w:body>${items}</w:body></w:document>` }), "list.docx")!);
    expect(doc.startsWith('<div class="page"><ul><li>i0<ul><li>i1</li></ul></li><li>i2')).toBe(true);
    expect(doc.match(/<li>/g)).toHaveLength(2_000);
  });

  it("splits pages inside formatted runs into well-formed pieces, and leaves out empty headings", () => {
    const docx = zip({ "word/document.xml": `<w:document ${W}><w:body>
      <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Before</w:t><w:br w:type="page"/><w:t>After</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:br w:type="page"/><w:t>Chapter</w:t></w:r></w:p>
    </w:body></w:document>` });
    const html = body(officePreviewHtml(docx, "b.docx")!);
    expect(html).toBe('<div class="page"><p><strong>Before</strong></p></div><div class="page"><p><strong>After</strong></p></div><div class="page"><h1>Chapter</h1></div>');
  });

  it("decides Word lists by their numbering, and reads tables wrapped in content controls", () => {
    const docx = zip({ "word/document.xml": `<w:document ${W}><w:body>
      <w:p><w:pPr><w:pStyle w:val="ListParagraph"/></w:pPr><w:r><w:t>Indented</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="ListBullet"/><w:numPr><w:numId w:val="0"/></w:numPr></w:pPr><w:r><w:t>Numbering off</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="ListNumber"/></w:pPr><w:r><w:t>Numbered</w:t></w:r></w:p>
      <w:tbl><w:sdt><w:sdtContent><w:tr><w:customXml><w:tc><w:p><w:r><w:t>Wrapped</w:t></w:r></w:p></w:tc></w:customXml></w:tr></w:sdtContent></w:sdt></w:tbl>
      <w:p><w:r><w:rPr><w:sz/></w:rPr><w:t>Default size</w:t></w:r></w:p>
    </w:body></w:document>` });
    const html = body(officePreviewHtml(docx, "c.docx")!);
    expect(html).toContain("<p>Indented</p><p>Numbering off</p><ol><li>Numbered</li></ol>");
    expect(html).toContain("<table><tr><td><p>Wrapped</p></td></tr></table>");
    expect(html).toContain('<span style="font-size:11pt">Default size</span>');
  });

  it("places cells without references, rounds floats, and formats dates and percentages", () => {
    const xlsx = zip({
      "xl/workbook.xml": '<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/styles.xml": '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd hh:mm"/><numFmt numFmtId="165" formatCode="0.0%"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="9"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>',
      "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row><c><v>0.30000000000000004</v></c><c s="1"><v>45292</v></c><c s="2"><v>0.25</v></c></row><row><c r="C2" s="3"><v>45292.5</v></c><c s="4"><v>0.1234</v></c></row></sheetData></worksheet>',
    });
    const html = body(officePreviewHtml(xlsx, "f.xlsx")!);
    expect(html).toContain('<tr><th>1</th><td class="num">0.3</td><td class="num">2024-01-01</td><td class="num">25%</td><td></td></tr>');
    expect(html).toContain('<tr><th>2</th><td></td><td></td><td class="num">2024-01-01 12:00</td><td class="num">12.3%</td></tr>');
    expect(body(officePreviewHtml(sheet('<row r="2"><c r="B2"><v>1</v></c></row><row><c><v>2</v></c></row>'), "g.xlsx")!)).toContain('<tr><th>3</th><td class="num">2</td><td></td></tr>');
  });

  it("orders slides by the deck's list, finds notes through the slide's links, and keeps a default size without presentation.xml", () => {
    const pptx = zip({
      "ppt/presentation.xml": `<p:presentation ${P}><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": '<Relationships><Relationship Id="rId2" Target="slides/slide1.xml"/><Relationship Id="rId3" Target="/ppt/slides/slide2.xml"/></Relationships>',
      "ppt/slides/slide1.xml": slideXml("First file"), "ppt/slides/slide2.xml": slideXml("Shown first"), "ppt/slides/slide3.xml": slideXml("Orphan"),
      "ppt/slides/_rels/slide2.xml.rels": '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide9.xml"/></Relationships>',
      "ppt/notesSlides/notesSlide9.xml": slideXml("Linked notes"), "ppt/notesSlides/notesSlide2.xml": slideXml("Wrong notes"),
    });
    const html = body(officePreviewHtml(pptx, "deck.pptx")!);
    expect(html.indexOf("Shown first")).toBeLessThan(html.indexOf("First file"));
    expect(html).not.toContain("Orphan");
    expect(html).toContain("Slide 1 of 2");
    expect(html).toContain("<strong>Notes:</strong> Linked notes");
    expect(html).not.toContain("Wrong notes");
    const bare = body(officePreviewHtml(zip({ "ppt/slides/slide1.xml": slideXml("Hi") }), "bare.pptx")!);
    expect(bare).toContain("aspect-ratio:12192/6858");
  });

  it("drops white text on a slide whose background it can't know, and keeps it on a coloured one", () => {
    const run = '<p:sp><p:txBody><a:p><a:r><a:rPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>White</a:t></a:r></a:p></p:txBody></p:sp>';
    const sld = (bg: string) => `<p:sld ${P}><p:cSld>${bg}<p:spTree>${run}</p:spTree></p:cSld></p:sld>`;
    expect(body(officePreviewHtml(zip({ "ppt/slides/slide1.xml": sld("") }), "w.pptx")!)).not.toContain("color:#ffffff");
    expect(body(officePreviewHtml(zip({ "ppt/slides/slide1.xml": sld('<p:bg><p:bgPr><a:solidFill><a:srgbClr val="203040"/></a:solidFill></p:bgPr></p:bg>') }), "w.pptx")!)).toContain("color:#ffffff");
  });

  it("reads odd OpenDocument spacing, repeated spreadsheet cells, and labels presentation pages", () => {
    const odt = zip({ "content.xml": '<office:document-content xmlns:office="o" xmlns:text="t"><office:body><office:text><text:p>a<text:s text:c="-3"/>b<text:s text:c="x"/>c</text:p></office:text></office:body></office:document-content>' });
    expect(body(officePreviewHtml(odt, "s.odt")!)).toBe('<div class="page"><p>a b c</p></div>');
    const ods = zip({ "content.xml": '<office:document-content xmlns:office="o" xmlns:table="t" xmlns:text="x"><office:body><office:spreadsheet><table:table table:name="T"><table:table-row table:number-rows-repeated="2"><table:table-cell table:number-columns-repeated="2"><text:p>7</text:p></table:table-cell><table:table-cell table:number-columns-repeated="16000"/></table:table-row><table:table-row table:number-rows-repeated="1048570"><table:table-cell table:number-columns-repeated="16384"/></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>' });
    expect(body(officePreviewHtml(ods, "r.ods")!)).toContain("<table><tr><td><p>7</p></td><td><p>7</p></td></tr><tr><td><p>7</p></td><td><p>7</p></td></tr></table>");
    const odp = zip({ "content.xml": '<office:document-content xmlns:office="o" xmlns:draw="d" xmlns:text="x"><office:body><office:presentation><draw:page draw:name="Intro"><draw:frame><draw:text-box><text:p>Hi</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document-content>' });
    expect(body(officePreviewHtml(odp, "p.odp")!)).toBe('<h2 class="slide-label">Intro</h2><div class="slide-box"><p>Hi</p></div>');
  });

  it("writes its own labels in the reader's language", () => {
    const pptx = zip({ "ppt/slides/slide1.xml": `<p:sld ${P}><p:cSld><p:spTree><p:pic><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="10" cy="10"/></a:xfrm></p:spPr></p:pic></p:spTree></p:cSld></p:sld>` });
    const es = body(officePreviewHtml(pptx, "d.pptx", "es")!);
    expect(es).toContain("Diapositiva 1 de 1");
    expect(es).toContain(">Imagen</div>");
    expect(body(officePreviewHtml(pptx, "d.pptx", "xx")!)).toContain("Slide 1 of 1");
  });
});

describe("Office document preview: round 8 audit", () => {
  const ODS = (inner: string) => zip({ "content.xml": `<office:document-content xmlns:office="o" xmlns:table="t" xmlns:text="x"><office:body><office:spreadsheet><table:table table:name="T">${inner}</table:table></office:spreadsheet></office:body></office:document-content>` });

  it("counts every repeated OpenDocument cell and row, so a tiny file can't build a huge page", () => {
    const ods = ODS(`<table:table-row table:number-rows-repeated="1000"><table:table-cell table:number-columns-repeated="60"><text:p>${"x".repeat(8000)}</text:p></table:table-cell></table:table-row>`);
    expect(ods.length).toBeLessThan(2000);
    const before = process.memoryUsage().heapUsed;
    const started = Date.now();
    const html = officePreviewHtml(ods, "bomb.ods")!;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(html.length).toBeLessThan(4 * 1024 * 1024);
    expect(html).toContain("The preview stops here.");
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(200 * 1024 * 1024);
  });

  it("reads only an OpenDocument table's own rows (and its header rows), not those of tables nested in cells", () => {
    const ods = ODS('<table:table-header-rows><table:table-row><table:table-cell><text:p>Head</text:p></table:table-cell></table:table-row></table:table-header-rows>'
      + '<table:table-row><table:table-cell><table:table><table:table-row><table:table-cell><text:p>inner</text:p></table:table-cell></table:table-row></table:table></table:table-cell></table:table-row>');
    const html = body(officePreviewHtml(ods, "n.ods")!);
    expect(html).toContain("<td><p>Head</p></td>");
    expect(html.match(/<p>inner<\/p>/g)).toHaveLength(1);
    expect(html.match(/<tr>/g)).toHaveLength(3); // head row, outer row, and the nested table's row inside it
  });

  it("shows Excel durations, serial 0 and East Asian built-in dates", () => {
    const xf = (ids: number[]) => ids.map((id) => `<xf numFmtId="${id}"/>`).join("");
    const xlsx = zip({
      "xl/workbook.xml": '<workbook xmlns:r="r"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      "xl/styles.xml": `<styleSheet><numFmts><numFmt numFmtId="164" formatCode="[h]:mm"/><numFmt numFmtId="165" formatCode="[mm]:ss"/></numFmts><cellXfs>${xf([0, 14, 164, 46, 165, 31, 22, 57])}</cellXfs></styleSheet>`,
      "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row r="1">'
        + '<c r="A1" s="1"><v>0</v></c><c r="B1" s="2"><v>1.5</v></c><c r="C1" s="3"><v>1.25</v></c><c r="D1" s="4"><v>0.01</v></c>'
        + '<c r="E1" s="5"><v>45000</v></c><c r="F1" s="6"><v>0.5</v></c><c r="G1" s="1"><v>45000</v></c><c r="H1" s="7"><v>45000</v></c>'
        + "</row></sheetData></worksheet>",
    });
    const cells = [...body(officePreviewHtml(xlsx, "d.xlsx")!).matchAll(/<td class="num">([^<]*)<\/td>/g)].map((m) => m[1]);
    expect(cells).toEqual(["0", "36:00", "30:00:00", "14:24", "2023-03-15", "12:00", "2023-03-15", "2023-03-15"]);
  });

  it("caches the page without the file name: each request gets its own escaped title", async () => {
    let calls = 0;
    setOfficeConverterForTests((data, lang) => { calls++; return officePreviewPage(data, lang); });
    try {
      const { key } = await blobStore().put(zip({ "word/document.xml": `<w:document ${W}><w:body><w:p><w:r><w:t>Shared ${crypto.randomUUID()}</w:t></w:r></w:p></w:body></w:document>` }));
      const a = (await officePreview(key, "a<b>.docx", "en"))!;
      const b = (await officePreview(key, "other.docx", "en"))!;
      expect(calls).toBe(1);
      expect(a).toContain("<title>a&lt;b&gt;.docx</title>");
      expect(b).toContain("<title>other.docx</title>");
      expect(b).not.toContain("a&lt;b");
      await officePreview(key, "x.docx", "de");
      expect(calls).toBe(2); // another language is another page
    } finally { setOfficeConverterForTests(); }
  });

  it("keeps failed conversions in the cache only up to its entry limit", async () => {
    setOfficeConverterForTests(() => null);
    try {
      const keys = await Promise.all(Array.from({ length: 520 }, (_, i) => blobStore().put(Buffer.from(`broken ${i} ${crypto.randomUUID()}`)).then((r) => r.key)));
      for (const k of keys) expect(await officePreview(k, "x.docx", "en")).toBeNull();
      expect(officePreviewState().entries).toBeLessThanOrEqual(500);
      expect(officePreviewState().chars).toBeGreaterThan(0);
    } finally { setOfficeConverterForTests(); }
  }, 120_000);

  it("remembers a conversion that throws like an unreadable file, instead of converting it on every request", async () => {
    let calls = 0;
    setOfficeConverterForTests(() => { calls++; throw new Error("converter crashed"); });
    try {
      const { key } = await blobStore().put(Buffer.from(`crashing ${crypto.randomUUID()}`));
      expect(await officePreview(key, "x.docx", "en")).toBeNull();
      expect(await officePreview(key, "x.docx", "en")).toBeNull();
      expect(calls).toBe(1);
    } finally { setOfficeConverterForTests(); }
  });

  it("the test hooks refuse to work outside the tests", () => {
    const saved = { NODE_ENV: process.env.NODE_ENV, VITEST: process.env.VITEST };
    const env = process.env as Record<string, string | undefined>;
    try {
      env.NODE_ENV = "production";
      delete env.VITEST;
      expect(() => setOfficeConverterForTests()).toThrow(/only for the automated tests/);
      expect(() => officePreviewState()).toThrow(/only for the automated tests/);
    } finally {
      env.NODE_ENV = saved.NODE_ENV;
      if (saved.VITEST === undefined) delete env.VITEST; else env.VITEST = saved.VITEST;
    }
  });

  it("runs two conversions at once, queues sixteen more, and refuses past that", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    let started = 0;
    setOfficeConverterForTests(async () => { started++; await gate; return "<!doctype html><title></title><p>ok</p>"; });
    try {
      const keys = await Promise.all(Array.from({ length: 19 }, (_, i) => blobStore().put(Buffer.from(`slow ${i} ${crypto.randomUUID()}`)).then((r) => r.key)));
      const jobs = keys.slice(0, 18).map((k) => officePreview(k, "f.docx", "en"));
      // The same file asked for again shares the conversion under way instead of taking a place in the queue.
      const again = officePreview(keys[0]!, "g.docx", "en");
      expect(officePreviewState()).toMatchObject({ running: 2, waiting: 16 });
      await expect(officePreview(keys[18]!, "h.docx", "en")).rejects.toThrow("Many previews are being prepared right now. Try again in a moment.");
      await new Promise((r) => setTimeout(r, 50));
      expect(started).toBe(2);
      open();
      const done = await Promise.all(jobs);
      expect(done.every((h) => h?.includes("<p>ok</p>"))).toBe(true);
      expect(await again).toContain("<title>g.docx</title>");
      expect(started).toBe(18);
      expect(officePreviewState()).toMatchObject({ running: 0, waiting: 0 });
    } finally { setOfficeConverterForTests(); }
  });
});
