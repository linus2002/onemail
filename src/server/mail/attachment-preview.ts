/**
 * Serving an attachment for preview in the reader (GET …/attachments/:id?preview=1).
 * What can be previewed is decided by src/lib/attachment-preview.ts. The caller has
 * already checked access and that the file isn't infected.
 *
 * - Images and PDFs are served inline with their real type. Every other response
 *   keeps the download route's protections: nosniff and a CSP that allows nothing.
 * - PDFs can't carry the CSP `sandbox` directive (browsers then refuse to show them),
 *   so they get a CSP that allows only the PDF itself; the browser's PDF viewer runs
 *   any document script in its own isolated environment.
 * - Office documents are turned into simple HTML (office-preview.ts) and served like HTML.
 *   The result is kept in a small cache (by stored file and language), and only a few
 *   conversions run at once: more wait their turn, and past a short queue the reader is
 *   asked to try again.
 * - HTML and text come back as UTF-8 text/plain, at most TEXT_PREVIEW_BYTES; the
 *   browser shows HTML in a frame sandboxed without scripts or same-origin access.
 */
import { NextResponse } from "next/server";
import { AppError } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { decodeText, previewOf, TEXT_PREVIEW_BYTES } from "../../lib/attachment-preview";
import { isLang } from "../../lib/languages";
import { officePreviewHtml } from "./office-preview";

type Att = { filename: string; contentType: string; blobKey: string };

// ---------------------------------------------------------------- Office conversions: cache and limits
const CACHE_CHARS = 25 * 1024 * 1024; // ~50 MB of UTF-16 strings
const MAX_RUNNING = 2;
const MAX_WAITING = 16;
/** Least recently used first (a Map keeps insertion order; a hit moves its entry to the end). */
const cache = new Map<string, string | null>();
let cached = 0;
const inFlight = new Map<string, Promise<string | null>>();
let running = 0;
const waiting: (() => void)[] = [];

function remember(key: string, html: string | null) {
  const size = html?.length ?? 0;
  if (size > CACHE_CHARS / 4) return;
  cache.set(key, html);
  cached += size;
  for (const [k, v] of cache) {
    if (cached <= CACHE_CHARS) break;
    cache.delete(k);
    cached -= v?.length ?? 0;
  }
}

async function slot(): Promise<() => void> {
  if (running >= MAX_RUNNING) {
    if (waiting.length >= MAX_WAITING) throw new AppError("unavailable", "Many previews are being prepared right now. Try again in a moment.");
    await new Promise<void>((resolve) => waiting.push(resolve));
  }
  running++;
  return () => { running--; waiting.shift()?.(); };
}

/** The document's preview HTML (null: it can't be read), converted at most once per stored file and language. */
export async function officePreview(blobKey: string, filename: string, lang: string): Promise<string | null> {
  // The file name only shows as the page's <title>, which the frame doesn't display; the stored file decides.
  const key = `${lang}\n${blobKey}`;
  if (cache.has(key)) {
    const hit = cache.get(key)!;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const pending = inFlight.get(key);
  if (pending) return pending;
  const job = (async () => {
    const release = await slot();
    try {
      const data = await blobStore().get(blobKey);
      await new Promise((r) => setImmediate(r)); // let waiting requests run between conversions
      const html = officePreviewHtml(data, filename, lang);
      remember(key, html);
      return html;
    } finally {
      release();
    }
  })();
  inFlight.set(key, job);
  try { return await job; } finally { inFlight.delete(key); }
}

/** lang: the reader's interface language (the viewer sends it), for the labels in document previews. */
export async function attachmentPreview(att: Att, opts: { lang?: string | null } = {}): Promise<NextResponse> {
  const p = previewOf(att.contentType, att.filename);
  if (!p) throw new AppError("invalid_input", "This type of file can't be previewed. Download it instead.");
  const name = `filename*=UTF-8''${encodeURIComponent(att.filename)}`;
  const common = { "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600", "Cross-Origin-Resource-Policy": "same-origin" };
  if (p.kind === "document") {
    const html = await officePreview(att.blobKey, att.filename, isLang(opts.lang) ? opts.lang : "en");
    if (html === null) throw new AppError("invalid_input", "This document couldn't be read for a preview (it may be password-protected or damaged). Download it instead.");
    return new NextResponse(html, { headers: { ...common, "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `inline; ${name}`, "Content-Security-Policy": "default-src 'none'; sandbox", "X-Preview-Kind": "document", "X-Preview-Truncated": "0" } });
  }
  const data = await blobStore().get(att.blobKey);
  if (p.kind === "image") {
    return new NextResponse(new Uint8Array(data), { headers: { ...common, "Content-Type": p.mime, "Content-Disposition": `inline; ${name}`, "Content-Security-Policy": "default-src 'none'; sandbox" } });
  }
  if (p.kind === "pdf") {
    return new NextResponse(new Uint8Array(data), { headers: { ...common, "Content-Type": "application/pdf", "Content-Disposition": `inline; ${name}`, "Content-Security-Policy": "default-src 'none'; object-src 'self'; frame-ancestors 'self'" } });
  }
  const truncated = data.length > TEXT_PREVIEW_BYTES;
  const text = decodeText(new Uint8Array(truncated ? data.subarray(0, TEXT_PREVIEW_BYTES) : data), truncated);
  return new NextResponse(text, { headers: {
    ...common, "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `inline; ${name}`, "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Preview-Kind": p.kind, "X-Preview-Truncated": truncated ? "1" : "0",
  } });
}
