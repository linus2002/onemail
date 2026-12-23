/**
 * What kind of file an attachment is, for the attachments browser (type filter and icon). Shared by the
 * server (which filters in SQL: fileKindSql) and the browser (icons, labels).
 *
 * A file's extension decides first, since many mail programs send application/octet-stream; the
 * Content-Type is used when there is no extension we know.
 */
export const FILE_KINDS = ["image", "pdf", "document", "spreadsheet", "presentation", "archive", "other"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

const EXT: Record<Exclude<FileKind, "other">, string[]> = {
  image: ["png", "jpg", "jpeg", "jpe", "gif", "webp", "bmp", "svg", "heic", "heif", "tif", "tiff", "ico", "avif"],
  pdf: ["pdf"],
  document: ["doc", "docx", "docm", "dot", "dotx", "odt", "rtf", "txt", "md", "pages", "wpd"],
  spreadsheet: ["xls", "xlsx", "xlsm", "xlt", "xltx", "ods", "csv", "tsv", "numbers"],
  presentation: ["ppt", "pptx", "pptm", "pps", "ppsx", "pot", "potx", "odp", "key"],
  archive: ["zip", "rar", "7z", "gz", "tgz", "tar", "bz2", "xz", "zst"],
};

/** Content-Type patterns (lower case, parameters removed), checked in this order when the extension says nothing. */
const TYPE: [Exclude<FileKind, "other">, RegExp][] = [
  ["image", /^image\//],
  ["pdf", /^application\/(x-)?pdf$/],
  ["spreadsheet", /^(application\/(vnd\.ms-excel|vnd\.openxmlformats-officedocument\.spreadsheetml\.|vnd\.oasis\.opendocument\.spreadsheet)|text\/(csv|tab-separated-values))/],
  ["presentation", /^application\/(vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.presentationml\.|vnd\.oasis\.opendocument\.presentation)/],
  ["document", /^(application\/(msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.|vnd\.oasis\.opendocument\.text|rtf)|text\/(plain|rtf|markdown))/],
  ["archive", /^application\/(zip|x-zip-compressed|x-rar-compressed|vnd\.rar|x-7z-compressed|gzip|x-gzip|x-tar|x-bzip2|x-xz|zstd)$/],
];

export const extensionOf = (filename: string) => /\.([a-z0-9]{1,10})$/i.exec(filename)?.[1]?.toLowerCase() ?? "";

export function fileKind(filename: string, contentType: string): FileKind {
  const ext = extensionOf(filename);
  for (const k of Object.keys(EXT) as (keyof typeof EXT)[]) if (EXT[k].includes(ext)) return k;
  const ct = contentType.split(";")[0]!.trim().toLowerCase();
  for (const [k, re] of TYPE) if (re.test(ct)) return k;
  return "other";
}

/** The same decision as fileKind, as a SQL CASE over a file name and a content type column (trusted SQL text). */
export function fileKindSql(filenameCol: string, contentTypeCol: string): string {
  const ext = `lower(substring(${filenameCol} from '\\.([A-Za-z0-9]{1,10})$'))`;
  // Trimmed like contentType.trim() in fileKind (spaces, tabs, line breaks).
  const ct = `lower(btrim(split_part(${contentTypeCol}, ';', 1), E' \\t\\r\\n\\f'))`;
  const byExt = (Object.keys(EXT) as (keyof typeof EXT)[]).map((k) => `when ${ext} in (${EXT[k].map((e) => `'${e}'`).join(", ")}) then '${k}'`);
  // Postgres regular expressions: the same patterns as TYPE (they use nothing JavaScript-only).
  const byType = TYPE.map(([k, re]) => `when ${ct} ~ '${re.source.replace(/'/g, "''")}' then '${k}'`);
  return `(case ${[...byExt, ...byType].join(" ")} else 'other' end)`;
}
