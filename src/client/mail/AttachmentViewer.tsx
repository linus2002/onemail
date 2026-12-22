"use client";
import { useEffect, useRef, useState } from "react";
import { useDialogFocus } from "./ui";
import { ChevronLeft, ChevronRight, Download, ExternalLink, X } from "lucide-react";
import { previewOf } from "../../lib/attachment-preview";
import { formatSize, type Attachment } from "./types";
import { t } from "../i18n";
import { errText } from "../apps/dialogs";

const I = { size: 18, strokeWidth: 1.6 } as const;

/** Put in front of a previewed HTML attachment: nothing remote may load (no tracking pixels, no scripts). */
const HTML_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">`;

export const canPreview = (a: Attachment) => a.scanStatus !== "infected" && previewOf(a.contentType, a.filename) !== null;

type Loaded = { state: "loading" } | { state: "error"; message: string } | { state: "text"; text: string; truncated: boolean };

/** Full-window preview of a message's attachments, with previous / next between them. */
/** actions: more buttons for the file shown (the attachments browser's "Open message"). */
export function AttachmentViewer({ mailboxId, base, attachments, start, onClose, actions }: { mailboxId: string; base?: string; attachments: Attachment[]; start: number; onClose: () => void; actions?: (a: Attachment) => React.ReactNode }) {
  const n = attachments.length;
  const [i, setI] = useState(Math.min(start, n - 1));
  const a = attachments[i]!;
  const p = previewOf(a.contentType, a.filename);
  const url = `${base ?? `/api/mailboxes/${mailboxId}/attachments`}/${a.id}`;
  const go = (d: number) => setI((x) => (x + d + n) % n);
  const [result, setResult] = useState<(Loaded & { url: string }) | null>(null);
  // A result belongs to one file: while the next one loads, show "Loading" rather than the previous text.
  const loaded: Loaded = result?.url === url ? result : { state: "loading" };

  // Focus moves into the viewer and back when it closes; Esc closes it; Tab stays inside.
  const box = useRef<HTMLDivElement>(null);
  const trap = useDialogFocus(box, onClose);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (n > 1 && e.key === "ArrowLeft") setI((x) => (x - 1 + n) % n);
      else if (n > 1 && e.key === "ArrowRight") setI((x) => (x + 1) % n);
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose, n]);

  const textual = p?.kind === "text" || p?.kind === "html" || p?.kind === "document";
  useEffect(() => {
    if (!textual) return;
    let live = true;
    fetch(`${url}?preview=1`, { credentials: "same-origin" }).then(async (r) => {
      if (!r.ok) {
        const body = await r.json().catch(() => null) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? t("Couldn't load the preview ({status})", { status: r.status }));
      }
      const text = await r.text();
      if (live) setResult({ url, state: "text", text, truncated: r.headers.get("X-Preview-Truncated") === "1" });
    }).catch((e: unknown) => { if (live) setResult({ url, state: "error", message: errText(e) }); });
    return () => { live = false; };
  }, [url, textual]);

  const download = <a className="btn" href={`${url}?download=1`}><Download {...I} />{t("Download")}</a>;
  let body: React.ReactNode;
  if (!p) body = <div className="att-viewer-empty">{t("There's no preview for this type of file.")}{download}</div>;
  else if (p.kind === "image") body = <img key={a.id} className="att-viewer-img" src={`${url}?preview=1`} alt={a.filename} />;
  // No sandbox attribute: browsers won't show a PDF in a sandboxed frame. The server's CSP allows only the PDF itself.
  else if (p.kind === "pdf") body = <iframe key={a.id} className="att-viewer-frame" src={`${url}?preview=1`} title={a.filename} />;
  else if (loaded.state === "loading") body = <div className="att-viewer-empty muted">{t("Loading…")}</div>;
  else if (loaded.state === "error") body = <div className="att-viewer-empty">{loaded.message}{download}</div>;
  else body = (
    <div className="att-viewer-doc">
      {loaded.truncated && <div className="att-viewer-note">{t("Showing the first 1 MB. Download the file to see all of it.")}</div>}
      {p.kind === "html" || p.kind === "document"
        // sandbox="": no scripts, forms, popups or same-origin access.
        ? <iframe key={a.id} className="att-viewer-frame att-viewer-html" sandbox="" srcDoc={HTML_CSP + loaded.text} title={a.filename} />
        : <pre className="att-viewer-text">{loaded.text}</pre>}
    </div>
  );

  return (
    <div ref={box} className="att-viewer" role="dialog" aria-modal="true" aria-label={t("Preview of {name}", { name: a.filename })} tabIndex={-1} onKeyDown={trap}>
      <div className="att-viewer-bar">
        <div className="att-viewer-title"><strong title={a.filename}>{a.filename}</strong><span>{formatSize(a.sizeBytes)}{n > 1 ? ` · ${t("{i} of {n}", { i: i + 1, n })}` : ""}</span></div>
        {n > 1 && <button className="icon-btn" title={t("Previous (←)")} aria-label={t("Previous (←)")} onClick={() => go(-1)}><ChevronLeft {...I} /></button>}
        {n > 1 && <button className="icon-btn" title={t("Next (→)")} aria-label={t("Next (→)")} onClick={() => go(1)}><ChevronRight {...I} /></button>}
        {p?.kind === "pdf" && <a className="icon-btn" title={t("Open in a new tab")} aria-label={t("Open in a new tab")} href={`${url}?preview=1`} target="_blank" rel="noopener noreferrer"><ExternalLink {...I} /></a>}
        {actions?.(a)}
        <a className="icon-btn" title={t("Download")} aria-label={t("Download")} href={`${url}?download=1`}><Download {...I} /></a>
        <button className="icon-btn" title={t("Close (Esc)")} aria-label={t("Close (Esc)")} onClick={onClose}><X {...I} /></button>
      </div>
      <div className="att-viewer-body" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>{body}</div>
    </div>
  );
}
