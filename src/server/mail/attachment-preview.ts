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
 *   The result is kept in a small cache (by stored file and language, without the file's name), and only a few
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
import { officePreviewPage, withTitle } from "./office-preview";

type Att = { filename: string; contentType: string; blobKey: string };

// ---------------------------------------------------------------- Office conversions: cache and limits
const CACHE_CHARS = 25 * 1024 * 1024; // ~50 MB of UTF-16 strings
/** Entries kept at most, whatever their size; each also counts ENTRY_CHARS towards CACHE_CHARS. */
const CACHE_ENTRIES = 500;
const ENTRY_CHARS = 256;
/** A file that couldn't be read is tried again after this long. */
const FAILED_TTL_MS = 10 * 60_000;
const MAX_RUNNING = 2;
const MAX_WAITING = 16;
type Entry = { html: string | null; at: number };
/**
 * Converted pages by stored file and language, least recently used first (a Map keeps insertion order; a hit moves
 * its entry to the end). The page has no <title>: the file's name is added per request (withTitle), since the same
 * stored file can be shared by people who don't know each other's names for it.
 */
const cache = new Map<string, Entry>();
let cached = 0;
const inFlight = new Map<string, Promise<string | null>>();
let running = 0;
const waiting: (() => void)[] = [];
const cost = (e: Entry) => (e.html?.length ?? 0) + ENTRY_CHARS;

type Converter = (data: Buffer, lang: string) => string | null | Promise<string | null>;
let convert: Converter = officePreviewPage;
const testsOnly = (what: string) => {
  if (process.env.NODE_ENV !== "test" && !process.env.VITEST) throw new Error(`${what} is only for the automated tests`);
};
/** Tests only (throws elsewhere): replaces the converter (none: the real one) and empties the cache. */
export function setOfficeConverterForTests(fn?: Converter) {
  testsOnly("setOfficeConverterForTests");
  convert = fn ?? officePreviewPage;
  cache.clear();
  cached = 0;
}
/** Tests only (throws elsewhere): the cache's and limiter's state. */
export const officePreviewState = () => {
  testsOnly("officePreviewState");
  return { entries: cache.size, chars: cached, running, waiting: waiting.length };
};

function forget(key: string) {
  const e = cache.get(key);
  if (!e) return;
  cache.delete(key);
  cached -= cost(e);
}

function remember(key: string, html: string | null) {
  const e: Entry = { html, at: Date.now() };
  if (cost(e) > CACHE_CHARS / 4) return;
  forget(key);
  cache.set(key, e);
  cached += cost(e);
  for (const k of cache.keys()) {
    if (cached <= CACHE_CHARS && cache.size <= CACHE_ENTRIES) break;
    forget(k);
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
  const html = await officePreviewUntitled(blobKey, lang);
  return html === null ? null : withTitle(html, filename);
}

async function officePreviewUntitled(blobKey: string, lang: string): Promise<string | null> {
  const key = `${lang}\n${blobKey}`;
  const hit = cache.get(key);
  if (hit && (hit.html !== null || Date.now() - hit.at < FAILED_TTL_MS)) {
    cache.delete(key);
    cache.set(key, hit);
    return hit.html;
  }
  if (hit) forget(key);
  const pending = inFlight.get(key);
  if (pending) return pending;
  const job = (async () => {
    const release = await slot();
    try {
      const data = await blobStore().get(blobKey);
      await new Promise((r) => setImmediate(r)); // let waiting requests run between conversions
      // A conversion that throws counts as unreadable too, and is remembered like one (FAILED_TTL_MS): a broken
      // file isn't converted again on every request.
      let html: string | null;
      try { html = await convert(data, lang); } catch (err) {
        console.warn(`[preview] converting a document failed: ${(err as Error).message}`);
        html = null;
      }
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
