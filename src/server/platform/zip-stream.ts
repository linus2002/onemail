/**
 * A ZIP archive written as a stream (PKWARE APPNOTE, as zip.ts): the response starts at once and only one file is
 * held in memory at a time, however many there are. Deflated entries (stored when that is no smaller), CRC-32,
 * UTF-8 names (flag bit 11). No ZIP64: meant for archives well under 4 GB (the callers cap the total).
 */
import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";
import { zipSegment } from "./zip";

const deflate = promisify(deflateRaw);
const DOS_EPOCH = Date.UTC(1980, 0, 1);

function dosTime(d: Date) {
  const t = new Date(Math.max(d.getTime(), DOS_EPOCH));
  return {
    time: (t.getUTCHours() << 11) | (t.getUTCMinutes() << 5) | Math.floor(t.getUTCSeconds() / 2),
    date: ((t.getUTCFullYear() - 1980) << 9) | ((t.getUTCMonth() + 1) << 5) | t.getUTCDate(),
  };
}

/**
 * Names for the files of an archive: each made safe as a file name (no folders, control characters or characters
 * Windows refuses), and a repeated name (in any letter case) gets " (2)", " (3)"… before its extension.
 */
export function uniqueZipNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((raw) => {
    const base = zipSegment(raw || "attachment", 120);
    let name = base;
    for (let i = 2; seen.has(name.toLowerCase()); i++) name = base.replace(/(\.[^.]+)?$/, ` (${i})$1`);
    seen.add(name.toLowerCase());
    return name;
  });
}

export type ZipEntry = { name: string; modified?: Date; data: () => Promise<Buffer> };

/** The archive of `entries` (names used as given: see uniqueZipNames), read one file at a time as the stream is consumed. */
export function zipStream(entries: ZipEntry[]): ReadableStream<Uint8Array> {
  const central: Buffer[] = [];
  let offset = 0, i = 0, done = false;
  return new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      if (done) return;
      const e = entries[i++];
      if (!e) {
        const cd = Buffer.concat(central);
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
        end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
        ctrl.enqueue(new Uint8Array(Buffer.concat([cd, end])));
        done = true;
        ctrl.close();
        return;
      }
      const data = await e.data();
      const deflated = await deflate(data);
      const stored = deflated.length >= data.length;
      const body = stored ? data : deflated;
      const crc = crc32(data) >>> 0;
      const n = Buffer.from(e.name, "utf8");
      const { time, date } = dosTime(e.modified ?? new Date());
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(stored ? 0 : 8, 8);
      local.writeUInt16LE(time, 10); local.writeUInt16LE(date, 12); local.writeUInt32LE(crc, 14);
      local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(n.length, 26);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(0x0314, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(stored ? 0 : 8, 10);
      cd.writeUInt16LE(time, 12); cd.writeUInt16LE(date, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(data.length, 24);
      cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE((0o100644 << 16) >>> 0, 38); cd.writeUInt32LE(offset, 42);
      central.push(cd, n);
      offset += 30 + n.length + body.length;
      if (offset > 0xffffffff) throw new Error("Archive too large");
      ctrl.enqueue(new Uint8Array(Buffer.concat([local, n, body])));
    },
  });
}
