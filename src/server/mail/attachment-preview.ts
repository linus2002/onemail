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
 * - HTML and text come back as UTF-8 text/plain, at most TEXT_PREVIEW_BYTES; the
 *   browser shows HTML in a frame sandboxed without scripts or same-origin access.
 */
import { NextResponse } from "next/server";
import { AppError } from "../platform/errors";
import { blobStore } from "../platform/storage";
import { decodeText, previewOf, TEXT_PREVIEW_BYTES } from "../../lib/attachment-preview";
import { officePreviewHtml } from "./office-preview";

type Att = { filename: string; contentType: string; blobKey: string };

export async function attachmentPreview(att: Att): Promise<NextResponse> {
  const p = previewOf(att.contentType, att.filename);
  if (!p) throw new AppError("invalid_input", "This type of file can't be previewed. Download it instead.");
  const data = await blobStore().get(att.blobKey);
  const name = `filename*=UTF-8''${encodeURIComponent(att.filename)}`;
  const common = { "X-Content-Type-Options": "nosniff", "Cache-Control": "private, max-age=3600", "Cross-Origin-Resource-Policy": "same-origin" };
  if (p.kind === "image") {
    return new NextResponse(new Uint8Array(data), { headers: { ...common, "Content-Type": p.mime, "Content-Disposition": `inline; ${name}`, "Content-Security-Policy": "default-src 'none'; sandbox" } });
  }
  if (p.kind === "pdf") {
    return new NextResponse(new Uint8Array(data), { headers: { ...common, "Content-Type": "application/pdf", "Content-Disposition": `inline; ${name}`, "Content-Security-Policy": "default-src 'none'; object-src 'self'; frame-ancestors 'self'" } });
  }
  if (p.kind === "document") {
    const html = officePreviewHtml(data, att.filename);
    if (html === null) throw new AppError("invalid_input", "This document couldn't be read for a preview (it may be password-protected or damaged). Download it instead.");
    return new NextResponse(html, { headers: { ...common, "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `inline; ${name}`, "Content-Security-Policy": "default-src 'none'; sandbox", "X-Preview-Kind": "document", "X-Preview-Truncated": "0" } });
  }
  const truncated = data.length > TEXT_PREVIEW_BYTES;
  const text = decodeText(new Uint8Array(truncated ? data.subarray(0, TEXT_PREVIEW_BYTES) : data), truncated);
  return new NextResponse(text, { headers: {
    ...common, "Content-Type": "text/plain; charset=utf-8", "Content-Disposition": `inline; ${name}`, "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Preview-Kind": p.kind, "X-Preview-Truncated": truncated ? "1" : "0",
  } });
}
