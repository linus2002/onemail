"use client";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { chipText } from "./colour";
import { CalendarDays, Check, CircleHelp, Download, MapPin, UserRound, Users } from "lucide-react";
import { AlarmClock, AlertTriangle, Archive, ArchiveRestore, ChevronDown, Clock, CornerUpLeft, CornerUpRight, ExternalLink, FolderInput, Link2, ListChecks, OctagonAlert, Pencil, Printer, ReplyAll, RotateCcw, ShieldAlert, ShieldCheck, Tag as TagIcon, Trash2, X } from "lucide-react";
import { api } from "../api";
import { askChoice, askConfirm, errText } from "../apps/dialogs";
import { LoadingMail, useToast } from "./ui";
import { folderLabel, t as tr } from "../i18n";
import { ShareToStreams } from "../apps/StreamsApp";
import { AttachmentViewer, canPreview } from "./AttachmentViewer";

const I = { size: 17, strokeWidth: 1.6 } as const;

/** The short type label and badge color shown on an attachment card. */
function fileKind(filename: string, contentType: string): { label: string; color: string } {
  const ext = (filename.match(/\.([a-z0-9]{1,5})$/i)?.[1] ?? "").toLowerCase();
  const by = (exts: string[], label: string, color: string) => (exts.includes(ext) ? { label: label || ext.toUpperCase(), color } : null);
  return by(["pdf"], "PDF", "#e5484d")
    ?? by(["doc", "docx", "odt", "rtf"], "DOC", "#2f6fdf")
    ?? by(["xls", "xlsx", "ods", "csv"], ext === "csv" ? "CSV" : "XLS", "#1f9d55")
    ?? by(["ppt", "pptx", "odp", "key"], "PPT", "#e8711a")
    ?? by(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "heic"], "", "#8b5cf6")
    ?? by(["zip", "rar", "7z", "gz", "tar"], "", "#b7791f")
    ?? by(["ics", "vcs"], "ICS", "#0f9fb5")
    ?? by(["eml", "msg"], "EML", "#5b6b8c")
    ?? by(["txt", "md", "log", "json", "xml", "html", "htm"], "", "#64748b")
    ?? (contentType.startsWith("image/") ? { label: "IMG", color: "#8b5cf6" } : { label: ext ? ext.toUpperCase() : "FILE", color: "#64748b" });
}
import { displayFrom, formatSize, type Action, type Folder, type MessageDetail, type Preferences, type RecallResult, type Tag } from "./types";
import type { MenuItem } from "./ui";
import { fmt as fmtDate, regionNow, fromInput, toInput } from "../time";
import { highlight, markDom, type Matchers } from "./highlight";
import { mailMoveTargets, templateFolderIds } from "./folders";
import { ShareLinksDialog } from "./ShareLinks";
import { Assignment } from "./Assignment";
import { BellRing, BellOff, MailMinus } from "lucide-react";
import { muteConversation, ReplyReminderDialog, UnsubscribeDialog } from "./MailExtras";
import { TeamNotes } from "./TeamNotes";
import { AiReaderPanel } from "./AiHelp";
import { QuickReply } from "../ui/QuickReply";
import { isProtectedMessage } from "../ui/quick-reply";
import { useContactCard, type ContactActions } from "../ui/ContactCard";
import { notCategoryItems } from "./SmartViews";
import { OutboxBanner } from "./OutboxBanner";
import { translateServerMessage } from "../apps/server-messages";
import { ExternalTag, guardLinks, reportPhishing, SenderBanner } from "./PhishingProtection";

interface Props {
  mailboxId: string;
  /** Shared mailbox: show assignment and "handled" controls. */
  shared?: boolean;
  /** The signed-in person (their own team notes can be deleted). */
  userId?: string | null;
  messageId: string;
  conversationId: string | null;
  conversationMode: boolean;
  folders: Folder[];
  tags: Tag[];
  prefs: Preferences;
  reloadKey: number;
  onAction: (ids: string[], action: Action, label: string) => void;
  /** Resolves false when the composer couldn't be opened (the quick reply then keeps its text). */
  onReply: (messageId: string, mode: "reply" | "reply_all" | "forward", text?: string) => void | Promise<boolean>;
  /** AI help is available (server set up, organization allows it). */
  ai?: boolean;
  onForwardAsAttachment: (messageIds: string[]) => void;
  onEditDraft: (m: MessageDetail) => void;
  openMenu: (el: HTMLElement, items: MenuItem[]) => void;
  onClose: () => void;
  snoozeItems: (ids: string[]) => MenuItem[];
  /** Opened from a search: mark what matched. */
  highlight?: Matchers | null;
  /** Read-only access to the mailbox: no delete, archive, spam, move, tag, flag, snooze, read state, reminders or unsubscribing. */
  readOnly?: boolean;
  /** Hide Snooze (e.g. where no snooze choices are available). */
  noSnooze?: boolean;
  /** No permission to send from this mailbox: no Reply, Reply all, Forward, draft editing, share links or recall (the server refuses them). */
  noCompose?: boolean;
  /** What a person's contact card (click a name in the header) can do here: write to them, search their mail, chat. */
  contactActions?: ContactActions;
  /** The mailbox's own addresses (primary and aliases): not offered for blocking, not counted as others for Reply all. */
  ownAddresses?: string[];
}

function buildSrcDoc(html: string, allowRemote: boolean): string {
  const csp = `default-src 'none'; form-action 'none'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data: blob:${allowRemote ? " https: http:" : ""};`;
  // Already cleaned on the server; a second layer here: no <meta> (a refresh could send the frame elsewhere) and no <base>.
  html = html.replace(/<\s*(meta|base)\b[^>]*>/gi, "");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank">
<style>body{margin:0;font:13px/1.5 "Segoe UI",system-ui,Arial,sans-serif;color:#1d2330;word-wrap:break-word;overflow-wrap:anywhere}img{max-width:100%;height:auto}blockquote{border-left:2px solid #ccc;margin:0 0 0 4px;padding-left:10px;color:#555}pre{white-space:pre-wrap}mark.rm-hit{background:#ffe58a;color:inherit;border-radius:2px}</style>
</head><body dir="auto">${html}</body></html>`;
}

export function InvitationCard({ mailboxId, messageId }: { mailboxId: string; messageId: string }) {
  const toast = useToast();
  const [inv, setInv] = useState<Invitation | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [proposing, setProposing] = useState<{ start: string; end: string; comment: string } | null>(null);
  const load = () => api<Invitation | null>(`mailboxes/${mailboxId}/messages/${messageId}/invitation`).then(setInv, () => setInv(null));
  useEffect(() => { void load(); }, [mailboxId, messageId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!inv) return null;
  const start = new Date(inv.startsAt), end = new Date(inv.endsAt);
  // All-day dates are calendar dates (stored at UTC midnight); timed events show in the chosen zone.
  const when = inv.allDay ? start.toLocaleDateString(regionNow().locale, { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })
    : `${fmtDate(start, "weekday")}, ${fmtDate(start, "dateTimeLong")} – ${fmtDate(end, "time")}`;
  const answer = async (status: "accepted" | "tentative" | "declined") => {
    setBusy(true);
    try { await api(`mailboxes/${mailboxId}/messages/${messageId}/rsvp`, { body: { status } }); toast({ text: tr(status === "declined" ? "Declined — the organizer has been notified" : "Response sent and saved to your calendar") }); await load(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  const STATUS: Record<string, string> = { accepted: "Going", tentative: "Maybe", declined: "Not going", needs_action: "Not responded" };
  const PS: Record<string, string> = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "maybe", "NEEDS-ACTION": "awaiting" };
  return (
    <div className="invite-card">
      <div className="invite-head"><CalendarDays size={17} strokeWidth={1.6} /><div>
        <div className="invite-kind">{tr(inv.method === "CANCEL" ? "Event cancelled" : inv.method === "REPLY" ? "Invitation response" : inv.method === "COUNTER" ? "New time proposed (see the event in your calendar)" : inv.method === "DECLINECOUNTER" ? "The organizer kept the original time" : "Invitation")}</div>
        <div className="invite-title" style={inv.method === "CANCEL" ? { textDecoration: "line-through" } : undefined}>{inv.title}</div></div></div>
      <div className="invite-row"><Clock size={17} strokeWidth={1.6} />{when}{inv.rrule && <span className="muted"> · {tr("repeats")}</span>}</div>
      {inv.location && <div className="invite-row"><MapPin size={17} strokeWidth={1.6} />{inv.location}</div>}
      {inv.organizer && <div className="invite-row"><UserRound size={17} strokeWidth={1.6} />{tr("Organizer: {who}", { who: inv.organizer.name ? `${inv.organizer.name} <${inv.organizer.email}>` : inv.organizer.email })}</div>}
      {inv.attendees.length > 0 && <div className="invite-row"><Users size={17} strokeWidth={1.6} /><span>{inv.attendees.map((a) => `${a.name ?? a.email} (${tr(PS[a.partstat] ?? a.partstat)})`).join(", ")}</span></div>}
      {inv.method === "REQUEST" && !inv.isOrganizer && (inv.outdated
        ? <div className="muted">{tr("A newer version of this invitation has been received.")}</div>
        : <div className="row" style={{ marginTop: 6, flexWrap: "wrap" }}>
            <span className="muted">{inv.myStatus && inv.myStatus !== "needs_action" ? tr("Your response: {status}", { status: tr(STATUS[inv.myStatus] ?? "") }) : tr("Going?")}</span>
            <button className={`btn${inv.myStatus === "accepted" ? " btn-primary" : ""}`} disabled={busy} onClick={() => void answer("accepted")}><Check size={17} strokeWidth={1.6} />{tr("Yes")}</button>
            <button className={`btn${inv.myStatus === "tentative" ? " btn-primary" : ""}`} disabled={busy} onClick={() => void answer("tentative")}><CircleHelp size={17} strokeWidth={1.6} />{tr("Maybe")}</button>
            <button className={`btn${inv.myStatus === "declined" ? " btn-primary" : ""}`} disabled={busy} onClick={() => void answer("declined")}><X size={17} strokeWidth={1.6} />{tr("No")}</button>
            {!inv.allDay && !inv.rrule && <button className="btn btn-ghost" disabled={busy} onClick={() => setProposing({ start: toInput(start), end: toInput(end), comment: "" })}>{tr("Propose new time")}</button>}
          </div>)}
      {proposing && (
        <form className="row" style={{ marginTop: 6, flexWrap: "wrap" }} onSubmit={async (e) => {
          e.preventDefault();
          const s = fromInput(proposing.start), en = fromInput(proposing.end);
          if (!s || !en || en <= s) { toast({ text: tr("The end must be after the start") }); return; }
          setBusy(true);
          try { await api(`mailboxes/${mailboxId}/messages/${messageId}/propose`, { body: { startsAt: s.toISOString(), endsAt: en.toISOString(), comment: proposing.comment || undefined } }); toast({ text: tr("Your proposal was sent to the organizer") }); setProposing(null); }
          catch (err) { toast({ text: errText(err), kind: "error" }); } finally { setBusy(false); }
        }}>
          <input className="input" style={{ width: "auto" }} type="datetime-local" aria-label={tr("Proposed start")} value={proposing.start} onChange={(e) => setProposing({ ...proposing, start: e.target.value })} />
          <span className="muted">{tr("to")}</span>
          <input className="input" style={{ width: "auto" }} type="datetime-local" aria-label={tr("Proposed end")} value={proposing.end} onChange={(e) => setProposing({ ...proposing, end: e.target.value })} />
          <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder={tr("Note for the organizer (optional)")} aria-label={tr("Note for the organizer (optional)")} maxLength={1000} value={proposing.comment} onChange={(e) => setProposing({ ...proposing, comment: e.target.value })} />
          <button className="btn btn-primary" disabled={busy}>{tr("Send proposal")}</button>
          <button type="button" className="btn btn-ghost" onClick={() => setProposing(null)}>{tr("Cancel")}</button>
        </form>
      )}
      {inv.method === "CANCEL" && <div className="muted">{tr("The organizer cancelled this event; it has been removed from your calendar.")}</div>}
    </div>
  );
}

interface Invitation {
  method: "REQUEST" | "REPLY" | "CANCEL" | "COUNTER" | "DECLINECOUNTER" | null; uid: string; title: string; description: string; location: string; startsAt: string; endsAt: string; allDay: boolean; rrule: string | null;
  organizer: { email: string; name?: string } | null; attendees: { email: string; name?: string; partstat: string }[]; myStatus: string | null; inCalendar: boolean; isOrganizer: boolean; outdated: boolean;
}

/** attachmentBase: where this message's attachments are served (a shared folder uses its own route). */
export function MessageBody({ mailboxId, m, prefs, hl, attachmentBase }: { mailboxId: string; m: MessageDetail; prefs: Preferences; hl?: Matchers | null; attachmentBase?: string }) {
  const base = attachmentBase ?? `/api/mailboxes/${mailboxId}/attachments`;
  const frame = useRef<HTMLIFrameElement>(null);
  const [allowRemote, setAllowRemote] = useState(prefs.reading.remoteImages === "always");
  const [height, setHeight] = useState(120);
  const [viewing, setViewing] = useState<number | null>(null);
  const closeViewer = useCallback(() => setViewing(null), []);
  const files = m.attachments.filter((a) => !a.isInline);
  const previewable = files.filter(canPreview);
  const zipFiles = files.filter((a) => a.scanStatus !== "infected");
  const byCid = new Map(m.attachments.filter((a) => a.contentId).map((a) => [a.contentId!.replace(/^<|>$/g, ""), a.id]));
  let html = m.htmlBody ?? `<pre>${(m.textBody ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;
  html = html.replace(/src="cid:([^"]+)"/gi, (_s, cid: string) => {
    const id = byCid.get(cid);
    return id ? `src="${base}/${id}"` : 'src=""';
  });
  const hasRemote = /<img[^>]+src="https?:/i.test(html);

  const measure = () => {
    const doc = frame.current?.contentDocument;
    if (doc?.body) setHeight(Math.max(60, doc.documentElement.scrollHeight + 8));
  };
  // After the first measure the frame follows its content: images that load late, fonts, a narrower pane
  // that makes the text wrap. Only growth is acted on (a body styled height:100% would otherwise grow forever).
  const stopWatching = useRef<(() => void) | null>(null);
  const watch = () => {
    stopWatching.current?.();
    const f = frame.current, doc = f?.contentDocument;
    if (!f || !doc?.body) return;
    // Content sized from the frame itself (html, body { height: 100% } plus padding) is always taller than the
    // frame by the same amount, however tall it gets: once growing only repeats that overshoot, stop (and never
    // more than 50 times, whatever the message does).
    let lastOver = -1, rounds = 0;
    const grow = () => {
      const h = doc.documentElement.scrollHeight, over = h - f.clientHeight;
      if (over <= 0 || over === lastOver || rounds >= 50) return;
      lastOver = over; rounds++;
      setHeight(Math.max(60, h + 8));
    };
    const ro = new ResizeObserver(grow);
    ro.observe(doc.documentElement);
    ro.observe(doc.body);
    doc.addEventListener("load", grow, true); // an <img> finished loading (load doesn't bubble; capture sees it)
    // Keys pressed after clicking into the message stay in the frame's document and never reach the app's
    // shortcuts (Delete, #, j / k, r, Esc…): hand them on as if pressed on the reader. Not while typing in a
    // field of the message itself.
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null; // from the frame's realm: tagName, not instanceof
      if (e.defaultPrevented || e.isComposing || !t || t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(t.tagName)) return;
      const host = f.closest<HTMLElement>(".reader") ?? f;
      const copy = new KeyboardEvent("keydown", { key: e.key, code: e.code, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey, repeat: e.repeat, bubbles: true, cancelable: true });
      host.dispatchEvent(copy);
      if (copy.defaultPrevented) e.preventDefault();
    };
    doc.addEventListener("keydown", onKey);
    stopWatching.current = () => { ro.disconnect(); doc.removeEventListener("load", grow, true); doc.removeEventListener("keydown", onKey); stopWatching.current = null; };
  };
  useEffect(() => () => stopWatching.current?.(), []);

  return (
    <>
      {hasRemote && !allowRemote && (
        <div className="banner">{tr("Remote images are blocked to protect your privacy.")} <button className="btn" onClick={() => setAllowRemote(true)}>{tr("Show images")}</button></div>
      )}
      <iframe
        ref={frame}
        className="bodyframe"
        title={tr("Message content")}
        // No allow-scripts: email HTML can never execute. allow-same-origin only lets the parent measure height.
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals"
        srcDoc={buildSrcDoc(html, allowRemote)}
        style={{ height }}
        // Marks are added to the frame's own document after it loads; a new srcDoc (e.g. Show images) starts clean and is marked again.
        onLoad={() => { const body = frame.current?.contentDocument?.body; if (body) markDom(body, hl?.body); guardLinks(frame.current?.contentDocument); measure(); setTimeout(measure, 300); watch(); }}
      />
      {/* "Download all": one ZIP of the files (mailbox attachments only; the server caps it at 100 files and 250 MB). */}
      {!attachmentBase && zipFiles.length > 1 && zipFiles.length <= 100 && zipFiles.reduce((n, a) => n + a.sizeBytes, 0) <= 250 * 1024 * 1024 && (
        <div className="att-all" style={{ marginTop: 14, marginBottom: -6 }}>
          <a className="btn btn-ghost" href={`/api/mailboxes/${mailboxId}/messages/${m.id}/attachments-zip`} download>
            <Download size={15} strokeWidth={1.6} aria-hidden />{tr("Download all ({n} files, ZIP)", { n: zipFiles.length })}
          </a>
        </div>
      )}
      {files.length > 0 && (
        <div className="att-cards">
          {files.map((a) => {
            const kind = fileKind(a.filename, a.contentType);
            const infected = a.scanStatus === "infected";
            const preview = !infected && canPreview(a);
            return (
              <div key={a.id} className={`att-card${infected ? " infected" : ""}`}>
                <div className="att-card-top" title={a.filename}>
                  <span className="att-badge" style={{ background: kind.color }} aria-hidden>{kind.label}</span>
                  <div className="att-card-info">
                    <div className="att-card-name">{highlight(a.filename, hl?.filename)}</div>
                    <div className="att-card-meta">{infected ? tr("Virus detected") : <>{formatSize(a.sizeBytes)} &bull; {kind.label}</>}</div>
                  </div>
                </div>
                {infected ? (
                  <div className="att-card-actions"><span className="att-card-blocked"><OctagonAlert size={15} strokeWidth={1.7} />{tr("Virus detected")}</span></div>
                ) : (
                  <div className="att-card-actions">
                    {preview && <button type="button" onClick={() => setViewing(previewable.indexOf(a))}>{tr("Preview")}</button>}
                    <a href={`${base}/${a.id}?download=1`} download={a.filename}>{tr("Download")}</a>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {viewing !== null && previewable.length > 0 && <AttachmentViewer mailboxId={mailboxId} base={base} attachments={previewable} start={viewing} onClose={closeViewer} />}
    </>
  );
}

/** Matches the server's rule (mail/recall.ts): your sent mail, once, within 24 hours. */
const RECALL_WINDOW_MS = 24 * 3600_000;
function canRecall(m: MessageDetail, folderKind: string | undefined): boolean {
  if (m.direction !== "outbound" || m.recalledAt || folderKind !== "sent") return false;
  const sent = new Date(m.sentAt ?? m.receivedAt).getTime();
  return Date.now() - sent < RECALL_WINDOW_MS;
}

function RecallBanner({ at, r }: { at: string; r: RecallResult }) {
  const list = (a: string[]) => a.join(", ");
  return (
    <div className="banner" style={{ display: "block" }}>
      <div><strong>{tr("Recalled {time}.", { time: fmtDate(at) })}</strong> {r.recalled.length ? tr("Removed for {who}.", { who: list(r.recalled) }) : tr("No copies could be removed.")}</div>
      {r.alreadyRead.length > 0 && <div>{tr("Already read, so not recalled: {who}", { who: list(r.alreadyRead) })}</div>}
      {r.kept.length > 0 && <div>{tr("Kept by your organization’s retention rules or a legal hold: {who}", { who: list(r.kept) })}</div>}
      {r.outside.length > 0 && <div>{tr("Outside your organization, can’t be recalled: {who}", { who: list(r.outside) })}</div>}
    </div>
  );
}

function ReaderView(p: Props) {
  const toast = useToast();
  const [messages, setMessages] = useState<MessageDetail[] | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Bumped by Retry after a failed load. */
  const [retryKey, setRetryKey] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showHeaders, setShowHeaders] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [unsubscribing, setUnsubscribing] = useState<MessageDetail | null>(null);
  const [reminding, setReminding] = useState<MessageDetail | null>(null);
  const contactCard = useContactCard({ mailboxId: p.mailboxId, canBlock: !p.readOnly, actions: p.contactActions ?? {}, ownAddresses: p.ownAddresses });

  // Only the Trash folder matters to loading (the folder list is a new array after every update).
  const trashId = p.folders.find((f) => f.kind === "trash")?.id;
  useEffect(() => {
    let cancelled = false;
    setError(null);
    const load = p.conversationMode && p.conversationId
      ? api<MessageDetail[]>(`mailboxes/${p.mailboxId}/conversations/${p.conversationId}`)
      : api<MessageDetail>(`mailboxes/${p.mailboxId}/messages/${p.messageId}`).then((m) => [m]);
    load.then((list) => {
      if (cancelled) return;
      const trash = trashId;
      const current = list.find((x) => x.id === p.messageId);
      // Hide trashed messages from a conversation unless we are looking at Trash.
      const visible = list.filter((x) => x.folderId !== trash || current?.folderId === trash);
      const ordered = p.prefs.conversation.latestOnTop ? [...visible].reverse() : visible;
      setMessages(ordered);
      setExpanded((prev) => (prev.size ? prev : new Set([p.messageId, ...visible.filter((x) => !x.isRead).map((x) => x.id)])));
    }, (e: unknown) => !cancelled && setError(errText(e)));
    return () => { cancelled = true; };
  }, [p.mailboxId, p.messageId, p.conversationId, p.conversationMode, p.reloadKey, retryKey, trashId, p.prefs.conversation.latestOnTop]);

  useEffect(() => setExpanded(new Set()), [p.messageId]);

  if (error) return (
    <div className="reader">
      <div className="reader-toolbar"><span className="tb-spacer" /><button className="tb" onClick={p.onClose} title={tr("Close (Esc)")} aria-label={tr("Close (Esc)")}><X {...I} /></button></div>
      <div className="empty error" role="alert">
        <p>{error}</p>
        <div className="row" style={{ justifyContent: "center" }}>
          <button className="btn" onClick={() => { setError(null); setRetryKey((k) => k + 1); }}><RotateCcw {...I} />{tr("Retry")}</button>
          <button className="btn btn-ghost" onClick={p.onClose}>{tr("Close")}</button>
        </div>
      </div>
    </div>
  );
  if (!messages) return <div className="reader"><LoadingMail text={tr("Opening message…")} /></div>;
  const primary = messages.find((m) => m.id === p.messageId) ?? messages[0]!;
  const folder = p.folders.find((f) => f.id === primary.folderId);
  const ids = messages.map((m) => m.id);
  const inTrash = folder?.kind === "trash";
  const inSpam = folder?.kind === "spam";
  const tplFolders = templateFolderIds(p.folders);
  const isTemplate = tplFolders.has(primary.folderId);
  const isDraft = folder?.kind === "drafts" || isTemplate;
  const tagById = new Map(p.tags.map((t) => [t.id, t]));

  const recall = async (msg: MessageDetail) => {
    const choice = await askChoice(tr("Unread copies are removed from the mailboxes of people in your organization. Copies already read, and mail sent outside your organization, can't be recalled.")
      + "\n\n" + tr("Should the people who received it get a short notice that you recalled it?"), [
      { value: "notify", label: "Recall and notify them", primary: true },
      { value: "quiet", label: "Recall without a notice" },
    ], { title: "Recall this message?" }); // the dialog has its own Cancel
    if (choice !== "notify" && choice !== "quiet") return;
    const notify = choice === "notify";
    try {
      const r = await api<RecallResult>(`mailboxes/${p.mailboxId}/messages/${msg.id}/recall`, { body: { notify } });
      setMessages((list) => list && list.map((x) => (x.id === msg.id ? { ...x, recalledAt: new Date().toISOString(), recallResult: r } : x)));
      toast({ text: r.recalled.length === 1 ? tr("Recalled from 1 person") : r.recalled.length ? tr("Recalled from {n} people", { n: r.recalled.length }) : tr("Nothing could be recalled — see the details on the message") });
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };

  const patch = (id: string, change: Partial<MessageDetail>) => setMessages((list) => list && list.map((x) => (x.id === id ? { ...x, ...change } : x)));
  const muted = Boolean(primary.muted);
  const toggleMute = async () => {
    if (!primary.conversationId) return;
    try {
      const r = await muteConversation(p.mailboxId, primary.conversationId, !muted);
      setMessages((list) => list && list.map((x) => ({ ...x, muted: r.muted })));
      toast({ text: tr(r.muted ? "Conversation muted. New replies will skip your Inbox" : "Conversation unmuted") });
      if (r.muted && r.archived) p.onClose();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };
  const canUnsubscribe = (m: MessageDetail) => Boolean(m.unsubscribe && !m.unsubscribe.doneAt && !inSpam);

  // Templates move between template categories; other mail between ordinary folders.
  const ro = Boolean(p.readOnly);
  /** What the reader toolbar acts on: the whole conversation when it is shown as one, else the open message. */
  const target = p.conversationMode ? ids : [primary.id];
  /** The toolbar acts on a conversation of several messages: its labels say so. */
  const whole = p.conversationMode && ids.length > 1;
  /** Restore, Not spam and Delete forever only touch the conversation's messages in this same folder (Trash or Spam). */
  const sameFolder = p.conversationMode ? messages.filter((m) => m.folderId === primary.folderId).map((m) => m.id) : [primary.id];
  const deleteForever = async (list: string[] = [primary.id]) => {
    const message = list.length === 1 ? tr("Permanently delete this message? This can't be undone.") : tr("Permanently delete these {n} messages? This can't be undone.", { n: list.length });
    if (await askConfirm(message, { title: "Delete forever", ok: "Delete forever", danger: true })) p.onAction(list, { op: "delete_forever" }, tr("Deleted permanently"));
  };
  const moveItems = (copy: boolean, list: string[], fromFolderId: string): MenuItem[] => (isTemplate ? p.folders.filter((f) => tplFolders.has(f.id) && f.id !== fromFolderId) : mailMoveTargets(p.folders)).map((f) => {
    const name = folderLabel(f);
    return { label: name, onClick: () => p.onAction(list, copy ? { op: "copy", folderId: f.id } : { op: "move", folderId: f.id }, copy ? tr("Copied to {name}", { name }) : tr("Moved to {name}", { name })) };
  });
  const tagItems = (list: string[]): MenuItem[] => {
    // A tag every message has is shown checked, and choosing it removes it; otherwise it is added to all.
    const has = (tagId: string) => messages.filter((m) => list.includes(m.id)).every((m) => m.tagIds.includes(tagId));
    return p.tags.length ? p.tags.map((tg) => ({ label: tg.name, checked: has(tg.id), onClick: () => p.onAction(list, has(tg.id) ? { op: "tag_remove", tagId: tg.id } : { op: "tag_add", tagId: tg.id }, tr("Tags updated")) }))
      : [{ label: tr("No tags yet — create one in the folder pane"), disabled: true }];
  };
  /** Saves a server file without leaving the page; an error response becomes a toast instead of a page. */
  const download = (url: string) => void saveFile(url).catch((e: unknown) => toast({ text: errText(e), kind: "error" }));

  const msgUrl = (m: MessageDetail) => `${window.location.origin}/mail/message?mb=${encodeURIComponent(p.mailboxId)}&id=${encodeURIComponent(m.id)}`;
  const popOutUrl = typeof window !== "undefined" && window.location.pathname === "/mail" ? msgUrl : null;
  const copyPermalink = async (m: MessageDetail) => {
    try { await navigator.clipboard.writeText(msgUrl(m)); toast({ text: tr("Link copied") }); }
    catch { toast({ text: tr("Couldn't copy the link"), kind: "error" }); }
  };
  const printMsg = (m: MessageDetail, conversation = false) => void printPage(`/api/mailboxes/${p.mailboxId}/messages/${m.id}/printable${conversation ? "?conversation=1" : ""}`).catch((e: unknown) => toast({ text: errText(e), kind: "error" }));
  const post = (m: MessageDetail, what: "to-task" | "to-note", done: string) => void api(`mailboxes/${p.mailboxId}/messages/${m.id}/${what}`, { method: "POST" }).then(() => toast({ text: done }), (e: unknown) => toast({ text: errText(e), kind: "error" }));
  const addToItems = (m: MessageDetail): MenuItem[] => [
    { label: tr("ToDo"), onClick: () => post(m, "to-task", tr("Added to ToDo")) },
    { label: tr("Notes"), onClick: () => post(m, "to-note", tr("Saved to Notes")) },
    { label: tr("Share to Streams…"), onClick: () => setSharing(true) },
  ];
  /** The ▾ menu on each message: everything that isn't a one-click action. */
  const messageMenu = (m: MessageDetail): MenuItem[] => [
    ...(isDraft ? [] : [{ label: tr("Add to"), items: addToItems(m) }]),
    { label: tr("Save as HTML"), onClick: () => download(`/api/mailboxes/${p.mailboxId}/messages/${m.id}/printable?download=1`) },
    { label: tr("Download (.eml)"), onClick: () => download(`/api/mailboxes/${p.mailboxId}/messages/${m.id}/original?download=1`) },
    { label: tr("Print"), onClick: () => printMsg(m) },
    ...(messages.length > 1 && m.id === primary.id ? [{ label: tr("Print conversation ({n})", { n: messages.length }), onClick: () => printMsg(m, true) }] : []),
    { label: tr("Show original"), onClick: () => window.open(`/api/mailboxes/${p.mailboxId}/messages/${m.id}/original`, "_blank", "noopener") },
    { label: tr(showHeaders === m.id ? "Hide headers" : "Show headers"), onClick: () => setShowHeaders(showHeaders === m.id ? null : m.id) },
    { divider: true, label: "" },
    ...(ro ? [] : [{ label: tr("Mark as unread"), onClick: () => p.onAction([m.id], { op: "mark_unread" }, tr("Marked as unread")) }]),
    ...(ro ? [] : [{ label: tr("Flag as"), items: [
      { label: tr("Flag as important"), onClick: () => p.onAction([m.id], { op: "flag", flag: "important" }, tr("Flagged")) },
      { label: tr("Flag as info"), onClick: () => p.onAction([m.id], { op: "flag", flag: "info" }, tr("Flagged")) },
      { label: tr("Flag for follow-up"), onClick: () => p.onAction([m.id], { op: "flag", flag: "followup" }, tr("Flagged")) },
      { label: tr("Clear flag"), onClick: () => p.onAction([m.id], { op: "flag", flag: "none" }, tr("Flag cleared")) },
    ] }]),
    ...(isDraft || p.noCompose ? [] : [{ label: tr("Forward as attachment"), onClick: () => p.onForwardAsAttachment([m.id]) }]),
    ...(!ro && !isDraft && m.direction === "outbound" ? [{ label: tr(m.replyReminder?.status === "pending" ? "Change reply reminder…" : "Remind me if no reply…"), onClick: () => setReminding(m) }] : []),
    ...(!ro && !isDraft && m.conversationId ? [{ label: tr(muted ? "Unmute conversation" : "Mute conversation"), onClick: () => void toggleMute() }] : []),
    ...(!ro && canUnsubscribe(m) ? [{ label: tr("Unsubscribe…"), onClick: () => setUnsubscribing(m) }] : []),
    ...(ro ? [] : notCategoryItems(p.mailboxId, m, toast, (id) => setMessages((list) => list && list.map((x) => (x.id === id ? { ...x, category: null } : x))))),
    ...(!p.noCompose && canRecall(m, folder?.kind) ? [{ label: tr("Recall message…"), onClick: () => void recall(m) }] : []),
    ...(isDraft || p.noCompose ? [] : [{ label: tr("Share link…"), onClick: () => setShareOpen(true) }]),
    ...(ro ? [] : [
      { label: tr("Move to"), items: moveItems(false, [m.id], m.folderId) },
      { label: tr("Copy to folder…"), items: moveItems(true, [m.id], m.folderId) },
      { label: tr(m.isArchived ? "Unarchive" : "Archive"), onClick: () => p.onAction([m.id], m.isArchived ? { op: "unarchive" } : { op: "archive" }, tr(m.isArchived ? "Unarchived" : "Archived")) },
      { divider: true, label: "" },
      inSpam ? { label: tr("Not spam"), onClick: () => p.onAction([m.id], { op: "not_spam" }, tr("Moved to Inbox")) }
        : { label: tr("Mark as spam"), onClick: () => p.onAction([m.id], { op: "spam" }, tr("Marked as spam; sender blocked")) },
      ...(m.direction === "inbound" ? [{ label: tr("Report phishing…"), onClick: () => void reportPhishing(p.mailboxId, m.id, toast).then((done) => { if (done && m.id === primary.id) p.onClose(); }) }] : []),
      inTrash || inSpam
        ? { label: tr("Delete permanently (#)"), danger: true, onClick: () => void deleteForever([m.id]) }
        : { label: tr("Delete"), danger: true, onClick: () => p.onAction([m.id], { op: "trash" }, tr("Moved to Trash")) },
    ] as MenuItem[]),
  ];

  /** Recipients in the header: each opens its contact card. */
  const people = (list: { name?: string; address: string }[]) => list.map((a, i) => (
    <span key={`${a.address}-${i}`}>{i > 0 && ", "}<button type="button" className="contact-link" title={a.address} {...contactCard.trigger({ address: a.address, name: a.name })}>{a.name || a.address}</button></span>
  ));
  /** The quick reply answers the newest message shown (not a draft). */
  const replyTarget = isDraft ? null : [...messages].filter((x) => p.folders.find((f) => f.id === x.folderId)?.kind !== "drafts")
    .sort((a, b) => Date.parse(b.sentAt ?? b.receivedAt) - Date.parse(a.sentAt ?? a.receivedAt))[0] ?? null;
  /** Suggested replies answer the same message as the quick reply (never signed or encrypted mail, which stays away from AI). */
  const aiReplyTo = replyTarget && !isProtectedMessage(replyTarget) ? replyTarget : null;

  return (
    <div className="reader">
      {shareOpen && <ShareLinksDialog mailboxId={p.mailboxId} messageId={primary.id} subject={primary.subject} canShare onClose={() => setShareOpen(false)} />}
      {p.shared && !isDraft && <Assignment mailboxId={p.mailboxId} message={primary} me={p.userId ?? null} onChanged={() => setMessages((list) => list && [...list])} />}
      {p.shared && !isDraft && <TeamNotes key={primary.id} mailboxId={p.mailboxId} messageId={primary.id} me={p.userId ?? null} />}
      <div className="reader-toolbar">
        {isDraft ? !p.noCompose && <button className="tb label" onClick={() => p.onEditDraft(primary)} title={tr("Edit draft")}><Pencil {...I} />{tr("Edit draft")}</button> : <>
          {!ro && inTrash && <button className="tb label" onClick={() => p.onAction(sameFolder, { op: "restore" }, tr("Restored"))} title={tr("Restore")}><RotateCcw {...I} />{tr("Restore")}</button>}
          {!ro && inSpam && <button className="tb label" onClick={() => p.onAction(sameFolder, { op: "not_spam" }, tr("Moved to Inbox"))} title={tr("Not spam")}><ShieldCheck {...I} />{tr("Not spam")}</button>}
        </>}
        {/* One-click actions on what is open: the whole conversation in conversation view. */}
        {!ro && (inTrash || inSpam
          ? <button className="tb label" onClick={() => void deleteForever(sameFolder)} title={tr("Delete permanently (#)")}><Trash2 {...I} />{tr("Delete forever")}</button>
          : <button className="tb label" onClick={() => p.onAction(target, { op: "trash" }, tr("Moved to Trash"))} title={tr(whole ? "Delete conversation (#)" : "Delete (#)")} aria-label={tr(whole ? "Delete conversation" : "Delete")}><Trash2 {...I} />{tr(whole ? "Delete conversation" : "Delete")}</button>)}
        {!ro && !isDraft && !inTrash && !inSpam && <button className="tb label" onClick={() => p.onAction(target, primary.isArchived ? { op: "unarchive" } : { op: "archive" }, tr(primary.isArchived ? "Unarchived" : "Archived"))} title={tr(primary.isArchived ? "Unarchive" : whole ? "Archive conversation (e)" : "Archive (e)")} aria-label={tr(primary.isArchived ? "Unarchive" : whole ? "Archive conversation" : "Archive")}>
          {primary.isArchived ? <><ArchiveRestore {...I} />{tr("Unarchive")}</> : <><Archive {...I} />{tr(whole ? "Archive conversation" : "Archive")}</>}</button>}
        {!ro && <button className="tb label tb-collapse" onClick={(e) => p.openMenu(e.currentTarget, moveItems(false, target, primary.folderId))} title={tr("Move")}><FolderInput {...I} />{tr("Move")}<ChevronDown size={14} /></button>}
        {!ro && !isDraft && <button className="tb label tb-collapse" onClick={(e) => p.openMenu(e.currentTarget, tagItems(target))} title={tr("Tag")}><TagIcon {...I} />{tr("Tag")}<ChevronDown size={14} /></button>}
        {!isDraft && <>
          {!ro && primary.direction === "outbound" && <button className="tb label tb-collapse" onClick={() => setReminding(primary)} title={tr("Remind me if no reply…")}><AlarmClock {...I} />{tr("Reminder")}</button>}
          <button className="tb label tb-collapse" onClick={(e) => p.openMenu(e.currentTarget, addToItems(primary))} title={tr("Add to")}><ListChecks {...I} />{tr("Add to")}<ChevronDown size={14} /></button>
          <button className="tb label tb-collapse" onClick={() => void copyPermalink(primary)} title={tr("Permalink")}><Link2 {...I} />{tr("Permalink")}</button>
          {!ro && !p.noSnooze && <button className="tb label tb-collapse" onClick={(e) => p.openMenu(e.currentTarget, p.snoozeItems([primary.id]))} title={tr("Snooze")}><Clock {...I} />{tr("Snooze")}</button>}
          {!ro && primary.direction === "inbound" && <button className="tb label tb-collapse" onClick={() => void reportPhishing(p.mailboxId, primary.id, toast).then((done) => { if (done) p.onClose(); })} title={tr("Report phishing…")}><ShieldAlert {...I} />{tr("Report phishing")}</button>}
        </>}
        <span className="tb-spacer" />
        <button className="tb" onClick={() => printMsg(primary, messages.length > 1)} title={tr("Print")} aria-label={tr("Print")}><Printer {...I} /></button>
        {popOutUrl && <button className="tb" onClick={() => window.open(popOutUrl(primary), "_blank", "popup,width=960,height=820")} title={tr("Open in new window")} aria-label={tr("Open in new window")}><ExternalLink {...I} /></button>}
        <button className="tb" onClick={p.onClose} title={tr("Close (Esc)")} aria-label={tr("Close (Esc)")}><X {...I} /></button>
      </div>
      {muted && !isDraft && <div className="banner" style={{ margin: "8px 16px 0" }}><BellOff {...I} />{tr("This conversation is muted. New replies skip your Inbox unless they are sent to you alone.")} <button className="btn" onClick={() => void toggleMute()}>{tr("Unmute")}</button></div>}
      <div className="msg" style={{ borderBottom: 0, paddingBottom: 0 }}>
        <h2><span dir="auto">{primary.subject ? highlight(primary.subject, p.highlight?.subject) : tr("(no subject)")}</span> {primary.tagIds.map((t) => tagById.get(t)).filter(Boolean).map((t) => <span key={t!.id} className="chip" style={{ background: t!.color, color: chipText(t!.color) }}>{t!.name}</span>)}</h2>
      </div>
      {p.ai && !isDraft && !isProtectedMessage(primary) && <AiReaderPanel key={`${primary.id}:${aiReplyTo?.id ?? ""}`} mailboxId={p.mailboxId} messageId={primary.id} replyToId={aiReplyTo?.id} conversationCount={p.conversationMode ? messages.length : 1} subject={primary.subject}
        onReply={p.noCompose || !aiReplyTo ? undefined : (text) => p.onReply(aiReplyTo.id, "reply", text)} />}
      {messages.map((m) => {
        const open = expanded.has(m.id) || messages.length === 1;
        const toggle = (id: string) => { if (messages.length > 1) setExpanded((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; }); };
        return (
          <article className="msg" key={m.id}>
            <div className="hdr" style={{ cursor: messages.length > 1 ? "pointer" : "default" }}>
              {/* In a conversation the header opens and closes its message: a button over the whole header, beside
                  (not around) the header's own buttons, which sit above it. */}
              {messages.length > 1 && <button type="button" className="hdr-toggle" aria-expanded={open} onClick={() => toggle(m.id)}
                aria-label={tr("Message from {name}, {time}", { name: displayFrom(m), time: fmtDate(m.sentAt ?? m.receivedAt) })} />}
              <SenderAvatar m={m} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div>{open && m.fromAddress
                  ? <button type="button" className="contact-link" {...contactCard.trigger({ address: m.fromAddress, name: m.fromName ?? undefined, self: m.direction === "outbound" })}><strong dir="auto">{displayFrom(m)}</strong></button>
                  : <strong dir="auto">{displayFrom(m)}</strong>} {m.fromName && <span className="muted">&lt;{m.fromAddress}&gt;</span>}<ExternalTag m={m} />
                  {open && !ro && canUnsubscribe(m) && <button type="button" className="unsub-link" onClick={(e) => { e.stopPropagation(); setUnsubscribing(m); }}><MailMinus size={13} />{tr("Unsubscribe")}</button>}
                  {open && m.unsubscribe?.doneAt && !inSpam && <span className="muted" style={{ fontSize: 11, marginLeft: 8 }} title={tr("Unsubscribed {time}", { time: fmtDate(m.unsubscribe.doneAt) })}>{tr("Unsubscribed")}</span>}
                </div>
                {open ? (
                  <div className="muted" style={{ fontSize: 12 }}>
                    {tr("To:")} {m.toList.length ? people(m.toList) : "—"}
                    {m.ccList.length > 0 && <> · {tr("Cc:")} {people(m.ccList)}</>}
                    {m.bccList.length > 0 && <> · {tr("Bcc:")} {m.bccList.map((a) => a.address).join(", ")}</>}
                  </div>
                ) : <div className="collapsed-body">{m.snippet}</div>}
              </div>
              <div className="hdr-side">
                <span className="muted hdr-date">{fmtDate(m.sentAt ?? m.receivedAt)}</span>
                {open && !isDraft && (
                  <span className="hdr-actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                    {!p.noCompose && <>
                      <button className="tb" onClick={() => p.onReply(m.id, "reply")} title={tr("Reply (r)")} aria-label={tr("Reply (r)")}><CornerUpLeft {...I} /></button>
                      <button className="tb" onClick={() => p.onReply(m.id, "reply_all")} title={tr("Reply all (a)")} aria-label={tr("Reply all (a)")}><ReplyAll {...I} /></button>
                      <button className="tb" onClick={() => p.onReply(m.id, "forward")} title={tr("Forward (f)")} aria-label={tr("Forward (f)")}><CornerUpRight {...I} /></button>
                      <span className="tb-sep" />
                    </>}
                    <button className="tb" onClick={(e) => p.openMenu(e.currentTarget, messageMenu(m))} title={tr("More actions")} aria-label={tr("More actions")}><ChevronDown {...I} /></button>
                  </span>
                )}
              </div>
            </div>
            {open && (
              <>
                {m.folderId === p.folders.find((f) => f.kind === "spam")?.id && m.spamScore !== null && <div className="banner"><AlertTriangle {...I} />{tr("This message was classified as spam (score {score}). Links and images may be unsafe.", { score: m.spamScore.toFixed(1) })}</div>}
                {m.authResults?.dmarc === "fail" && m.authResults.dmarcOverride?.startsWith("arc:") && <div className="banner"><ShieldCheck {...I} />{tr("Changed in transit by {forwarder}, a forwarder your organization trusts. It confirmed the original sender was authentic.", { forwarder: m.authResults.dmarcOverride.slice(4) })}</div>}
                {m.authResults?.dmarc === "fail" && !m.authResults.dmarcOverride && <div className="banner error"><AlertTriangle {...I} />{tr("This sender failed DMARC authentication — it may be impersonating the domain shown.")}</div>}
                <SenderBanner m={m} />
                <SmimeBanner m={m} /><PgpBanner m={m} />{m.confidential && m.direction !== "inbound" && <ConfidentialBanner m={m} mailboxId={p.mailboxId} />}
                {m.deliveries.some((d) => d.state === "bounced" || d.state === "failed") && <div className="banner error">{tr("Delivery failed for: {recipients}", { recipients: m.deliveries.filter((d) => d.state === "bounced" || d.state === "failed").map((d) => `${d.recipient} (${d.lastError ?? d.state})`).join("; ") })}</div>}
                {m.deliveries.some((d) => d.state === "deferred") && (
                  <div className="banner" style={{ display: "block" }} role="status">
                    {m.deliveries.filter((d) => d.state === "deferred").map((d) => (
                      <div key={d.recipient}><AlertTriangle size={14} strokeWidth={1.6} style={{ verticalAlign: "-2px", marginRight: 6 }} />{d.lastError ? tr("Delivery delayed for {recipient}: {error} — still retrying.", { recipient: d.recipient, error: translateServerMessage(d.lastError) }) : tr("Delivery delayed for {recipient} — still retrying.", { recipient: d.recipient })}</div>
                    ))}
                  </div>
                )}
                {m.deliveries.some((d) => d.state === "queued" || d.state === "sending") && <div className="banner">{tr("Sending to {recipients}…", { recipients: m.deliveries.filter((d) => d.state === "queued" || d.state === "sending").map((d) => d.recipient).join(", ") })}</div>}
                {m.scheduledSendAt && (
                  <OutboxBanner m={{ ...m, scheduledSendAt: m.scheduledSendAt }} mailboxId={p.mailboxId} canAct={!ro && !p.noCompose} onEdit={p.onEditDraft} onCancelled={p.onClose}>
                    {tr("Scheduled to send {time}", { time: fmtDate(m.scheduledSendAt) })}{m.sendRepeat && <> · {tr(REPEAT_LABEL[m.sendRepeat.freq])}{m.sendRepeat.endsOn ? ` ${tr("until {date}", { date: m.sendRepeat.endsOn })}` : m.sendRepeat.remaining !== undefined ? ` ${tr("({n} more after this)", { n: m.sendRepeat.remaining })}` : ""}. {tr("Cancel sending to stop the series.")}</>}
                  </OutboxBanner>
                )}
                {m.recalledAt && m.recallResult && <RecallBanner at={m.recalledAt} r={m.recallResult} />}
                {m.replyReminder?.status === "pending" && <div className="banner"><BellRing {...I} />{tr("If nobody replies by {time}, you’ll be reminded.", { time: fmtDate(m.replyReminder.remindAt) })} <button className="btn" onClick={() => setReminding(m)}>{tr("Change")}</button></div>}
                {m.replyReminder?.status === "reminded" && <div className="banner"><BellRing {...I} />{tr("Nobody had replied by {time}, so you were reminded.", { time: fmtDate(m.replyReminder.remindAt) })}</div>}
                {showHeaders === m.id && (
                  <pre className="banner" style={{ whiteSpace: "pre-wrap", display: "block", maxHeight: 300, overflow: "auto", fontSize: 12 }}>
                    {(m.headers ?? []).map(([, line]) => line).join("\n") || tr("No stored headers (message composed here).")}
                  </pre>
                )}
                {m.attachments.some((a) => /^(text\/calendar|application\/ics)/i.test(a.contentType) || /\.ics$/i.test(a.filename)) && <InvitationCard mailboxId={p.mailboxId} messageId={m.id} />}
                <MessageBody hl={p.highlight} mailboxId={p.mailboxId} m={m} prefs={p.prefs} />
              </>
            )}
          </article>
        );
      })}
      {replyTarget && !ro && !p.noCompose && !inSpam && (
        // Kept per conversation only when the conversation is shown as one; otherwise per message, so another message
        // of the same thread opened on its own starts its own reply.
        <QuickReply key={quickKey(p.conversationMode, replyTarget)} draftKey={quickKey(p.conversationMode, replyTarget)} mailboxId={p.mailboxId} m={replyTarget} prefs={p.prefs}
          ownAddresses={p.ownAddresses} onOpenFull={async (mode, text, id) => (await p.onReply(id, mode, text)) !== false} />
      )}
      {contactCard.node}
      {unsubscribing && <UnsubscribeDialog mailboxId={p.mailboxId} m={unsubscribing} onClose={() => setUnsubscribing(null)}
        onDone={(doneAt) => { const key = unsubscribing.unsubscribe!.listKey; setMessages((list) => list && list.map((x) => (x.unsubscribe?.listKey === key ? { ...x, unsubscribe: { ...x.unsubscribe, doneAt } } : x))); }} />}
      {reminding && <ReplyReminderDialog mailboxId={p.mailboxId} m={reminding} onClose={() => setReminding(null)} onSaved={(r) => patch(reminding.id, { replyReminder: r })} />}
      {sharing && <ShareToStreams mailboxId={p.mailboxId} messageId={primary.id} subject={primary.subject} onClose={() => setSharing(false)} />}
    </div>
  );
}

/** Memoized: the mail shell re-renders often (search typing, live updates); the message only when its props change. */
export const Reader = memo(ReaderView);

/** What a quick reply's unsent text is kept under: the conversation in conversation view, else the message. */
const quickKey = (conversationMode: boolean, m: MessageDetail) => (conversationMode && m.conversationId) || m.id;

/** Shown after "Scheduled to send …"; translated where used. */
const REPEAT_LABEL = { daily: "repeats every day", weekdays: "repeats every weekday", weekly: "repeats every week", monthly: "repeats every month" } as const;

/** Downloads a file the server serves as an attachment, staying on the page; an error response is thrown as a message. */
async function saveFile(url: string) {
  const res = await fetch(url, { credentials: "same-origin" }).catch(() => { throw new Error(tr("Couldn't download the file")); });
  if (!res.ok) {
    const body = await res.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(res.status === 401 ? tr("Please sign in again") : body?.error?.message ?? tr("Couldn't download the file"));
  }
  const cd = res.headers.get("Content-Disposition") ?? "";
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1];
  let name = /filename="?([^";]+)"?/i.exec(cd)?.[1] ?? "message";
  if (star) { try { name = decodeURIComponent(star); } catch { /* keep the plain name */ } }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(await res.blob());
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Prints server-built printable HTML from a hidden frame: same-origin (so print() can be called) but no scripts. */
async function printPage(url: string) {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw new Error(res.status === 401 ? tr("Please sign in again") : tr("Couldn't prepare the message for printing"));
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-same-origin allow-modals");
  frame.style.cssText = "position:fixed;width:0;height:0;border:0;right:0;bottom:0";
  frame.srcdoc = await res.text();
  frame.onload = () => { frame.contentWindow?.print(); setTimeout(() => frame.remove(), 60_000); };
  document.body.appendChild(frame);
}

/** OpenPGP: whether it was decrypted and whose signature it carries (or why not). */
function PgpBanner({ m }: { m: MessageDetail }) {
  const s = m.pgp?.status;
  const req = m.direction !== "inbound" ? m.pgp?.request : undefined;
  if (!s && !req?.sign && !req?.encrypt) return null;
  if (req && !s) return <div className="banner"><ShieldCheck {...I} />{tr(req.encrypt ? "Sent encrypted with OpenPGP." : "Sent signed with OpenPGP.")}</div>;
  const enc = s!.encrypted, sig = s!.signed;
  const good = sig?.valid && sig.fromMatches;
  return (
    <div className={`banner${(enc && !enc.decrypted) || (sig && !sig.valid && sig.known) ? " error" : ""}`}><ShieldCheck {...I} />
      <span>
        {enc && (enc.decrypted ? tr("Encrypted with OpenPGP: only you and the other recipients could read it.") : `${tr("Encrypted with OpenPGP, and couldn't be opened:")} ${enc.reason ?? ""}`)}
        {sig && ` ${good ? tr("Signed by the sender (OpenPGP), and unchanged since.") : sig.valid ? tr("Signed (OpenPGP), but the key isn't for the sender's address.") : `${tr("OpenPGP signature not confirmed:")} ${sig.reason ?? ""}`}`}
        {sig?.valid && sig.partial && ` ${tr("Only part of this message was signed. Only the signed part is shown.")}`}
      </span>
    </div>
  );
}

/** The sender's view of a confidential message: until when, who opened it, and taking access back. */
function ConfidentialBanner({ m, mailboxId }: { m: MessageDetail; mailboxId: string }) {
  const toast = useToast();
  const [opened, setOpened] = useState<{ recipient: string; viewedAt: string | null }[] | null>(null);
  const [revokedAt, setRevokedAt] = useState(m.confidential?.revokedAt ?? null);
  useEffect(() => { void api<typeof opened>(`mailboxes/${mailboxId}/messages/${m.id}/confidential`).then(setOpened, () => setOpened([])); }, [mailboxId, m.id]);
  const c = m.confidential!;
  const expired = c.expiresAt ? Date.parse(c.expiresAt) <= Date.now() : false;
  const seen = (opened ?? []).filter((o) => o.viewedAt).map((o) => o.recipient);
  return (
    <div className="banner"><ShieldCheck {...I} />
      <span style={{ flex: 1 }}>
        {revokedAt ? tr("Confidential: you removed access.") : expired ? tr("Confidential: expired.") : c.expiresAt ? tr("Confidential until {time}.", { time: fmtDate(c.expiresAt) }) : tr("Confidential (not sent yet).")}
        {opened && opened.length > 0 && ` ${tr("Opened by {who}.", { who: seen.length ? seen.join(", ") : tr("nobody yet") })}`}
      </span>
      {!revokedAt && !expired && c.expiresAt && <button className="btn" onClick={async () => {
        if (!(await askConfirm(tr("Remove access? Nobody can open this message any more."), { ok: tr("Remove access"), danger: true }))) return;
        try { await api(`mailboxes/${mailboxId}/messages/${m.id}/confidential/revoke`, { method: "POST" }); setRevokedAt(new Date().toISOString()); } catch (e) { toast({ text: errText(e), kind: "error" }); }
      }}>{tr("Remove access")}</button>}
    </div>
  );
}

/** The sender's initial, or their brand logo (BIMI) when the server vouches for it. */
/** S/MIME: encrypted, and whose signature (valid, trusted, matching the sender) or why not. */
function SmimeBanner({ m }: { m: MessageDetail }) {
  const s = m.smime?.status;
  const req = m.direction !== "inbound" ? m.smime?.request : undefined;
  if (!s && !req?.sign && !req?.encrypt) return null;
  if (req && !s) return <div className="banner"><ShieldCheck {...I} />{tr(req.encrypt && req.sign ? "Sent encrypted and signed (S/MIME)." : req.encrypt ? "Sent encrypted (S/MIME)." : "Sent with your digital signature (S/MIME).")}</div>;
  const enc = s!.encrypted, sig = s!.signed;
  const who = sig?.signer ? `${sig.signer.name}${sig.signer.emails.length ? ` <${sig.signer.emails[0]}>` : ""}` : "";
  const issuer = sig?.signer?.issuer ?? "";
  return (
    <>
      {enc && (enc.decrypted
        ? <div className="banner"><ShieldCheck {...I} />{tr("Encrypted with S/MIME: only the recipients could read it.")}</div>
        : <div className="banner error"><AlertTriangle {...I} />{tr("This message is encrypted and couldn't be opened: {reason}. Import the certificate it was encrypted for in Settings → S/MIME.", { reason: enc.reason ?? tr("no matching certificate") })}</div>)}
      {sig?.revocation === "revoked" && <div className="banner error"><AlertTriangle {...I} />{tr("Signed by {who}, but that certificate was revoked by {issuer}: don't trust this signature.", { who, issuer })}</div>}
      {sig && sig.revocation !== "revoked" && (!sig.valid
        ? <div className="banner error"><AlertTriangle {...I} />{tr("The digital signature isn't valid: {reason}. The message may have been changed.", { reason: sig.reason ?? tr("it doesn't match the message") })}</div>
        : !sig.fromMatches
          ? <div className="banner error"><AlertTriangle {...I} />{tr("Signed by {who}, not by the sender shown. Be careful.", { who })}</div>
          : sig.trusted
            ? <div className="banner"><ShieldCheck {...I} />{tr("Digitally signed by {who}, certified by {issuer}. The message wasn't changed.", { who, issuer })}</div>
            : <div className="banner"><AlertTriangle {...I} />{tr("Signed by {who}, but the certificate is from an authority Bishnoi doesn't know ({issuer}). The message wasn't changed since it was signed.", { who, issuer })}</div>)}
    </>
  );
}

function SenderAvatar({ m }: { m: MessageDetail }) {
  const [failed, setFailed] = useState(false);
  const domain = m.fromAddress?.slice(m.fromAddress.lastIndexOf("@") + 1);
  if (m.brandLogo && !failed) {
    return <img className="avatar" src={m.brandLogo} alt="" title={tr("Brand logo of {domain}, verified sender", { domain: domain ?? "" })} width={40} height={40} referrerPolicy="no-referrer" onError={() => setFailed(true)} style={{ width: 40, height: 40, padding: 0, objectFit: "cover", background: "#fff" }} />;
  }
  return <div className="avatar" aria-hidden style={{ width: 40, height: 40 }}>{displayFrom(m).slice(0, 1).toUpperCase()}</div>;
}
