"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useDialogFocus } from "./ui";
import { ChevronLeft, ChevronRight, Download, ExternalLink, FileText, Table2, X } from "lucide-react";
import { previewOf } from "../../lib/attachment-preview";
import { looksNumeric, parseDelimited, tableDelimiter } from "../../lib/delimited";
import { formatSize, type Attachment } from "./types";
import { t, useLanguage } from "../i18n";
import { errText } from "../apps/dialogs";

const I = { size: 18, strokeWidth: 1.6 } as const;

/** Put in front of a previewed HTML attachment: nothing remote may load (no tracking pixels, no scripts). */
const HTML_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:">`;
/**
 * The page with HTML_CSP first: right after a leading <!doctype> (so the page keeps standards mode; the meta then
 * opens the head before anything else), else at the very start. Never later, where it could come after content.
 */
function withCsp(html: string): string {
  const doctype = /^\uFEFF?(?:\s*<!--[\s\S]*?-->)*\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? `${doctype[0]}${HTML_CSP}${html.slice(doctype[0].length)}` : HTML_CSP + html;
}

export const canPreview = (a: Attachment) => a.scanStatus !== "infected" && previewOf(a.contentType, a.filename) !== null;

/** Rows and columns shown in the table view; larger files say so and offer the download. */
const TABLE_ROWS = 5000;
const TABLE_COLS = 200;
/** Wider than this, a file shows as text (a table would be unusable). */
const MAX_TABLE_COLS = 1000;

/** Keys a table, text area or form field uses itself (arrows scroll or move the caret there). */
const OWN_KEYS = ".att-table-wrap, pre, input, textarea, select, [contenteditable]:not([contenteditable='false'])";

type Loaded = { state: "loading" } | { state: "error"; message: string } | { state: "text"; text: string; truncated: boolean };

type ViewerProps = { mailboxId: string; base?: string; attachments: Attachment[]; start: number; onClose: () => void; actions?: (a: Attachment) => React.ReactNode };

/**
 * Full-window preview of a message's attachments, with previous / next between them.
 * The file shown is followed by its id, so a list that changes meanwhile (the attachments browser loading more or
 * searching) keeps it; when it is no longer in the list, the viewer closes.
 * actions: more buttons for the file shown (the attachments browser's "Open message").
 */
export function AttachmentViewer(props: ViewerProps) {
  const { attachments, start, onClose } = props;
  const [id, setId] = useState(() => attachments[Math.max(0, Math.min(start, attachments.length - 1))]?.id ?? null);
  const i = attachments.findIndex((x) => x.id === id);
  const gone = i < 0;
  useEffect(() => { if (gone) onClose(); }, [gone, onClose]);
  return gone ? null : <Viewer {...props} i={i} show={setId} />;
}

function Viewer({ mailboxId, base, attachments, onClose, actions, i, show }: ViewerProps & { i: number; show: (id: string) => void }) {
  const n = attachments.length;
  const a = attachments[i]!;
  const p = previewOf(a.contentType, a.filename);
  const url = `${base ?? `/api/mailboxes/${mailboxId}/attachments`}/${a.id}`;
  const go = (d: number) => show(attachments[(i + d + n) % n]!.id);
  const lang = useLanguage();
  const [result, setResult] = useState<(Loaded & { url: string }) | null>(null);
  // A result belongs to one file: while the next one loads, show "Loading" rather than the previous text.
  const loaded: Loaded = result?.url === url ? result : { state: "loading" };

  // Focus moves into the viewer and back when it closes; Esc closes it; Tab stays inside.
  const box = useRef<HTMLDivElement>(null);
  const trap = useDialogFocus(box, onClose);
  // ← and → move between files, unless the key belongs to something else: a shortcut with a modifier, or the table,
  // text or a field being scrolled or typed in.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (n < 2 || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(OWN_KEYS) || (target instanceof HTMLElement && target.isContentEditable)) return;
      show(attachments[(i + (e.key === "ArrowLeft" ? -1 : 1) + n) % n]!.id);
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [n, i, attachments, show]);

  const textual = p?.kind === "text" || p?.kind === "html" || p?.kind === "document";
  useEffect(() => {
    if (!textual) return;
    let live = true;
    // Documents get the reader's language for the labels the server adds ("Slide 2 of 5").
    fetch(`${url}?preview=1${p?.kind === "document" ? `&lang=${encodeURIComponent(lang)}` : ""}`, { credentials: "same-origin" }).then(async (r) => {
      if (!r.ok) {
        const body = await r.json().catch(() => null) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? t("Couldn't load the preview ({status})", { status: r.status }));
      }
      const text = await r.text();
      if (live) setResult({ url, state: "text", text, truncated: r.headers.get("X-Preview-Truncated") === "1" });
    }).catch((e: unknown) => { if (live) setResult({ url, state: "error", message: errText(e) }); });
    return () => { live = false; };
  }, [url, textual, p?.kind, lang]);

  // CSV and TSV files show as a table (the first row as column headings), or as plain text when chosen.
  const [textFor, setTextFor] = useState<string | null>(null); // the file shown as text; any other opens as a table
  const asText = textFor === url;
  const text = loaded.state === "text" && p?.kind === "text" ? loaded.text : null;
  const truncated = loaded.state === "text" && loaded.truncated;
  const delimiter = text !== null ? tableDelimiter(a.contentType, a.filename, text) : null;
  const rows = useMemo(() => (delimiter && text !== null ? parseDelimited(text, delimiter, truncated) : null), [delimiter, text, truncated]);
  const widest = useMemo(() => { let w = 0; for (const r of rows ?? []) if (r.length > w) w = r.length; return w; }, [rows]);
  const tooWide = widest > MAX_TABLE_COLS;
  const table = rows && rows.length > 0 && !asText && !tooWide ? rows : null;

  const download = <a className="btn" href={`${url}?download=1`}><Download {...I} />{t("Download")}</a>;
  let body: React.ReactNode;
  if (!p) body = <div className="att-viewer-empty">{t("There's no preview for this type of file.")}{download}</div>;
  // eslint-disable-next-line @next/next/no-img-element -- the attachment itself, served by the API; nothing to optimize
  else if (p.kind === "image") body = <img key={a.id} className="att-viewer-img" src={`${url}?preview=1`} alt={a.filename} />;
  // No sandbox attribute: browsers won't show a PDF in a sandboxed frame. The server's CSP allows only the PDF itself.
  else if (p.kind === "pdf") body = <iframe key={a.id} className="att-viewer-frame" src={`${url}?preview=1`} title={a.filename} />;
  else if (loaded.state === "loading") body = <div className="att-viewer-empty muted">{t("Loading…")}</div>;
  else if (loaded.state === "error") body = <div className="att-viewer-empty">{loaded.message}{download}</div>;
  else body = (
    <div className={`att-viewer-doc${table ? " wide" : ""}`}>
      {loaded.truncated && <div className="att-viewer-note">{t("Showing the first 1 MB. Download the file to see all of it.")}</div>}
      {tooWide && <div className="att-viewer-note">{t("This file has too many columns for a table, so it shows as text.")}</div>}
      {p.kind === "html" || p.kind === "document"
        // sandbox="": no scripts, forms, popups or same-origin access.
        ? <iframe key={a.id} className="att-viewer-frame att-viewer-html" sandbox="" srcDoc={withCsp(loaded.text)} title={a.filename} />
        : table ? <DataTable rows={table} widest={widest} />
        : <pre className="att-viewer-text">{loaded.text}</pre>}
    </div>
  );

  return (
    <div ref={box} className="att-viewer" role="dialog" aria-modal="true" aria-label={t("Preview of {name}", { name: a.filename })} tabIndex={-1} onKeyDown={trap}>
      <div className="att-viewer-bar">
        <div className="att-viewer-title"><strong title={a.filename}>{a.filename}</strong><span>{formatSize(a.sizeBytes)}{n > 1 ? ` · ${t("{i} of {n}", { i: i + 1, n })}` : ""}</span></div>
        {n > 1 && <button className="icon-btn" title={t("Previous (←)")} aria-label={t("Previous (←)")} onClick={() => go(-1)}><ChevronLeft {...I} /></button>}
        {n > 1 && <button className="icon-btn" title={t("Next (→)")} aria-label={t("Next (→)")} onClick={() => go(1)}><ChevronRight {...I} /></button>}
        {rows && rows.length > 0 && !tooWide && (
          <button className="icon-btn" title={asText ? t("Show as a table") : t("Show as text")} aria-label={asText ? t("Show as a table") : t("Show as text")} aria-pressed={!asText} onClick={() => setTextFor(asText ? null : url)}>
            {asText ? <Table2 {...I} /> : <FileText {...I} />}
          </button>
        )}
        {p?.kind === "pdf" && <a className="icon-btn" title={t("Open in a new tab")} aria-label={t("Open in a new tab")} href={`${url}?preview=1`} target="_blank" rel="noopener noreferrer"><ExternalLink {...I} /></a>}
        {actions?.(a)}
        <a className="icon-btn" title={t("Download")} aria-label={t("Download")} href={`${url}?download=1`}><Download {...I} /></a>
        <button className="icon-btn" title={t("Close (Esc)")} aria-label={t("Close (Esc)")} onClick={onClose}><X {...I} /></button>
      </div>
      <div className="att-viewer-body" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>{body}</div>
    </div>
  );
}

/** A CSV/TSV file as a spreadsheet-like table: row numbers, the first row as sticky column headings, numbers right-aligned. */
function DataTable({ rows, widest }: { rows: string[][]; widest: number }) {
  const [head, ...body] = rows;
  const cols = Math.min(widest, TABLE_COLS);
  const shown = body.slice(0, TABLE_ROWS);
  const cell = (r: string[], c: number) => r[c] ?? "";
  // A column is numeric when its filled cells all look like numbers: then it is right-aligned, heading included.
  const numeric = Array.from({ length: cols }, (_, c) => {
    const filled = shown.map((r) => cell(r, c)).filter((v) => v.trim());
    return filled.length > 0 && filled.every(looksNumeric);
  });
  return (
    <>
      <div className="att-table-meta">
        {body.length === 1 ? t("1 row") : t("{n} rows", { n: body.length.toLocaleString() })}
        {" · "}{widest === 1 ? t("1 column") : t("{n} columns", { n: widest.toLocaleString() })}
        {widest > TABLE_COLS && <> · {t("Showing the first {n} columns.", { n: TABLE_COLS })}</>}
        {body.length > TABLE_ROWS && <> · {t("Showing the first {n} rows. Download the file to see all of them.", { n: TABLE_ROWS.toLocaleString() })}</>}
      </div>
      <div className="att-table-wrap" tabIndex={0} role="region" aria-label={t("Table")}>
        <table className="att-table">
          <thead>
            <tr>
              <th className="rownum" aria-hidden="true" />
              {Array.from({ length: cols }, (_, c) => <th key={c} scope="col" className={numeric[c] ? "num" : undefined}>{cell(head!, c)}</th>)}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={i}>
                <th className="rownum" scope="row">{i + 1}</th>
                {Array.from({ length: cols }, (_, c) => <td key={c} className={numeric[c] ? "num" : undefined} title={cell(r, c).length > 40 ? cell(r, c) : undefined}>{cell(r, c)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
