import { describe, expect, it } from "vitest";
import { detectDelimiter, looksNumeric, parseDelimited, tableDelimiter } from "@/lib/delimited";

describe("delimited files for the attachment table view", () => {
  it("parses the CSV from the report: header plus rows", () => {
    const csv = "Week,Reach,Engagements,Engagement rate\r\nWeek 1,3400,100,3.8%\r\nWeek 2,2100,100,5.0%\r\n";
    expect(parseDelimited(csv, ",")).toEqual([
      ["Week", "Reach", "Engagements", "Engagement rate"],
      ["Week 1", "3400", "100", "3.8%"],
      ["Week 2", "2100", "100", "5.0%"],
    ]);
  });

  it("keeps separators, line breaks and doubled quotes inside quoted cells", () => {
    expect(parseDelimited('Name,Note\n"Cruz, Daniel","said ""hi""\nthen left"\n', ",")).toEqual([
      ["Name", "Note"],
      ["Cruz, Daniel", 'said "hi"\nthen left'],
    ]);
  });

  it("drops a byte-order mark and blank rows, and keeps a last row with no line break", () => {
    expect(parseDelimited("\uFEFFa,b\n\n1,2", ",")).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("leaves out a possibly cut last row when the preview was truncated", () => {
    expect(parseDelimited("a,b\n1,2\n3,", ",", true)).toEqual([["a", "b"], ["1", "2"]]);
  });

  it("detects semicolon (European Excel) and tab separators", () => {
    expect(detectDelimiter("Name;Amount\nAna;1,5\n")).toBe(";");
    expect(detectDelimiter("a\tb\tc\n1\t2\t3\n")).toBe("\t");
    expect(detectDelimiter('"x;y",z\n')).toBe(",");
  });

  it("decides by extension or content type which files are tables", () => {
    expect(tableDelimiter("application/octet-stream", "report.csv", "a;b\n")).toBe(";");
    expect(tableDelimiter("text/csv", "export", "a,b\n")).toBe(",");
    expect(tableDelimiter("text/plain", "data.tsv", "a\tb\n")).toBe("\t");
    expect(tableDelimiter("text/plain", "notes.txt", "a,b\n")).toBeNull();
  });

  it("recognises numbers, amounts and percentages", () => {
    for (const v of ["3400", "3,400", "-1.5", "4.5%", "$1,200.00", "(300)", "₱ 500"]) expect(looksNumeric(v), v).toBe(true);
    for (const v of ["Week 1", "", "abc", "1-2"]) expect(looksNumeric(v), v).toBe(false);
  });

  it("picks the separator that splits the lines consistently (semicolons with decimal commas)", () => {
    expect(detectDelimiter("a;b;c\n1,5;2,5;3,5\n4,0;5,1;6,2\n")).toBe(";");
    expect(detectDelimiter("Name,Size\nBox 2\" wide,3\nLid,1\n")).toBe(",");
    expect(detectDelimiter("note\nhello, world\n")).toBe(",");
    expect(detectDelimiter("a|b\n1|2\n")).toBe("|");
  });

  it("treats a stray quote inside a cell as a character, and a quote never closed too", () => {
    expect(parseDelimited('Box 2" wide,3\nLid,1\n', ",")).toEqual([['Box 2" wide', "3"], ["Lid", "1"]]);
    expect(parseDelimited('a,b\n"open,1\nc,d\n', ",")).toEqual([["a", "b"], ['"open', "1"], ["c", "d"]]);
    // Cut inside a quoted cell: the partial row goes, the rows before stay.
    expect(parseDelimited('a,b\n"cut,1\nc,d\n', ",", true)).toEqual([["a", "b"]]);
  });
});

describe("delimited files: round 8 audit", () => {
  it("parses a 1 MB line of empty quoted cells in linear time", () => {
    const line = '"",'.repeat(350_000);
    const started = Date.now();
    const rows = parseDelimited(`a\n${line}x\n`, ",");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(rows).toEqual([["a"], [...Array.from({ length: 350_000 }, () => ""), "x"]]);
  });
});

