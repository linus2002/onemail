"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Download, File, FileArchive, FileImage, FileSpreadsheet, FileText, LayoutGrid, List, Mails, OctagonAlert, Presentation, Search } from "lucide-react";
import { api } from "../api";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";
import { fmt } from "../time";
import { AttachmentViewer, canPreview } from "./AttachmentViewer";
import { formatSize, type Attachment } from "./types";
import { EmptyState, LoadingBar, LoadingMail } from "./ui";
import type { FileKind } from "../../lib/file-kinds";
import { previewOf } from "../../lib/attachment-preview";

/** One file, as the server lists it (server: mail/attachment-files.ts). */
type FileRow = {
  id: string; filename: string; contentType: string; sizeBytes: number; kind: FileKind; scanStatus: string;
  messageId: string; conversationId: string | null; folderId: string; subject: string; fromAddress: string | null; fromName: string | null; receivedAt: string;
};
type Sort = "date_desc" | "date_asc" | "size_desc" | "size_asc" | "name_asc" | "name_desc";

const KINDS: [FileKind | null, string][] = [
  [null, "All files"], ["image", "Images"], ["document", "Documents"], ["pdf", "PDFs"], ["spreadsheet", "Spreadsheets"],
  ["presentation", "Presentations"], ["archive", "Archives"], ["other", "Other"],
];
const SORTS: [Sort, string][] = [
  ["date_desc", "Newest first"], ["date_asc", "Oldest first"], ["size_desc", "Largest first"], ["size_asc", "Smallest first"],
  ["name_asc", "Name (A to Z)"], ["name_desc", "Name (Z to A)"],
];
const KIND_ICON: Record<FileKind, { Icon: typeof File; color: string }> = {
  image: { Icon: FileImage, color: "#8b5cf6" }, pdf: { Icon: FileText, color: "#e5484d" }, document: { Icon: FileText, color: "#2f6fdf" },
  spreadsheet: { Icon: FileSpreadsheet, color: "#1f9d55" }, presentation: { Icon: Presentation, color: "#e8711a" },
  archive: { Icon: FileArchive, color: "#b7791f" }, other: { Icon: File, color: "#64748b" },
};
const LAYOUT_KEY = "rm.files.layout";

const asAttachment = (f: FileRow): Attachment => ({ id: f.id, filename: f.filename, contentType: f.contentType, sizeBytes: f.sizeBytes, contentId: null, isInline: false, scanStatus: f.scanStatus as Attachment["scanStatus"] });

function KindIcon({ kind, size = 18 }: { kind: FileKind; size?: number }) {
  const { Icon, color } = KIND_ICON[kind] ?? KIND_ICON.other;
  return <Icon size={size} strokeWidth={1.6} style={{ color, flex: "none" }} aria-hidden />;
}

/**
 * The attachments browser: every file in the mailbox (not messages), newest first. Filter by type, search by file
 * name or sender, sort, grid (image thumbnails) or list; a file opens in the reader's preview, with Open message
 * and Download. Spam and Trash are left out unless asked for; infected files are shown blocked.
 */
export function AttachmentBrowser({ mailboxId, onOpenMessage, onShowMessages }: { mailboxId: string; onOpenMessage: (messageId: string) => void; onShowMessages: () => void }) {
  const [kind, setKind] = useState<FileKind | null>(null);
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [sort, setSort] = useState<Sort>("date_desc");
  const [all, setAll] = useState(false);
  // Rendered in the browser only (the mail app shows once signed in), so the saved layout can be read straight away.
  const [layout, setLayout] = useState<"grid" | "list">(() => { try { return localStorage.getItem(LAYOUT_KEY) === "list" ? "list" : "grid"; } catch { return "grid"; } });
  const pickLayout = (l: "grid" | "list") => { setLayout(l); try { localStorage.setItem(LAYOUT_KEY, l); } catch { /* storage unavailable */ } };
  /** The file open in the viewer, by id (the list may change meanwhile: search, loading more). */
  const [viewing, setViewing] = useState<string | null>(null);
  // The list shown, for the filters it was loaded with (key): while another filter's first page loads, the old
  // list stays with the loading bar over it.
  // moreError: the next page didn't load (the list so far stays, with the error and Retry at its end).
  type Page = { key: string; items: FileRow[]; cursor: string | null; error: string | null; moreError?: string | null };
  const [page, setPage] = useState<Page | null>(null);
  const [more, setMore] = useState(false);
  const [retry, setRetry] = useState(0);
  const key = JSON.stringify([mailboxId, kind, q, sort, all, retry]);

  // Typing searches after a short pause.
  useEffect(() => { const h = setTimeout(() => setQ(typed.trim()), 300); return () => clearTimeout(h); }, [typed]);

  const url = useCallback((after: string | null) => {
    const p = new URLSearchParams({ sort, limit: "60" });
    if (kind) p.set("kind", kind);
    if (q) p.set("q", q);
    if (all) p.set("all", "true");
    if (after) p.set("cursor", after);
    return `mailboxes/${mailboxId}/attachment-files?${p}`;
  }, [mailboxId, kind, q, sort, all]);
  useEffect(() => {
    let live = true;
    api<{ items: FileRow[]; nextCursor: string | null }>(url(null)).then(
      (r) => { if (live) setPage({ key, items: r.items, cursor: r.nextCursor, error: null }); },
      (e: unknown) => { if (live) setPage({ key, items: [], cursor: null, error: errText(e) }); },
    );
    return () => { live = false; };
  }, [url, key]);
  const current = page?.key === key;
  const items = useMemo(() => page?.items ?? [], [page]);
  const cursor = current ? page.cursor : null;
  const error = current ? page.error : null;
  const moreError = current ? page.moreError ?? null : null;
  const loading = !current || more;
  const loadMore = useCallback(async () => {
    if (!cursor || more) return;
    setMore(true);
    try {
      const r = await api<{ items: FileRow[]; nextCursor: string | null }>(url(cursor));
      setPage((p) => {
        if (!p || p.key !== key) return p;
        const have = new Set(p.items.map((c) => c.id));
        return { ...p, items: [...p.items, ...r.items.filter((i) => !have.has(i.id))], cursor: r.nextCursor, moreError: null };
      });
    } catch (e) {
      setPage((p) => (p && p.key === key ? { ...p, moreError: errText(e) } : p));
    } finally { setMore(false); }
  }, [cursor, more, url, key]);

  // The next page loads when the end of the list scrolls into view.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !cursor || loading || moreError) return;
    const io = new IntersectionObserver((e) => { if (e.some((x) => x.isIntersecting)) void loadMore(); }, { rootMargin: "300px" });
    io.observe(el);
    return () => io.disconnect();
  }, [cursor, loading, loadMore, moreError]);

  const base = `/api/mailboxes/${mailboxId}/attachments`;
  const previewable = useMemo(() => items.filter((f) => canPreview(asAttachment(f))), [items]);
  const viewerFiles = useMemo(() => previewable.map(asAttachment), [previewable]);
  const closeViewer = useCallback(() => setViewing(null), []);
  // A search or filter that leaves nothing to preview takes the viewer away without it closing itself: forget the file
  // too, or it would open again when the list comes back.
  if (viewing !== null && previewable.length === 0) setViewing(null);
  const open = (f: FileRow) => {
    if (previewable.some((x) => x.id === f.id)) setViewing(f.id);
    else onOpenMessage(f.messageId);
  };
  const sender = (f: FileRow) => f.fromName || f.fromAddress || t("(unknown sender)");
  const blocked = (f: FileRow) => f.scanStatus === "infected";
  const actions = (f: FileRow) => (
    <>
      <button type="button" className="icon-btn sm" title={t("Open message")} aria-label={t("Open message")} onClick={(e) => { e.stopPropagation(); onOpenMessage(f.messageId); }}><Mails size={15} strokeWidth={1.6} /></button>
      {!blocked(f) && <a className="icon-btn sm" title={t("Download")} aria-label={t("Download")} href={`${base}/${f.id}?download=1`} download={f.filename} onClick={(e) => e.stopPropagation()}><Download size={15} strokeWidth={1.6} /></a>}
    </>
  );

  return (
    <div className="files-browser">
      <div className="files-head">
        <h2 className="files-title">{t("Attachments")}</h2>
        <button type="button" className="btn btn-ghost" onClick={onShowMessages}>{t("Show messages with attachments")}</button>
        <span className="tb-spacer" />
        <label className="files-search">
          <Search size={15} aria-hidden />
          <input className="input" type="search" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={t("Search by file name or sender")} aria-label={t("Search by file name or sender")} />
        </label>
        <select className="input files-sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label={t("Sort")}>
          {SORTS.map(([v, l]) => <option key={v} value={v}>{t(l)}</option>)}
        </select>
        <div className="seg" role="group" aria-label={t("Layout")}>
          <button type="button" className={layout === "grid" ? "on" : ""} aria-pressed={layout === "grid"} title={t("Grid")} aria-label={t("Grid")} onClick={() => pickLayout("grid")}><LayoutGrid size={15} /></button>
          <button type="button" className={layout === "list" ? "on" : ""} aria-pressed={layout === "list"} title={t("List")} aria-label={t("List")} onClick={() => pickLayout("list")}><List size={15} /></button>
        </div>
      </div>
      <div className="files-filters" role="group" aria-label={t("Type of file")}>
        {KINDS.map(([k, l]) => (
          <button key={l} type="button" className={`files-chip${kind === k ? " on" : ""}`} aria-pressed={kind === k} onClick={() => setKind(k)}>{t(l)}</button>
        ))}
        <span className="tb-spacer" />
        <label className="row files-all" style={{ gap: 6 }}>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />{t("Include Spam and Trash")}
        </label>
      </div>
      <LoadingBar active={loading && items.length > 0} />
      <div className="files-body">
        {error && items.length === 0 ? <div className="banner error" role="alert">{error} <button type="button" className="link-btn" onClick={() => setRetry((n) => n + 1)}>{t("Retry")}</button></div>
          : loading && items.length === 0 ? <LoadingMail compact text={t("Loading attachments…")} />
          : items.length === 0 ? <EmptyState kind={q || kind ? "search" : "inbox"} text={q || kind ? t("No attachments match.") : t("No attachments in this mailbox.")} />
          : layout === "grid" ? (
            <div className="files-grid">
              {items.map((f) => (
                <div key={f.id} className={`files-card${blocked(f) ? " infected" : ""}`}>
                  <button type="button" className="files-thumb" onClick={() => open(f)} disabled={blocked(f)} title={f.filename}
                    aria-label={canPreview(asAttachment(f)) ? t("Preview of {name}", { name: f.filename }) : t("Open the message with {name}", { name: f.filename })}>
                    {blocked(f) ? <OctagonAlert size={30} strokeWidth={1.5} aria-hidden />
                      // eslint-disable-next-line @next/next/no-img-element -- the attachment itself, served by the API; nothing to optimize
                      : previewOf(f.contentType, f.filename)?.kind === "image" ? <img src={`${base}/${f.id}?preview=1`} alt="" loading="lazy" />
                      : <KindIcon kind={f.kind} size={34} />}
                  </button>
                  <div className="files-card-info">
                    <div className="files-name" title={f.filename}><KindIcon kind={f.kind} size={14} /><span>{f.filename}</span></div>
                    <div className="files-meta">{blocked(f) ? <span className="files-blocked">{t("Virus detected")}</span> : <>{formatSize(f.sizeBytes)} · {fmt(f.receivedAt, "date")}</>}</div>
                    <div className="files-meta" title={`${f.subject} — ${f.fromAddress ?? ""}`}>{sender(f)}</div>
                  </div>
                  <div className="files-card-actions">{actions(f)}</div>
                </div>
              ))}
            </div>
          ) : (
            <table className="files-table">
              <thead>
                <tr>
                  <th scope="col">{t("Name")}</th>
                  <th scope="col">{t("From")}</th>
                  <th scope="col">{t("Subject")}</th>
                  <th scope="col">{t("Date")}</th>
                  <th scope="col" className="num">{t("Size")}</th>
                  <th scope="col"><span className="sr-only">{t("Actions")}</span></th>
                </tr>
              </thead>
              <tbody>
                {items.map((f) => (
                  <tr key={f.id} className={blocked(f) ? "infected" : undefined}>
                    <td>
                      <button type="button" className="files-row-name" onClick={() => open(f)} disabled={blocked(f)} title={f.filename}>
                        {blocked(f) ? <OctagonAlert size={16} strokeWidth={1.6} aria-hidden /> : <KindIcon kind={f.kind} size={16} />}<span>{f.filename}</span>
                      </button>
                      {blocked(f) && <span className="files-blocked">{t("Virus detected")}</span>}
                    </td>
                    <td title={f.fromAddress ?? ""}>{sender(f)}</td>
                    <td className="muted">{f.subject || t("(no subject)")}</td>
                    <td className="muted">{fmt(f.receivedAt, "date")}</td>
                    <td className="num muted">{formatSize(f.sizeBytes)}</td>
                    <td className="files-row-actions">{actions(f)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        {cursor && items.length > 0 && (
          <div ref={sentinel} className="files-more">
            {loading ? <span className="muted">{t("Loading…")}</span>
              : moreError ? <div className="banner error" role="alert">{t("More attachments couldn't be loaded: {error}", { error: moreError })} <button type="button" className="link-btn" onClick={() => void loadMore()}>{t("Retry")}</button></div>
              : <button type="button" className="btn" onClick={() => void loadMore()}>{t("Load more")}</button>}
          </div>
        )}
      </div>
      {viewing !== null && previewable.length > 0 && (
        <AttachmentViewer mailboxId={mailboxId} attachments={viewerFiles} start={Math.max(0, previewable.findIndex((x) => x.id === viewing))} onClose={closeViewer}
          actions={(a) => {
            const f = previewable.find((x) => x.id === a.id);
            return f ? <button type="button" className="icon-btn" title={t("Open message")} aria-label={t("Open message")} onClick={() => { setViewing(null); onOpenMessage(f.messageId); }}><Mails size={18} strokeWidth={1.6} /></button> : null;
          }} />
      )}
    </div>
  );
}
