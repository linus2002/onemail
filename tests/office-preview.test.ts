import "./helpers";
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { resetDb } from "./helpers";
import { ZipWriter } from "@/server/platform/zip";
import { officePreviewHtml } from "@/server/mail/office-preview";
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
