"use client";
import { useEffect, useRef, useState } from "react";
import { CalendarDays, Check, CircleHelp, MapPin, UserRound, Users } from "lucide-react";
import { AlertTriangle, Archive, ArchiveRestore, ChevronDown, Clock, CornerUpLeft, CornerUpRight, FolderInput, MoreHorizontal, OctagonAlert, Paperclip, Pencil, ReplyAll, RotateCcw, ShieldCheck, Tag as TagIcon, Trash2, X } from "lucide-react";
import { api } from "../api";
import { useToast } from "./ui";
import { ShareToStreams } from "../apps/StreamsApp";

const I = { size: 18, strokeWidth: 1.6 } as const;
import { displayFrom, formatSize, type Action, type Folder, type MessageDetail, type Preferences, type Tag } from "./types";
import type { MenuItem } from "./ui";
import { fmt as fmtDate, regionNow } from "../time";

interface Props {
  mailboxId: string;
  messageId: string;
  conversationId: string | null;
  conversationMode: boolean;
  folders: Folder[];
  tags: Tag[];
  prefs: Preferences;
  reloadKey: number;
  onAction: (ids: string[], action: Action, label: string) => void;
  onReply: (messageId: string, mode: "reply" | "reply_all" | "forward") => void;
  onEditDraft: (m: MessageDetail) => void;
  openMenu: (el: HTMLElement, items: MenuItem[]) => void;
  onClose: () => void;
  snoozeItems: (ids: string[]) => MenuItem[];
}

function buildSrcDoc(html: string, allowRemote: boolean): string {
  const csp = `default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src 'self' data: blob:${allowRemote ? " https: http:" : ""};`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><base target="_blank">
<style>body{margin:0;font:13px/1.5 "Segoe UI",system-ui,Arial,sans-serif;color:#1d2330;word-wrap:break-word;overflow-wrap:anywhere}img{max-width:100%;height:auto}blockquote{border-left:2px solid #ccc;margin:0 0 0 4px;padding-left:10px;color:#555}pre{white-space:pre-wrap}</style>
</head><body>${html}</body></html>`;
}

export function InvitationCard({ mailboxId, messageId }: { mailboxId: string; messageId: string }) {
  const toast = useToast();
  const [inv, setInv] = useState<Invitation | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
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
    catch (e) { toast({ text: (e as Error).message }); } finally { setBusy(false); }
  };
  const STATUS: Record<string, string> = { accepted: "Going", tentative: "Maybe", declined: "Not going", needs_action: "Not responded" };
  const PS: Record<string, string> = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "maybe", "NEEDS-ACTION": "awaiting" };
  return (
    <div className="invite-card">
      <div className="invite-head"><CalendarDays size={17} strokeWidth={1.6} /><div>
        <div className="invite-kind">{inv.method === "CANCEL" ? "Event cancelled" : inv.method === "REPLY" ? "Invitation response" : "Invitation"}</div>
        <div className="invite-title" style={inv.method === "CANCEL" ? { textDecoration: "line-through" } : undefined}>{inv.title}</div></div></div>
      <div className="invite-row"><Clock size={17} strokeWidth={1.6} />{when}{inv.rrule && <span className="muted"> · repeats</span>}</div>
      {inv.location && <div className="invite-row"><MapPin size={17} strokeWidth={1.6} />{inv.location}</div>}
      {inv.organizer && <div className="invite-row"><UserRound size={17} strokeWidth={1.6} />Organizer: {inv.organizer.name ? `${inv.organizer.name} <${inv.organizer.email}>` : inv.organizer.email}</div>}
      {inv.attendees.length > 0 && <div className="invite-row"><Users size={17} strokeWidth={1.6} /><span>{inv.attendees.map((a) => `${a.name ?? a.email} (${PS[a.partstat]})`).join(", ")}</span></div>}
      {inv.method === "REQUEST" && !inv.isOrganizer && (inv.outdated
        ? <div className="muted">A newer version of this invitation has been received.</div>
        : <div className="row" style={{ marginTop: 6 }}>
            <span className="muted">{inv.myStatus && inv.myStatus !== "needs_action" ? `Your response: ${STATUS[inv.myStatus]}` : "Going?"}</span>
            <button className={`btn${inv.myStatus === "accepted" ? " btn-primary" : ""}`} disabled={busy} onClick={() => void answer("accepted")}><Check size={17} strokeWidth={1.6} />Yes</button>
            <button className={`btn${inv.myStatus === "tentative" ? " btn-primary" : ""}`} disabled={busy} onClick={() => void answer("tentative")}><CircleHelp size={17} strokeWidth={1.6} />Maybe</button>
            <button className={`btn${inv.myStatus === "declined" ? " btn-primary" : ""}`} disabled={busy} onClick={() => void answer("declined")}><X size={17} strokeWidth={1.6} />No</button>
          </div>)}
      {inv.method === "CANCEL" && <div className="muted">The organizer cancelled this event; it has been removed from your calendar.</div>}
    </div>
  );
}

interface Invitation {
  method: "REQUEST" | "REPLY" | "CANCEL" | null; uid: string; title: string; description: string; location: string; startsAt: string; endsAt: string; allDay: boolean; rrule: string | null;
  organizer: { email: string; name?: string } | null; attendees: { email: string; name?: string; partstat: string }[]; myStatus: string | null; inCalendar: boolean; isOrganizer: boolean; outdated: boolean;
}

function MessageBody({ mailboxId, m, prefs }: { mailboxId: string; m: MessageDetail; prefs: Preferences }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [allowRemote, setAllowRemote] = useState(prefs.reading.remoteImages === "always");
  const [height, setHeight] = useState(120);
  const byCid = new Map(m.attachments.filter((a) => a.contentId).map((a) => [a.contentId!.replace(/^<|>$/g, ""), a.id]));
  let html = m.htmlBody ?? `<pre>${(m.textBody ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`;
  html = html.replace(/src="cid:([^"]+)"/gi, (_s, cid: string) => {
    const id = byCid.get(cid);
    return id ? `src="/api/mailboxes/${mailboxId}/attachments/${id}"` : 'src=""';
  });
  const hasRemote = /<img[^>]+src="https?:/i.test(html);

  const measure = () => {
    const doc = frame.current?.contentDocument;
    if (doc?.body) setHeight(Math.max(60, doc.documentElement.scrollHeight + 8));
  };

  return (
    <>
      {hasRemote && !allowRemote && (
        <div className="banner">Remote images are blocked to protect your privacy. <button className="btn" onClick={() => setAllowRemote(true)}>Show images</button></div>
      )}
      <iframe
        ref={frame}
        className="bodyframe"
        title="Message content"
        // No allow-scripts: email HTML can never execute. allow-same-origin only lets the parent measure height.
        sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals"
        srcDoc={buildSrcDoc(html, allowRemote)}
        style={{ height }}
        onLoad={() => { measure(); setTimeout(measure, 300); }}
      />
      {m.attachments.filter((a) => !a.isInline).length > 0 && (
        <div className="atts">
          {m.attachments.filter((a) => !a.isInline).map((a) => (
            <a key={a.id} className="att" href={`/api/mailboxes/${mailboxId}/attachments/${a.id}?download=1`}><Paperclip {...I} /> {a.filename} <span className="muted">{formatSize(a.sizeBytes)}</span></a>
          ))}
        </div>
      )}
    </>
  );
}

export function Reader(p: Props) {
  const toast = useToast();
  const [messages, setMessages] = useState<MessageDetail[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showHeaders, setShowHeaders] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    const load = p.conversationMode && p.conversationId
      ? api<MessageDetail[]>(`mailboxes/${p.mailboxId}/conversations/${p.conversationId}`)
      : api<MessageDetail>(`mailboxes/${p.mailboxId}/messages/${p.messageId}`).then((m) => [m]);
    load.then((list) => {
      if (cancelled) return;
      const trash = p.folders.find((f) => f.kind === "trash")?.id;
      const current = list.find((x) => x.id === p.messageId);
      // Hide trashed messages from a conversation unless we are looking at Trash.
      const visible = list.filter((x) => x.folderId !== trash || current?.folderId === trash);
      const ordered = p.prefs.conversation.latestOnTop ? [...visible].reverse() : visible;
      setMessages(ordered);
      setExpanded((prev) => (prev.size ? prev : new Set([p.messageId, ...visible.filter((x) => !x.isRead).map((x) => x.id)])));
    }, (e: Error) => !cancelled && setError(e.message));
    return () => { cancelled = true; };
  }, [p.mailboxId, p.messageId, p.conversationId, p.conversationMode, p.reloadKey, p.folders, p.prefs.conversation.latestOnTop]);

  useEffect(() => setExpanded(new Set()), [p.messageId]);

  if (error) return <div className="reader"><div className="empty error">{error}</div></div>;
  if (!messages) return <div className="reader"><div className="empty">Loading…</div></div>;
  const primary = messages.find((m) => m.id === p.messageId) ?? messages[0]!;
  const folder = p.folders.find((f) => f.id === primary.folderId);
  const ids = messages.map((m) => m.id);
  const inTrash = folder?.kind === "trash";
  const inSpam = folder?.kind === "spam";
  const isDraft = folder?.kind === "drafts" || folder?.kind === "templates";
  const tagById = new Map(p.tags.map((t) => [t.id, t]));

  const moveItems = (copy: boolean): MenuItem[] => p.folders.filter((f) => !["drafts", "outbox", "templates", "snoozed"].includes(f.kind)).map((f) => ({
    label: f.name, onClick: () => p.onAction([primary.id], copy ? { op: "copy", folderId: f.id } : { op: "move", folderId: f.id }, copy ? `Copied to ${f.name}` : `Moved to ${f.name}`),
  }));

  return (
    <div className="reader">
      <div className="reader-toolbar">
        <button className="icon-btn" onClick={p.onClose} title="Close (Esc)"><X size={16} strokeWidth={1.6} /></button>
        {isDraft ? <button className="btn btn-primary" onClick={() => p.onEditDraft(primary)}><Pencil {...I} />Edit draft</button> : (
          <>
            <button className="btn" onClick={() => p.onReply(primary.id, "reply")} title="Reply (r)"><CornerUpLeft {...I} />Reply</button>
            <button className="btn" onClick={() => p.onReply(primary.id, "reply_all")} title="Reply all (a)"><ReplyAll {...I} />Reply all</button>
            <button className="btn" onClick={() => p.onReply(primary.id, "forward")} title="Forward (f)"><CornerUpRight {...I} />Forward</button>
          </>
        )}
        {!inTrash && <button className="btn" onClick={() => p.onAction(p.conversationMode ? ids : [primary.id], { op: "trash" }, "Moved to Trash")} title="Delete (#)"><Trash2 {...I} />Delete</button>}
        {inTrash && <button className="btn" onClick={() => p.onAction([primary.id], { op: "restore" }, "Restored")}><RotateCcw {...I} />Restore</button>}
        {(inTrash || inSpam) && <button className="btn btn-danger" onClick={() => p.onAction([primary.id], { op: "delete_forever" }, "Deleted permanently")}>Delete forever</button>}
        {!inSpam ? <button className="btn" onClick={() => p.onAction([primary.id], { op: "spam" }, "Marked as spam; sender blocked")}><OctagonAlert {...I} />Spam</button>
          : <button className="btn" onClick={() => p.onAction([primary.id], { op: "not_spam" }, "Moved to Inbox")}><ShieldCheck {...I} />Not spam</button>}
        <button className="btn" onClick={() => p.onAction(ids, primary.isArchived ? { op: "unarchive" } : { op: "archive" }, primary.isArchived ? "Unarchived" : "Archived")} title="Archive (e)">{primary.isArchived ? <><ArchiveRestore {...I} />Unarchive</> : <><Archive {...I} />Archive</>}</button>
        <button className="btn" onClick={(e) => p.openMenu(e.currentTarget, moveItems(false))}><FolderInput {...I} />Move<ChevronDown size={15} /></button>
        <button className="btn" onClick={(e) => p.openMenu(e.currentTarget, [
          ...p.tags.map((t) => ({ label: `${primary.tagIds.includes(t.id) ? "✓ " : ""}${t.name}`, onClick: () => p.onAction([primary.id], primary.tagIds.includes(t.id) ? { op: "tag_remove", tagId: t.id } : { op: "tag_add", tagId: t.id }, "Tags updated") })),
          ...(p.tags.length ? [] : [{ label: "No tags yet — create one in the folder pane", disabled: true }]),
        ])}><TagIcon {...I} />Tag<ChevronDown size={15} /></button>
        <button className="btn" onClick={(e) => p.openMenu(e.currentTarget, p.snoozeItems([primary.id]))}><Clock {...I} />Snooze<ChevronDown size={15} /></button>
        <button className="btn" onClick={(e) => p.openMenu(e.currentTarget, [
          { label: "Mark as unread", onClick: () => p.onAction([primary.id], { op: "mark_unread" }, "Marked as unread") },
          { label: "Flag: Important", onClick: () => p.onAction([primary.id], { op: "flag", flag: "important" }, "Flagged") },
          { label: "Flag: Info", onClick: () => p.onAction([primary.id], { op: "flag", flag: "info" }, "Flagged") },
          { label: "Flag: Follow-up", onClick: () => p.onAction([primary.id], { op: "flag", flag: "followup" }, "Flagged") },
          { label: "Clear flag", onClick: () => p.onAction([primary.id], { op: "flag", flag: "none" }, "Flag cleared") },
          { divider: true, label: "" },
          { label: "Copy to folder…", onClick: () => setTimeout(() => p.openMenu(document.querySelector(".reader-toolbar") as HTMLElement, moveItems(true)), 0) },
          { label: "Add to ToDo", onClick: () => void api(`mailboxes/${p.mailboxId}/messages/${primary.id}/to-task`, { method: "POST" }).then(() => toast({ text: "Added to ToDo" }), (e: Error) => toast({ text: e.message })) },
          { label: "Share to Streams…", onClick: () => setSharing(true) },
          { label: "Add as note", onClick: () => void api(`mailboxes/${p.mailboxId}/messages/${primary.id}/to-note`, { method: "POST" }).then(() => toast({ text: "Saved to Notes" }), (e: Error) => toast({ text: e.message })) },
          { label: "Print", onClick: () => (document.querySelector(".bodyframe") as HTMLIFrameElement | null)?.contentWindow?.print() },
          { label: "Show original", onClick: () => window.open(`/api/mailboxes/${p.mailboxId}/messages/${primary.id}/original`, "_blank", "noopener") },
          { label: "Download (.eml)", onClick: () => { window.location.href = `/api/mailboxes/${p.mailboxId}/messages/${primary.id}/original?download=1`; } },
          { label: showHeaders === primary.id ? "Hide headers" : "Show headers", onClick: () => setShowHeaders(showHeaders === primary.id ? null : primary.id) },
        ])} title="More actions"><MoreHorizontal {...I} /></button>
      </div>
      <div className="msg" style={{ borderBottom: 0, paddingBottom: 0 }}>
        <h2>{primary.subject || "(no subject)"} {primary.tagIds.map((t) => tagById.get(t)).filter(Boolean).map((t) => <span key={t!.id} className="chip" style={{ background: t!.color }}>{t!.name}</span>)}</h2>
      </div>
      {messages.map((m) => {
        const open = expanded.has(m.id) || messages.length === 1;
        return (
          <article className="msg" key={m.id}>
            <div className="hdr" onClick={() => messages.length > 1 && setExpanded((s) => { const n = new Set(s); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; })} style={{ cursor: messages.length > 1 ? "pointer" : "default" }}>
              <div className="avatar" aria-hidden style={{ width: 40, height: 40 }}>{displayFrom(m).slice(0, 1).toUpperCase()}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div><strong>{displayFrom(m)}</strong> {m.fromName && <span className="muted">&lt;{m.fromAddress}&gt;</span>}</div>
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
                {m.folderId === p.folders.find((f) => f.kind === "spam")?.id && m.spamScore !== null && <div className="banner"><AlertTriangle {...I} />This message was classified as spam (score {m.spamScore.toFixed(1)}). Links and images may be unsafe.</div>}
                {m.authResults?.dmarc === "fail" && <div className="banner error"><AlertTriangle {...I} />This sender failed DMARC authentication — it may be impersonating the domain shown.</div>}
                {m.deliveries.some((d) => d.state === "bounced" || d.state === "failed") && <div className="banner error">Delivery failed for: {m.deliveries.filter((d) => d.state === "bounced" || d.state === "failed").map((d) => `${d.recipient} (${d.lastError ?? d.state})`).join("; ")}</div>}
                {m.deliveries.some((d) => d.state === "deferred" || d.state === "queued" || d.state === "sending") && <div className="banner">Delivery in progress for {m.deliveries.filter((d) => ["deferred", "queued", "sending"].includes(d.state)).map((d) => d.recipient).join(", ")}</div>}
                {m.scheduledSendAt && <div className="banner">Scheduled to send {fmtDate(m.scheduledSendAt)}</div>}
                {showHeaders === m.id && (
                  <pre className="banner" style={{ whiteSpace: "pre-wrap", display: "block", maxHeight: 300, overflow: "auto", fontSize: 9 }}>
                    {(m.headers ?? []).map(([, line]) => line).join("\n") || "No stored headers (message composed here)."}
                  </pre>
                )}
                {m.attachments.some((a) => /^(text\/calendar|application\/ics)/i.test(a.contentType) || /\.ics$/i.test(a.filename)) && <InvitationCard mailboxId={p.mailboxId} messageId={m.id} />}
                <MessageBody mailboxId={p.mailboxId} m={m} prefs={p.prefs} />
              </>
            )}
          </article>
        );
      })}
      {sharing && <ShareToStreams mailboxId={p.mailboxId} messageId={primary.id} subject={primary.subject} onClose={() => setSharing(false)} />}
    </div>
  );
}
