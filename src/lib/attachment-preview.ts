/**
 * Which attachments can be previewed in the reader, and how. Shared by the server
 * (which serves the preview) and the browser (which decides what to open).
 *
 * - image: PNG, JPEG, GIF, WebP and SVG shown with <img>. SVG can carry script, but an
 *          image never runs it, and opened directly the server's CSP (sandbox, nothing
 *          allowed) blocks it too.
 * - pdf:   the browser's own PDF viewer in a frame.
 * - html:  shown in a fully sandboxed frame (no scripts, no same-origin, no remote content).
 * - text:  plain text, decoded by the server, shown as text.
 * - document: Word, Excel, PowerPoint and OpenDocument files, turned into simple HTML by
 *          the server (server/mail/office-preview.ts) and shown like HTML.
 *
 * A specific Content-Type wins; generic types (application/octet-stream, which many
 * mail programs send) fall back to the file extension.
 */
export type PreviewKind = "image" | "pdf" | "html" | "text" | "document";
export type Preview = { kind: PreviewKind; mime: string };

/** Text previews are cut at this size. */
export const TEXT_PREVIEW_BYTES = 1024 * 1024;

const IMAGE: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", jpe: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };
const DOC_EXT = new Set(["docx", "docm", "dotx", "xlsx", "xlsm", "xltx", "pptx", "pptm", "potx", "ppsx", "odt", "ods", "odp"]);
const DOC_TYPE = /^application\/(vnd\.openxmlformats-officedocument\.|vnd\.ms-(word|excel|powerpoint)\.[\w.]*macroenabled|vnd\.oasis\.opendocument\.(text|spreadsheet|presentation)$)/;
const TEXT_EXT = new Set(["txt", "text", "csv", "tsv", "log", "md", "markdown", "json", "xml", "yaml", "yml", "ini", "cfg", "conf", "ics", "vcf", "eml", "diff", "patch"]);
const TEXT_TYPES = new Set(["application/json", "application/xml", "application/x-yaml", "application/yaml", "message/rfc822", "application/csv"]);
const GENERIC = new Set(["", "application/octet-stream", "application/x-download", "application/download", "application/force-download", "binary/octet-stream", "application/unknown"]);

export function previewOf(contentType: string, filename: string): Preview | null {
  const ct = contentType.split(";")[0]!.trim().toLowerCase();
  const ext = /\.([a-z0-9]{1,10})$/i.exec(filename)?.[1]?.toLowerCase() ?? "";
  if (GENERIC.has(ct)) {
    if (IMAGE[ext]) return { kind: "image", mime: IMAGE[ext] };
    if (ext === "pdf") return { kind: "pdf", mime: "application/pdf" };
    if (ext === "html" || ext === "htm") return { kind: "html", mime: "text/html" };
    if (TEXT_EXT.has(ext)) return { kind: "text", mime: "text/plain" };
    if (DOC_EXT.has(ext)) return { kind: "document", mime: "text/html" };
    return null;
  }
  // Office types (or a zip some programs label it as) with an Office extension.
  if ((DOC_TYPE.test(ct) || ct === "application/zip" || ct === "application/x-zip-compressed") && DOC_EXT.has(ext)) return { kind: "document", mime: "text/html" };
  if (ct === "image/svg+xml") return { kind: "image", mime: "image/svg+xml" };
  if (/^image\/(png|jpeg|pjpeg|gif|webp)$/.test(ct)) return { kind: "image", mime: ct === "image/pjpeg" ? "image/jpeg" : ct };
  if (ct === "application/pdf" || ct === "application/x-pdf") return { kind: "pdf", mime: "application/pdf" };
  if (ct === "text/html") return { kind: "html", mime: "text/html" };
  if (ct.startsWith("text/") || TEXT_TYPES.has(ct) || /^application\/[\w.-]+\+(json|xml)$/.test(ct)) return { kind: "text", mime: "text/plain" };
  return null;
}

/**
 * Decode text of unknown encoding: UTF-8 (with or without BOM), UTF-16 with a BOM, else Windows-1252.
 * `truncated`: the data was cut at a byte count, so a partial UTF-8 character at the end is dropped
 * (without it, a Windows-1252 file ending in "é" would look like cut UTF-8).
 */
export function decodeText(data: Uint8Array, truncated = false): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder("utf-16be").decode(data);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  try {
    return utf8.decode(data);
  } catch {
    const end = truncated ? completeUtf8Length(data) : data.length;
    if (end < data.length) try { return utf8.decode(data.subarray(0, end)); } catch { /* not UTF-8 */ }
    return new TextDecoder("windows-1252").decode(data);
  }
}

/** Length of `data` without a trailing incomplete UTF-8 sequence. */
function completeUtf8Length(data: Uint8Array): number {
  let i = data.length - 1, back = 0;
  while (i >= 0 && back < 3 && (data[i]! & 0xc0) === 0x80) { i--; back++; }
  if (i < 0) return data.length;
  const lead = data[i]!;
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return need > back + 1 ? i : data.length;
}
