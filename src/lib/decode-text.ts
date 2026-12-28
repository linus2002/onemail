/**
 * Text of an uploaded file (contacts CSV / vCard, calendars) whatever encoding the exporting program used:
 * UTF-8 (a byte-order mark dropped), UTF-16 with a byte-order mark, and otherwise Windows-1252, what Outlook and
 * Excel on Windows write ("Müller" would else come out as "M�ller"). Works in the browser and on the server.
 */
export function decodeTextFile(data: ArrayBuffer | Uint8Array): string {
  const b = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder("utf-8").decode(b.subarray(3));
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder("utf-16le").decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder("utf-16be").decode(b.subarray(2));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(b);
  } catch {
    return new TextDecoder("windows-1252").decode(b);
  }
}
