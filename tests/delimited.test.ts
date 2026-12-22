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
});
