"use client";
/**
 * Notification centre (bell in the top bar): reminders, invitation replies, Streams
 * mentions and new mail since the panel was last opened.
 */
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { api } from "../api";
import { fmtSmart } from "../time";
import { askConfirm, errText } from "../apps/dialogs";
import { useToast } from "./ui";
import { t as tr } from "../i18n";
import { translateServerMessage } from "../apps/server-messages";

export type Note = { id: string; kind?: string; title: string; body: string | null; link: string | null; readAt: string | null; createdAt?: string };
export type RecentMail = { from: string; subject: string; folderId: string; messageId?: string };

export function NotificationPanel({ notes, recent, onReload, onOpenNote, onOpenMail, onClose }: {
  notes: Note[]; recent: RecentMail[]; onReload: () => void;
  onOpenNote: (n: Note) => void; onOpenMail: (m: RecentMail) => void; onClose: () => void;
}) {
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const [older, setOlder] = useState<Note[]>([]);
  const [end, setEnd] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  /** The panel closed because something in it was opened (a message, an event): that takes focus, not the bell. */
  const opened = useRef(false);
  useEffect(() => {
    // The bell toggles the panel itself, so a press on it isn't "outside".
    // Nor is a press in a dialog opened from the panel ("Clear all notifications?").
    const away = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as Element).closest?.("[data-notif-toggle], [aria-modal='true']")) onClose(); };
    // Esc closes only the panel (captured first, so the mail shortcuts don't also close the open message) and the bell gets focus back.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault(); e.stopPropagation();
      onClose();
      document.querySelector<HTMLElement>("[data-notif-toggle]")?.focus();
    };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc, true);
    return () => { window.removeEventListener("mousedown", away); window.removeEventListener("keydown", esc, true); };
  }, [onClose]);
  // Focus moves into the panel when it opens (its heading, so the first press of Tab reaches the filters), and back
  // to the bell when it's dismissed (Esc, a click outside, the bell), unless the person has meanwhile moved on to
  // something else. Not when it closed because something in it was opened: focus belongs to what opened.
  const headRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headRef.current?.focus();
    const panel = ref.current;
    return () => {
      const a = document.activeElement;
      if (!opened.current && (!a || a === document.body || panel?.contains(a))) document.querySelector<HTMLElement>("[data-notif-toggle]")?.focus();
    };
  }, []);

  const all = [...notes, ...older.filter((o) => !notes.some((n) => n.id === o.id))];
  const shown = filter === "unread" ? all.filter((n) => !n.readAt) : all;
  const unread = all.filter((n) => !n.readAt).length;
  const toast = useToast();
  const loadOlder = async () => {
    const last = all[all.length - 1];
    if (!last?.createdAt) return;
    try {
      const more = await api<Note[]>(`notifications?before=${encodeURIComponent(last.createdAt)}`);
      setOlder((o) => [...o, ...more]);
      if (more.length < 30) setEnd(true);
    } catch (e) { toast({ text: tr("Couldn't load older notifications: {error}", { error: errText(e) }), kind: "error" }); }
  };
  const open = async (n: Note) => {
    if (!n.readAt) await api(`notifications/${n.id}/read`, { method: "POST" }).catch(() => undefined);
    onReload();
    opened.current = true;
    onOpenNote(n);
    onClose();
  };
  const dismiss = async (n: Note) => {
    try { await api(`notifications/${n.id}`, { method: "DELETE" }); } catch (e) { toast({ text: errText(e), kind: "error" }); return; }
    setOlder((o) => o.filter((x) => x.id !== n.id));
    onReload();
  };

  return (
    <div ref={ref} className="notif-panel" role="dialog" aria-labelledby="notif-panel-head">
      <div className="notif-head">
        <h2 id="notif-panel-head" ref={headRef} tabIndex={-1} style={{ font: "inherit", fontWeight: 600, margin: 0, outline: "none" }}>{tr("Notifications")}</h2>
        <div className="row" style={{ gap: 4 }}>
          {(["all", "unread"] as const).map((f) => <button key={f} className={`btn btn-ghost${filter === f ? " active" : ""}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f === "all" ? tr("All") : unread ? tr("Unread ({n})", { n: unread }) : tr("Unread")}</button>)}
        </div>
      </div>
      <div className="notif-list">
        {recent.length > 0 && filter === "all" && (
          <>
            <div className="notif-section">{tr("New mail")}</div>
            {recent.map((m, i) => (
              <button key={i} className="notif-item unread" onClick={() => { opened.current = true; onOpenMail(m); onClose(); }}>
                <span className="dot" aria-hidden /><span className="t">{m.from}</span><span className="b">{m.subject || tr("(no subject)")}</span>
              </button>
            ))}
            {shown.length > 0 && <div className="notif-section">{tr("Earlier")}</div>}
          </>
        )}
        {shown.map((n) => (
          <div key={n.id} className={`notif-item${n.readAt ? "" : " unread"}`}>
            <button className="notif-open" onClick={() => void open(n)}>
              {!n.readAt && <span className="dot" aria-label={tr("Unread")} />}
              {/* Written by the server in English from fixed templates ("Couldn't send …"): shown in the interface language. */}
              <span className="t">{translateServerMessage(n.title)}</span>
              {n.body && <span className="b">{translateServerMessage(n.body)}</span>}
              {n.createdAt && <span className="when">{fmtSmart(n.createdAt)}</span>}
            </button>
            <button className="icon-btn sm" title={tr("Dismiss")} aria-label={tr("Dismiss {name}", { name: translateServerMessage(n.title) })} onClick={() => void dismiss(n)}><X size={14} /></button>
          </div>
        ))}
        {!shown.length && !(recent.length && filter === "all") && <div className="muted" style={{ padding: 16, textAlign: "center" }}>{filter === "unread" ? tr("Nothing unread.") : tr("No notifications.")}</div>}
        {filter === "all" && all.length >= 30 && !end && <button className="btn btn-ghost" style={{ width: "100%" }} onClick={() => void loadOlder()}>{tr("Show older")}</button>}
      </div>
      <div className="notif-foot">
        <button className="btn btn-ghost" disabled={!unread} onClick={async () => { try { await api("notifications/read", { method: "POST" }); setOlder((o) => o.map((x) => ({ ...x, readAt: x.readAt ?? new Date().toISOString() }))); onReload(); } catch (e) { toast({ text: errText(e), kind: "error" }); } }}>{tr("Mark all as read")}</button>
        <button className="btn btn-ghost" disabled={!all.length} onClick={async () => { if (!await askConfirm(tr("Clear all notifications?"), { ok: tr("Clear all"), danger: true })) return; try { await api("notifications", { method: "DELETE" }); setOlder([]); onReload(); } catch (e) { toast({ text: errText(e), kind: "error" }); } }}>{tr("Clear all")}</button>
      </div>
    </div>
  );
}
