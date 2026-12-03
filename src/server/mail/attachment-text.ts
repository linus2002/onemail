/**
 * Searchable text of text-based attachments (the `attachment:` search operator).
 * Covers plain text, CSV/TSV, Markdown, JSON, XML, HTML, calendar and log files.
 * PDF and Office documents aren't extracted (that needs a document parser).
 */
import { htmlToText } from "./sanitize";

const MAX_INPUT = 2 * 1024 * 1024;
const MAX_OUTPUT = 200_000;
const TEXT_TYPES = /^(text\/|application\/(json|xml|csv|x-yaml|yaml|ld\+json|javascript|x-sh|rtf))/i;
const TEXT_EXT = /\.(txt|text|csv|tsv|md|markdown|json|xml|html?|ics|vcf|log|ya?ml|ini|cfg|conf|sql|rtf)$/i;

export function attachmentText(content: Buffer, contentType: string, filename: string): string | null {
  if (!TEXT_TYPES.test(contentType) && !TEXT_EXT.test(filename)) return null;
  if (!content.length || content.length > MAX_INPUT) return null;
  // Bytes that are mostly control characters aren't text, whatever the label says.
  const sample = content.subarray(0, 4096);
  let control = 0;
  for (const b of sample) if (b < 9 || (b > 13 && b < 32)) control++;
  if (control > sample.length * 0.05) return null;
  let text = content.toString("utf8");
  if (text.includes("�")) text = content.toString("latin1"); // not valid UTF-8: most likely Windows-1252 / Latin-1
  if (/html?$/i.test(filename) || /^text\/html/i.test(contentType)) text = htmlToText(text);
  // Postgres text can't hold NUL; collapse whitespace so the stored text stays compact.
  text = text.replace(/\0/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return text ? text.slice(0, MAX_OUTPUT) : null;
}
