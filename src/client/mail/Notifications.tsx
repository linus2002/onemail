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

export type Note = { id: string; kind?: string; title: string; body: string | null; link: string | null; readAt: string | null; createdAt?: string };
export type RecentMail = { from: string; subject: string; folderId: string };

export function NotificationPanel({ notes, recent, onReload, onOpenNote, onOpenMail, onClose }: {
  notes: Note[]; recent: RecentMail[]; onReload: () => void;
  onOpenNote: (n: Note) => void; onOpenMail: (m: RecentMail) => void; onClose: () => void;
}) {
  const [filter, setFilter] = useState<"all" | "unread">("all");
  const [older, setOlder] = useState<Note[]>([]);
  const [end, setEnd] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // The bell toggles the panel itself, so a press on it isn't "outside".
    const away = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as Element).closest?.("[data-notif-toggle]")) onClose(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("mousedown", away);
    window.addEventListener("keydown", esc);
    return () => { window.removeEventListener("mousedown", away); window.removeEventListener("keydown", esc); };
  }, [onClose]);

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
    } catch (e) { toast({ text: `Couldn't load older notifications: ${errText(e)}`, kind: "error" }); }
  };
  const open = async (n: Note) => {
    if (!n.readAt) await api(`notifications/${n.id}/read`, { method: "POST" }).catch(() => undefined);
    onReload();
    onOpenNote(n);
    onClose();
  };
  const dismiss = async (n: Note) => {
    try { await api(`notifications/${n.id}`, { method: "DELETE" }); } catch (e) { toast({ text: errText(e), kind: "error" }); return; }
    setOlder((o) => o.filter((x) => x.id !== n.id));
    onReload();
  };

  return (
    <div ref={ref} className="notif-panel" role="dialog" aria-label="Notifications">
      <div className="notif-head">
        <strong>Notifications</strong>
        <div className="row" style={{ gap: 4 }}>
          {(["all", "unread"] as const).map((f) => <button key={f} className={`btn btn-ghost${filter === f ? " active" : ""}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>{f === "all" ? "All" : `Unread${unread ? ` (${unread})` : ""}`}</button>)}
        </div>
      </div>
      <div className="notif-list">
        {recent.length > 0 && filter === "all" && (
          <>
            <div className="notif-section">New mail</div>
            {recent.map((m, i) => (
              <button key={i} className="notif-item unread" onClick={() => { onOpenMail(m); onClose(); }}>
                <span className="dot" aria-hidden /><span className="t">{m.from}</span><span className="b">{m.subject || "(no subject)"}</span>
              </button>
            ))}
            {shown.length > 0 && <div className="notif-section">Earlier</div>}
          </>
        )}
        {shown.map((n) => (
          <div key={n.id} className={`notif-item${n.readAt ? "" : " unread"}`}>
            <button className="notif-open" onClick={() => void open(n)}>
              {!n.readAt && <span className="dot" aria-label="Unread" />}
              <span className="t">{n.title}</span>
              {n.body && <span className="b">{n.body}</span>}
              {n.createdAt && <span className="when">{fmtSmart(n.createdAt)}</span>}
            </button>
            <button className="icon-btn sm" title="Dismiss" aria-label={`Dismiss ${n.title}`} onClick={() => void dismiss(n)}><X size={14} /></button>
          </div>
        ))}
        {!shown.length && !(recent.length && filter === "all") && <div className="muted" style={{ padding: 16, textAlign: "center" }}>{filter === "unread" ? "Nothing unread." : "No notifications."}</div>}
        {filter === "all" && all.length >= 30 && !end && <button className="btn btn-ghost" style={{ width: "100%" }} onClick={() => void loadOlder()}>Show older</button>}
      </div>
      <div className="notif-foot">
        <button className="btn btn-ghost" disabled={!unread} onClick={async () => { try { await api("notifications/read", { method: "POST" }); setOlder((o) => o.map((x) => ({ ...x, readAt: x.readAt ?? new Date().toISOString() }))); onReload(); } catch (e) { toast({ text: errText(e), kind: "error" }); } }}>Mark all as read</button>
        <button className="btn btn-ghost" disabled={!all.length} onClick={async () => { if (!await askConfirm("Clear all notifications?")) return; try { await api("notifications", { method: "DELETE" }); setOlder([]); onReload(); } catch (e) { toast({ text: errText(e), kind: "error" }); } }}>Clear all</button>
      </div>
    </div>
  );
}
