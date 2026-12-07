"use client";
import { useCallback, useEffect, useState } from "react";
import { MessageSquareLock, Trash2 } from "lucide-react";
import { api } from "../api";
import { Modal, useToast } from "./ui";
import { fmt as fmtDate } from "../time";
import { errText } from "../apps/dialogs";

type Note = { id: string; body: string; createdAt: string; userId: string | null; author: string };

/** Shared mailboxes: notes on the conversation only the team sees (never sent). @name mentions notify. */
export function TeamNotes({ mailboxId, messageId, me }: { mailboxId: string; messageId: string; me: string | null }) {
  const toast = useToast();
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { void api<Note[]>(`mailboxes/${mailboxId}/messages/${messageId}/notes`).then(setNotes, () => setNotes([])); }, [mailboxId, messageId]);
  useEffect(load, [load]);
  const add = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try { await api(`mailboxes/${mailboxId}/messages/${messageId}/notes`, { body: { body: text } }); setText(""); load(); }
    catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };
  if (!notes) return null;
  return (
    <div className="team-notes" style={{ margin: "8px 0", padding: "8px 10px", border: "1px dashed var(--border)", borderRadius: 8, background: "color-mix(in srgb, #f5b400 7%, transparent)" }}>
      <div className="row muted" style={{ fontSize: 12 }}><MessageSquareLock size={14} />Team notes · only people with access to this mailbox see them</div>
      {notes.map((n) => (
        <div key={n.id} style={{ fontSize: 13, margin: "6px 0", whiteSpace: "pre-wrap" }}>
          <strong>{n.author}</strong> <span className="muted" style={{ fontSize: 11 }}>{fmtDate(n.createdAt)}</span>
          {n.userId === me && <button className="icon-btn sm" title="Delete note" aria-label="Delete note" onClick={() => void api(`mailboxes/${mailboxId}/notes/${n.id}`, { method: "DELETE" }).then(load, (e) => toast({ text: errText(e), kind: "error" }))}><Trash2 size={13} /></button>}
          <div>{n.body}</div>
        </div>
      ))}
      <div className="row" style={{ marginTop: 6 }}>
        <textarea className="input" rows={1} placeholder="Add a note for the team… (@name to notify someone)" value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void add(); } }} style={{ resize: "vertical" }} aria-label="New team note" />
        <button className="btn" disabled={busy || !text.trim()} onClick={() => void add()}>Add note</button>
      </div>
    </div>
  );
}

type Stats = { days: number; open: number; unassigned: number; oldestOpenAt: string | null; received: number; answered: number; firstReplySeconds: { median: number | null; p90: number | null };
  people: { userId: string; name: string; replies: number; handled: number; assignedOpen: number }[] };
const dur = (s: number | null) => s === null ? "–" : s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : s < 86400 ? `${(s / 3600).toFixed(1)} h` : `${(s / 86400).toFixed(1)} days`;

/** Shared mailboxes: open work, first-reply times and who did what. */
export function TeamStats({ mailboxId, name, onClose }: { mailboxId: string; name: string; onClose: () => void }) {
  const [days, setDays] = useState(30);
  const [s, setS] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setS(null); api<Stats>(`mailboxes/${mailboxId}/team-stats?days=${days}`).then(setS, (e) => setError(errText(e))); }, [mailboxId, days]);
  return (
    <Modal title={`Team · ${name}`} onClose={onClose}>
      <select className="input" style={{ width: "auto" }} value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Period">
        <option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option>
      </select>
      {error && <div className="error">{error}</div>}
      {s && <>
        <div className="row" style={{ gap: 18, flexWrap: "wrap" }}>
          <span><strong>{s.open}</strong> open{s.oldestOpenAt ? <span className="muted"> (oldest {fmtDate(s.oldestOpenAt)})</span> : null}</span>
          <span><strong>{s.unassigned}</strong> unassigned</span>
        </div>
        <div>First reply: median <strong>{dur(s.firstReplySeconds.median)}</strong>, 90% within <strong>{dur(s.firstReplySeconds.p90)}</strong> · {s.answered} of {s.received} conversations answered</div>
        <table className="table" style={{ fontSize: 12.5 }}>
          <thead><tr><th>Person</th><th>Replies sent</th><th>Handled</th><th>Assigned, open</th></tr></thead>
          <tbody>{s.people.map((p) => <tr key={p.userId}><td>{p.name}</td><td>{p.replies}</td><td>{p.handled}</td><td>{p.assignedOpen}</td></tr>)}</tbody>
        </table>
      </>}
      <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn btn-primary" onClick={onClose}>Close</button></div>
    </Modal>
  );
}
