import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { ZipWriter, zipSegment } from "@/server/platform/zip";
import { readZip } from "@/server/mail/attachment-text";

describe("zip writer", () => {
  it("round-trips UTF-8 names, compressed and incompressible data, with correct CRCs", () => {
    const z = new ZipWriter();
    const text = Buffer.from("Hello ".repeat(1000));
    const random = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7919) % 256));
    z.add("ann@ex.test/Inbox/00001 Café meeting.eml", text);
    z.add("ann@ex.test/Inbox/00001 Café meeting.eml", random); // same name: renamed
    const buf = z.finish();
    const entries = readZip(buf, () => true);
    expect([...entries.keys()]).toEqual(["ann@ex.test/Inbox/00001 Café meeting.eml", "ann@ex.test/Inbox/00001 Café meeting (2).eml"]);
    expect(entries.get("ann@ex.test/Inbox/00001 Café meeting.eml")!.equals(text)).toBe(true);
    // The CRC stored in the central directory matches the data.
    const cd = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(buf.readUInt32LE(cd + 16)).toBe(crc32(text) >>> 0);
  });

  it("makes safe path segments", () => {
    expect(zipSegment('a/b\\c:d*e?"f<g>h|')).toBe("a b c d e f g h");
    expect(zipSegment("..hidden")).toBe("hidden");
    expect(zipSegment("   ")).toBe("untitled");
  });
});
