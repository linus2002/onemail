"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarDays, Check, CircleHelp, MapPin, UserRound, Users } from "lucide-react";
import { AlertTriangle, Archive, ArchiveRestore, ChevronDown, Clock, CornerUpLeft, Download, CornerUpRight, FolderInput, MoreHorizontal, OctagonAlert, Paperclip, Pencil, ReplyAll, RotateCcw, ShieldCheck, Tag as TagIcon, Trash2, X } from "lucide-react";
import { api } from "../api";
import { askChoice, askConfirm } from "../apps/dialogs";
import { LoadingMail, useToast } from "./ui";
import { t as tr } from "../i18n";
import { ShareToStreams } from "../apps/StreamsApp";
import { AttachmentViewer, canPreview } from "./AttachmentViewer";

const I = { size: 18, strokeWidth: 1.6 } as const;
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
  onReply: (messageId: string, mode: "reply" | "reply_all" | "forward", text?: string) => void;
  /** AI help is available (server set up, organization allows it). */
  ai?: boolean;
  onForwardAsAttachment: (messageIds: string[]) => void;
  onEditDraft: (m: MessageDetail) => void;
  openMenu: (el: HTMLElement, items: MenuItem[]) => void;
  onClose: () => void;
  snoozeItems: (ids: string[]) => MenuItem[];
  /** Opened from a search: mark what matched. */
  highlight?: Matchers | null;
  /** Read-only access to the mailbox: no delete, archive, spam, move, tag, flag or snooze. */
  readOnly?: boolean;
  /** Hide Snooze (e.g. where no snooze choices are available). */
  noSnooze?: boolean;
}

function buildSrcDoc(html: string, allowRemote: boolean): string {
  const csp = `default-src 'none'; form-action 'none'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data: blob:${allowRemote ? " https: http:" : ""};`;
  // Already cleaned on the server; a second layer here: no <meta> (a refresh could send the frame elsewhere) and no <base>.
  html = html.replace(/<\s*(meta|base)\b[^>]*>/gi, "");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank">
<style>body{margin:0;font:13px/1.5 "Segoe UI",system-ui,Arial,sans-serif;color:#1d2330;word-wrap:break-word;overflow-wrap:anywhere}img{max-width:100%;height:auto}blockquote{border-left:2px solid #ccc;margin:0 0 0 4px;padding-left:10px;color:#555}pre{white-space:pre-wrap}mark.rm-hit{background:#ffe58a;color:inherit;border-radius:2px}</style>
</head><body>${html}</body></html>`;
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
    try { await api(`mailboxes/${mailboxId}/messages/${messageId}/rsvp`, { body: { status } }); toast({ text: status === "declined" ? "Declined — the organizer has been notified" : "Response sent and saved to your calendar" }); await load(); }
    catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setBusy(false); }
  };
  const STATUS: Record<string, string> = { accepted: "Going", tentative: "Maybe", declined: "Not going", needs_action: "Not responded" };
  const PS: Record<string, string> = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "maybe", "NEEDS-ACTION": "awaiting" };
  return (
    <div className="invite-card">
      <div className="invite-head"><CalendarDays size={17} strokeWidth={1.6} /><div>
        <div className="invite-kind">{inv.method === "CANCEL" ? "Event cancelled" : inv.method === "REPLY" ? "Invitation response" : inv.method === "COUNTER" ? "New time proposed (see the event in your calendar)" : inv.method === "DECLINECOUNTER" ? "The organizer kept the original time" : "Invitation"}</div>
        <div className="invite-title" style={inv.method === "CANCEL" ? { textDecoration: "line-through" } : undefined}>{inv.title}</div></div></div>
      <div className="invite-row"><Clock size={17} strokeWidth={1.6} />{when}{inv.rrule && <span className="muted"> · repeats</span>}</div>
      {inv.location && <div className="invite-row"><MapPin size={17} strokeWidth={1.6} />{inv.location}</div>}
      {inv.organizer && <div className="invite-row"><UserRound size={17} strokeWidth={1.6} />Organizer: {inv.organizer.name ? `${inv.organizer.name} <${inv.organizer.email}>` : inv.organizer.email}</div>}
      {inv.attendees.length > 0 && <div className="invite-row"><Users size={17} strokeWidth={1.6} /><span>{inv.attendees.map((a) => `${a.name ?? a.email} (${PS[a.partstat]})`).join(", ")}</span></div>}
      {inv.method === "REQUEST" && !inv.isOrganizer && (inv.outdated
        ? <div className="muted">{tr("A newer version of this invitation has been received.")}</div>
        : <div className="row" style={{ marginTop: 6 }}>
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
          if (!s || !en || en <= s) { toast({ text: "The end must be after the start" }); return; }
          setBusy(true);
          try { await api(`mailboxes/${mailboxId}/messages/${messageId}/propose`, { body: { startsAt: s.toISOString(), endsAt: en.toISOString(), comment: proposing.comment || undefined } }); toast({ text: "Your proposal was sent to the organizer" }); setProposing(null); }
          catch (err) { toast({ text: (err as Error).message, kind: "error" }); } finally { setBusy(false); }
        }}>
          <input className="input" style={{ width: "auto" }} type="datetime-local" value={proposing.start} onChange={(e) => setProposing({ ...proposing, start: e.target.value })} />
          <span className="muted">to</span>
          <input className="input" style={{ width: "auto" }} type="datetime-local" value={proposing.end} onChange={(e) => setProposing({ ...proposing, end: e.target.value })} />
          <input className="input" style={{ flex: 1, minWidth: 160 }} placeholder="Note for the organizer (optional)" maxLength={1000} value={proposing.comment} onChange={(e) => setProposing({ ...proposing, comment: e.target.value })} />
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

  return (
    <>
      {hasRemote && !allowRemote && (
        <div className="banner">{tr("Remote images are blocked to protect your privacy.")} <button className="btn" onClick={() => setAllowRemote(true)}>{tr("Show images")}</button></div>
      )}
      <iframe
        ref={frame}
        className="bodyframe"
        title="Message content"
        // No allow-scripts: email HTML can never execute. allow-same-origin only lets the parent measure height.
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals"
        srcDoc={buildSrcDoc(html, allowRemote)}
        style={{ height }}
        // Marks are added to the frame's own document after it loads; a new srcDoc (e.g. Show images) starts clean and is marked again.
        onLoad={() => { const body = frame.current?.contentDocument?.body; if (body) markDom(body, hl?.body); measure(); setTimeout(measure, 300); }}
      />
      {files.length > 0 && (
        <div className="atts">
          {files.map((a) => a.scanStatus === "infected" ? (
            <span key={a.id} className="att att-infected" title="This file contains a virus, so it can't be opened or downloaded"><OctagonAlert {...I} /> {highlight(a.filename, hl?.filename)} <span>{tr("Virus detected")}</span></span>
          ) : canPreview(a) ? (
            <span key={a.id} className="att-chip">
              <button type="button" className="att" title="Preview" onClick={() => setViewing(previewable.indexOf(a))}><Paperclip {...I} /> {highlight(a.filename, hl?.filename)} <span className="muted">{formatSize(a.sizeBytes)}</span></button>
              <a className="att-dl" title="Download" href={`${base}/${a.id}?download=1`}><Download size={15} /></a>
            </span>
          ) : (
            <a key={a.id} className="att" title="Download" href={`${base}/${a.id}?download=1`}><Paperclip {...I} /> {highlight(a.filename, hl?.filename)} <span className="muted">{formatSize(a.sizeBytes)}</span></a>
          ))}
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
      <div><strong>Recalled {fmtDate(at)}.</strong> {r.recalled.length ? `Removed for ${list(r.recalled)}.` : "No copies could be removed."}</div>
      {r.alreadyRead.length > 0 && <div>Already read, so not recalled: {list(r.alreadyRead)}</div>}
      {r.kept.length > 0 && <div>Kept by your organization’s retention rules or a legal hold: {list(r.kept)}</div>}
      {r.outside.length > 0 && <div>Outside your organization, can’t be recalled: {list(r.outside)}</div>}
    </div>
  );
}

export function Reader(p: Props) {
  const toast = useToast();
  const [messages, setMessages] = useState<MessageDetail[] | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showHeaders, setShowHeaders] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [unsubscribing, setUnsubscribing] = useState<MessageDetail | null>(null);
  const [reminding, setReminding] = useState<MessageDetail | null>(null);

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
    }, (e: Error) => !cancelled && setError(e.message));
    return () => { cancelled = true; };
  }, [p.mailboxId, p.messageId, p.conversationId, p.conversationMode, p.reloadKey, trashId, p.prefs.conversation.latestOnTop]);

  useEffect(() => setExpanded(new Set()), [p.messageId]);

  if (error) return <div className="reader"><div className="empty error">{error}</div></div>;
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
    const choice = await askChoice("Unread copies are removed from the mailboxes of people in your organization. "
      + "Copies already read, and mail sent outside your organization, can't be recalled.\n\nShould the people who received it get a short notice that you recalled it?", [
      { value: "notify", label: "Recall and notify them", primary: true },
      { value: "quiet", label: "Recall without a notice" },
    ], { title: "Recall this message?" }); // the dialog has its own Cancel
    if (choice !== "notify" && choice !== "quiet") return;
    const notify = choice === "notify";
    try {
      const r = await api<RecallResult>(`mailboxes/${p.mailboxId}/messages/${msg.id}/recall`, { body: { notify } });
      setMessages((list) => list && list.map((x) => (x.id === msg.id ? { ...x, recalledAt: new Date().toISOString(), recallResult: r } : x)));
      toast({ text: r.recalled.length ? `Recalled from ${r.recalled.length} ${r.recalled.length === 1 ? "person" : "people"}` : "Nothing could be recalled — see the details on the message" });
    } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
  };

  const patch = (id: string, change: Partial<MessageDetail>) => setMessages((list) => list && list.map((x) => (x.id === id ? { ...x, ...change } : x)));
  const muted = Boolean(primary.muted);
  const toggleMute = async () => {
    if (!primary.conversationId) return;
    try {
      const r = await muteConversation(p.mailboxId, primary.conversationId, !muted);
      setMessages((list) => list && list.map((x) => ({ ...x, muted: r.muted })));
      toast({ text: r.muted ? "Conversation muted. New replies will skip your Inbox" : "Conversation unmuted" });
      if (r.muted && r.archived) p.onClose();
    } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
  };
  const canUnsubscribe = (m: MessageDetail) => Boolean(m.unsubscribe && !m.unsubscribe.doneAt && !inSpam);

  // Templates move between template categories; other mail between ordinary folders.
  const ro = Boolean(p.readOnly);
  const deleteForever = async () => {
    if (await askConfirm("Permanently delete this message? This can't be undone.", { title: "Delete forever", ok: "Delete forever", danger: true })) p.onAction([primary.id], { op: "delete_forever" }, "Deleted permanently");
  };
  const moveItems = (copy: boolean): MenuItem[] => (isTemplate ? p.folders.filter((f) => tplFolders.has(f.id) && f.id !== primary.folderId) : mailMoveTargets(p.folders)).map((f) => ({
    label: f.name, onClick: () => p.onAction([primary.id], copy ? { op: "copy", folderId: f.id } : { op: "move", folderId: f.id }, copy ? `Copied to ${f.name}` : `Moved to ${f.name}`),
  }));

  return (
    <div className="reader">
      {shareOpen && <ShareLinksDialog mailboxId={p.mailboxId} messageId={primary.id} subject={primary.subject} canShare onClose={() => setShareOpen(false)} />}
      {p.shared && !isDraft && <Assignment mailboxId={p.mailboxId} message={primary} onChanged={() => setMessages((list) => list && [...list])} />}
      {p.shared && !isDraft && <TeamNotes key={primary.id} mailboxId={p.mailboxId} messageId={primary.id} me={p.userId ?? null} />}
      <div className="reader-toolbar">
        <button className="icon-btn" onClick={p.onClose} title={tr("Close (Esc)")}><X size={16} strokeWidth={1.6} /></button>
        {isDraft ? <button className="btn btn-primary" onClick={() => p.onEditDraft(primary)}><Pencil {...I} />{tr("Edit draft")}</button> : (
          <>
            <button className="btn" onClick={() => p.onReply(primary.id, "reply")} title={tr("Reply (r)")}><CornerUpLeft {...I} />{tr("Reply")}</button>
            <button className="btn" onClick={() => p.onReply(primary.id, "reply_all")} title={tr("Reply all (a)")}><ReplyAll {...I} />{tr("Reply all")}</button>
            <button className="btn" onClick={() => p.onReply(primary.id, "forward")} title={tr("Forward (f)")}><CornerUpRight {...I} />{tr("Forward")}</button>
          </>
        )}
        {!ro && !inTrash && <button className="btn" onClick={() => p.onAction(p.conversationMode ? ids : [primary.id], { op: "trash" }, tr("Moved to Trash"))} title={tr("Delete (#)")}><Trash2 {...I} />{tr("Delete")}</button>}
        {!ro && inTrash && <button className="btn" onClick={() => p.onAction([primary.id], { op: "restore" }, tr("Restored"))}><RotateCcw {...I} />{tr("Restore")}</button>}
        {!ro && (inTrash || inSpam) && <button className="btn btn-danger" onClick={() => void deleteForever()} title={tr("Delete permanently (#)")}>{tr("Delete forever")}</button>}
        {!ro && (!inSpam ? <button className="btn" onClick={() => p.onAction([primary.id], { op: "spam" }, tr("Marked as spam; sender blocked"))}><OctagonAlert {...I} />{tr("Spam")}</button>
          : <button className="btn" onClick={() => p.onAction([primary.id], { op: "not_spam" }, tr("Moved to Inbox"))}><ShieldCheck {...I} />{tr("Not spam")}</button>)}
        {!ro && <button className="btn" onClick={() => p.onAction(ids, primary.isArchived ? { op: "unarchive" } : { op: "archive" }, tr(primary.isArchived ? "Unarchived" : "Archived"))} title={tr("Archive (e)")}>{primary.isArchived ? <><ArchiveRestore {...I} />{tr("Unarchive")}</> : <><Archive {...I} />{tr("Archive")}</>}</button>}
        {!ro && <button className="btn" onClick={(e) => p.openMenu(e.currentTarget, moveItems(false))}><FolderInput {...I} />{tr("Move")}<ChevronDown size={15} /></button>}
        {!ro && <button className="btn" onClick={(e) => p.openMenu(e.currentTarget, [
          ...p.tags.map((t) => ({ label: `${primary.tagIds.includes(t.id) ? "✓ " : ""}${t.name}`, onClick: () => p.onAction([primary.id], primary.tagIds.includes(t.id) ? { op: "tag_remove", tagId: t.id } : { op: "tag_add", tagId: t.id }, tr("Tags updated")) })),
          ...(p.tags.length ? [] : [{ label: tr("No tags yet — create one in the folder pane"), disabled: true }]),
        ])}><TagIcon {...I} />{tr("Tag")}<ChevronDown size={15} /></button>}
        {!ro && !p.noSnooze && <button className="btn" onClick={(e) => p.openMenu(e.currentTarget, p.snoozeItems([primary.id]))}><Clock {...I} />{tr("Snooze")}<ChevronDown size={15} /></button>}
        <button className="btn" onClick={(e) => p.openMenu(e.currentTarget, [
          { label: tr("Mark as unread"), onClick: () => p.onAction([primary.id], { op: "mark_unread" }, tr("Marked as unread")) },
          ...(ro ? [] : [
            { label: tr("Flag: Important"), onClick: () => p.onAction([primary.id], { op: "flag", flag: "important" }, tr("Flagged")) },
            { label: tr("Flag: Info"), onClick: () => p.onAction([primary.id], { op: "flag", flag: "info" }, tr("Flagged")) },
            { label: tr("Flag: Follow-up"), onClick: () => p.onAction([primary.id], { op: "flag", flag: "followup" }, tr("Flagged")) },
            { label: tr("Clear flag"), onClick: () => p.onAction([primary.id], { op: "flag", flag: "none" }, tr("Flag cleared")) },
            { divider: true, label: "" },
          ] as MenuItem[]),
          ...(isDraft ? [] : [{ label: tr("Forward as attachment"), onClick: () => p.onForwardAsAttachment([primary.id]) }]),
          ...(!isDraft && primary.direction === "outbound" ? [{ label: tr(primary.replyReminder?.status === "pending" ? "Change reply reminder…" : "Remind me if no reply…"), onClick: () => setReminding(primary) }] : []),
          ...(!ro && !isDraft && primary.conversationId ? [{ label: tr(muted ? "Unmute conversation" : "Mute conversation"), onClick: () => void toggleMute() }] : []),
          ...(canUnsubscribe(primary) ? [{ label: tr("Unsubscribe…"), onClick: () => setUnsubscribing(primary) }] : []),
          ...(canRecall(primary, folder?.kind) ? [{ label: tr("Recall message…"), onClick: () => void recall(primary) }] : []),
          ...(isDraft ? [] : [{ label: tr("Share link…"), onClick: () => setShareOpen(true) }]),
          ...(ro ? [] : [{ label: tr("Copy to folder…"), onClick: () => setTimeout(() => p.openMenu(document.querySelector(".reader-toolbar") as HTMLElement, moveItems(true)), 0) }]),
          { label: tr("Add to ToDo"), onClick: () => void api(`mailboxes/${p.mailboxId}/messages/${primary.id}/to-task`, { method: "POST" }).then(() => toast({ text: tr("Added to ToDo") }), (e: Error) => toast({ text: e.message, kind: "error" })) },
          { label: tr("Share to Streams…"), onClick: () => setSharing(true) },
          { label: tr("Add as note"), onClick: () => void api(`mailboxes/${p.mailboxId}/messages/${primary.id}/to-note`, { method: "POST" }).then(() => toast({ text: tr("Saved to Notes") }), (e: Error) => toast({ text: e.message, kind: "error" })) },
          { label: tr("Print"), onClick: () => void printPage(`/api/mailboxes/${p.mailboxId}/messages/${primary.id}/printable`).catch((e: Error) => toast({ text: e.message, kind: "error" })) },
          ...(messages.length > 1 ? [{ label: tr("Print conversation ({n})", { n: messages.length }), onClick: () => void printPage(`/api/mailboxes/${p.mailboxId}/messages/${primary.id}/printable?conversation=1`).catch((e: Error) => toast({ text: e.message, kind: "error" })) }] : []),
          { label: tr("Save as HTML"), onClick: () => { window.location.href = `/api/mailboxes/${p.mailboxId}/messages/${primary.id}/printable?download=1${messages.length > 1 ? "&conversation=1" : ""}`; } },
          ...(typeof window !== "undefined" && window.location.pathname === "/mail" ? [{ label: tr("Open in new window"), onClick: () => window.open(`/mail/message?mb=${encodeURIComponent(p.mailboxId)}&id=${encodeURIComponent(primary.id)}`, "_blank", "popup,width=960,height=820") }] : []),
          { label: tr("Show original"), onClick: () => window.open(`/api/mailboxes/${p.mailboxId}/messages/${primary.id}/original`, "_blank", "noopener") },
          { label: tr("Download (.eml)"), onClick: () => { window.location.href = `/api/mailboxes/${p.mailboxId}/messages/${primary.id}/original?download=1`; } },
          { label: tr(showHeaders === primary.id ? "Hide headers" : "Show headers"), onClick: () => setShowHeaders(showHeaders === primary.id ? null : primary.id) },
        ])} title={tr("More actions")}><MoreHorizontal {...I} /></button>
      </div>
      {muted && !isDraft && <div className="banner" style={{ margin: "8px 16px 0" }}><BellOff {...I} />{tr("This conversation is muted. New replies skip your Inbox unless they are sent to you alone.")} <button className="btn" onClick={() => void toggleMute()}>{tr("Unmute")}</button></div>}
      <div className="msg" style={{ borderBottom: 0, paddingBottom: 0 }}>
        <h2>{primary.subject ? highlight(primary.subject, p.highlight?.subject) : tr("(no subject)")} {primary.tagIds.map((t) => tagById.get(t)).filter(Boolean).map((t) => <span key={t!.id} className="chip" style={{ background: t!.color }}>{t!.name}</span>)}</h2>
      </div>
      {p.ai && !isDraft && <AiReaderPanel key={primary.id} mailboxId={p.mailboxId} messageId={primary.id} onReply={(text) => p.onReply(primary.id, "reply", text)} />}
      {messages.map((m) => {
        const open = expanded.has(m.id) || messages.length === 1;
        const toggle = (id: string) => { if (messages.length > 1) setExpanded((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; }); };
        return (
          <article className="msg" key={m.id}>
            <div className="hdr" onClick={() => toggle(m.id)}
              {...(messages.length > 1 ? { role: "button", tabIndex: 0, "aria-expanded": open, onKeyDown: (e: React.KeyboardEvent) => { if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); toggle(m.id); } } } : {})} style={{ cursor: messages.length > 1 ? "pointer" : "default" }}>
              <SenderAvatar m={m} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div><strong>{displayFrom(m)}</strong> {m.fromName && <span className="muted">&lt;{m.fromAddress}&gt;</span>}
                  {open && canUnsubscribe(m) && <button type="button" className="unsub-link" onClick={(e) => { e.stopPropagation(); setUnsubscribing(m); }}><MailMinus size={13} />{tr("Unsubscribe")}</button>}
                  {open && m.unsubscribe?.doneAt && !inSpam && <span className="muted" style={{ fontSize: 11, marginLeft: 8 }} title={`Unsubscribed ${fmtDate(m.unsubscribe.doneAt)}`}>{tr("Unsubscribed")}</span>}
                </div>
                {open ? (
                  <div className="muted" style={{ fontSize: 10 }}>
                    To: {m.toList.map((a) => a.name || a.address).join(", ") || "—"}
                    {m.ccList.length > 0 && <> · Cc: {m.ccList.map((a) => a.name || a.address).join(", ")}</>}
                    {m.bccList.length > 0 && <> · Bcc: {m.bccList.map((a) => a.address).join(", ")}</>}
                  </div>
                ) : <div className="collapsed-body">{m.snippet}</div>}
              </div>
              <div className="muted" style={{ fontSize: 10, whiteSpace: "nowrap" }}>{fmtDate(m.sentAt ?? m.receivedAt)}</div>
            </div>
            {open && (
              <>
                {m.folderId === p.folders.find((f) => f.kind === "spam")?.id && m.spamScore !== null && <div className="banner"><AlertTriangle {...I} />{tr("This message was classified as spam (score {score}). Links and images may be unsafe.", { score: m.spamScore.toFixed(1) })}</div>}
                {m.authResults?.dmarc === "fail" && m.authResults.dmarcOverride?.startsWith("arc:") && <div className="banner"><ShieldCheck {...I} />{tr("Changed in transit by {forwarder}, a forwarder your organization trusts. It confirmed the original sender was authentic.", { forwarder: m.authResults.dmarcOverride.slice(4) })}</div>}
                {m.authResults?.dmarc === "fail" && !m.authResults.dmarcOverride && <div className="banner error"><AlertTriangle {...I} />{tr("This sender failed DMARC authentication — it may be impersonating the domain shown.")}</div>}
                <SmimeBanner m={m} /><PgpBanner m={m} />{m.confidential && m.direction !== "inbound" && <ConfidentialBanner m={m} mailboxId={p.mailboxId} />}
                {m.deliveries.some((d) => d.state === "bounced" || d.state === "failed") && <div className="banner error">{tr("Delivery failed for: {recipients}", { recipients: m.deliveries.filter((d) => d.state === "bounced" || d.state === "failed").map((d) => `${d.recipient} (${d.lastError ?? d.state})`).join("; ") })}</div>}
                {m.deliveries.some((d) => d.state === "deferred") && (
                  <div className="banner" style={{ display: "block" }} role="status">
                    {m.deliveries.filter((d) => d.state === "deferred").map((d) => (
                      <div key={d.recipient}><AlertTriangle size={14} strokeWidth={1.6} style={{ verticalAlign: "-2px", marginRight: 6 }} />{d.lastError ? tr("Delivery delayed for {recipient}: {error} — still retrying.", { recipient: d.recipient, error: d.lastError }) : tr("Delivery delayed for {recipient} — still retrying.", { recipient: d.recipient })}</div>
                    ))}
                  </div>
                )}
                {m.deliveries.some((d) => d.state === "queued" || d.state === "sending") && <div className="banner">Sending to {m.deliveries.filter((d) => d.state === "queued" || d.state === "sending").map((d) => d.recipient).join(", ")}…</div>}
                {m.scheduledSendAt && <div className="banner">Scheduled to send {fmtDate(m.scheduledSendAt)}{m.sendRepeat && <> · repeats {REPEAT_LABEL[m.sendRepeat.freq]}{m.sendRepeat.endsOn ? ` until ${m.sendRepeat.endsOn}` : m.sendRepeat.remaining !== undefined ? ` (${m.sendRepeat.remaining} more after this)` : ""}. Cancel sending to stop the series.</>}</div>}
                {m.recalledAt && m.recallResult && <RecallBanner at={m.recalledAt} r={m.recallResult} />}
                {m.replyReminder?.status === "pending" && <div className="banner"><BellRing {...I} />If nobody replies by {fmtDate(m.replyReminder.remindAt)}, you’ll be reminded. <button className="btn" onClick={() => setReminding(m)}>Change</button></div>}
                {m.replyReminder?.status === "reminded" && <div className="banner"><BellRing {...I} />Nobody had replied by {fmtDate(m.replyReminder.remindAt)}, so you were reminded.</div>}
                {showHeaders === m.id && (
                  <pre className="banner" style={{ whiteSpace: "pre-wrap", display: "block", maxHeight: 300, overflow: "auto", fontSize: 9 }}>
                    {(m.headers ?? []).map(([, line]) => line).join("\n") || "No stored headers (message composed here)."}
                  </pre>
                )}
                {m.attachments.some((a) => /^(text\/calendar|application\/ics)/i.test(a.contentType) || /\.ics$/i.test(a.filename)) && <InvitationCard mailboxId={p.mailboxId} messageId={m.id} />}
                <MessageBody hl={p.highlight} mailboxId={p.mailboxId} m={m} prefs={p.prefs} />
              </>
            )}
          </article>
        );
      })}
      {unsubscribing && <UnsubscribeDialog mailboxId={p.mailboxId} m={unsubscribing} onClose={() => setUnsubscribing(null)}
        onDone={(doneAt) => { const key = unsubscribing.unsubscribe!.listKey; setMessages((list) => list && list.map((x) => (x.unsubscribe?.listKey === key ? { ...x, unsubscribe: { ...x.unsubscribe, doneAt } } : x))); }} />}
      {reminding && <ReplyReminderDialog mailboxId={p.mailboxId} m={reminding} onClose={() => setReminding(null)} onSaved={(r) => patch(reminding.id, { replyReminder: r })} />}
      {sharing && <ShareToStreams mailboxId={p.mailboxId} messageId={primary.id} subject={primary.subject} onClose={() => setSharing(false)} />}
    </div>
  );
}

const REPEAT_LABEL = { daily: "every day", weekdays: "every weekday", weekly: "every week", monthly: "every month" } as const;

/** Prints server-built printable HTML from a hidden frame: same-origin (so print() can be called) but no scripts. */
async function printPage(url: string) {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw new Error(res.status === 401 ? "Please sign in again" : "Couldn't prepare the message for printing");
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
        try { await api(`mailboxes/${mailboxId}/messages/${m.id}/confidential/revoke`, { method: "POST" }); setRevokedAt(new Date().toISOString()); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); }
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
  if (req && !s) return <div className="banner"><ShieldCheck {...I} />{req.encrypt ? "Sent encrypted" : ""}{req.encrypt && req.sign ? " and " : ""}{req.sign ? (req.encrypt ? "signed" : "Sent with your digital signature") : ""} (S/MIME).</div>;
  const enc = s!.encrypted, sig = s!.signed;
  const who = sig?.signer ? `${sig.signer.name}${sig.signer.emails.length ? ` <${sig.signer.emails[0]}>` : ""}` : "";
  return (
    <>
      {enc && (enc.decrypted
        ? <div className="banner"><ShieldCheck {...I} />Encrypted with S/MIME: only the recipients could read it.</div>
        : <div className="banner error"><AlertTriangle {...I} />This message is encrypted and couldn&apos;t be opened: {enc.reason ?? "no matching certificate"}. Import the certificate it was encrypted for in Settings → S/MIME.</div>)}
      {sig?.revocation === "revoked" && <div className="banner error"><AlertTriangle {...I} />Signed by {who}, but that certificate was revoked by {sig.signer?.issuer}: don&apos;t trust this signature.</div>}
      {sig && sig.revocation !== "revoked" && (!sig.valid
        ? <div className="banner error"><AlertTriangle {...I} />The digital signature isn&apos;t valid: {sig.reason ?? "it doesn't match the message"}. The message may have been changed.</div>
        : !sig.fromMatches
          ? <div className="banner error"><AlertTriangle {...I} />Signed by {who}, not by the sender shown. Be careful.</div>
          : sig.trusted
            ? <div className="banner"><ShieldCheck {...I} />Digitally signed by {who}, certified by {sig.signer?.issuer}. The message wasn&apos;t changed.</div>
            : <div className="banner"><AlertTriangle {...I} />Signed by {who}, but the certificate is from an authority Relaymail doesn&apos;t know ({sig.signer?.issuer}). The message wasn&apos;t changed since it was signed.</div>)}
    </>
  );
}

function SenderAvatar({ m }: { m: MessageDetail }) {
  const [failed, setFailed] = useState(false);
  const domain = m.fromAddress?.slice(m.fromAddress.lastIndexOf("@") + 1);
  if (m.brandLogo && !failed) {
    return <img className="avatar" src={m.brandLogo} alt="" title={`Brand logo of ${domain}, verified sender`} width={40} height={40} referrerPolicy="no-referrer" onError={() => setFailed(true)} style={{ width: 40, height: 40, padding: 0, objectFit: "cover", background: "#fff" }} />;
  }
  return <div className="avatar" aria-hidden style={{ width: 40, height: 40 }}>{displayFrom(m).slice(0, 1).toUpperCase()}</div>;
}
