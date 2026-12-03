/**
 * A small ZIP writer (PKWARE APPNOTE): deflated entries with CRC-32, UTF-8 names (flag bit 11).
 * Everything is in memory; meant for archives well under 4 GB (no ZIP64).
 */
import { crc32, deflateRawSync } from "node:zlib";

const DOS_EPOCH = new Date("1980-01-01T00:00:00Z").getTime();
function dosTime(d: Date) {
  const t = d.getTime() < DOS_EPOCH ? new Date(DOS_EPOCH) : d;
  return {
    time: (t.getUTCHours() << 11) | (t.getUTCMinutes() << 5) | Math.floor(t.getUTCSeconds() / 2),
    date: ((t.getUTCFullYear() - 1980) << 9) | ((t.getUTCMonth() + 1) << 5) | t.getUTCDate(),
  };
}

export class ZipWriter {
  private parts: Buffer[] = [];
  private central: Buffer[] = [];
  private offset = 0;
  private names = new Set<string>();

  /** Adds a file. Names use "/" for folders; a repeated name gets " (2)", " (3)"… before the extension. */
  add(name: string, data: Buffer, modified = new Date()): string {
    let unique = name;
    for (let i = 2; this.names.has(unique.toLowerCase()); i++) unique = name.replace(/(\.[^./]+)?$/, ` (${i})$1`);
    this.names.add(unique.toLowerCase());
    const n = Buffer.from(unique, "utf8");
    const deflated = deflateRawSync(data);
    const stored = deflated.length >= data.length; // incompressible: store as is
    const body = stored ? data : deflated;
    const crc = crc32(data) >>> 0;
    const { time, date } = dosTime(modified);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26); local.writeUInt16LE(0, 28);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(0x0314, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(stored ? 0 : 8, 10);
    cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE((0o100644 << 16) >>> 0, 38); cd.writeUInt32LE(this.offset, 42);
    this.parts.push(local, n, body);
    this.central.push(cd, n);
    this.offset += 30 + n.length + body.length;
    if (this.offset > 0xffffffff) throw new Error("Archive too large");
    return unique;
  }

  get size() { return this.offset; }

  finish(): Buffer {
    const cd = Buffer.concat(this.central);
    const end = Buffer.alloc(22);
    const count = this.central.length / 2;
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(this.offset, 16);
    return Buffer.concat([...this.parts, cd, end]);
  }
}

/** A safe path segment for a file or folder name inside the archive. */
export const zipSegment = (s: string, max = 80) =>
  (s.replace(/[\u0000-\u001f\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, max).trim() || "untitled");
