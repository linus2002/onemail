"use client";
/** Reader extras: unsubscribe from a mailing list, "remind me if no reply", mute a conversation. */
import { useState } from "react";
import { api } from "../api";
import { Modal, useToast } from "./ui";
import type { MessageDetail } from "./types";
import { fmt as fmtDate, fromInput, toInput } from "../time";

const DAY = 86400_000;
export const REMINDER_PRESETS = [
  { label: "Tomorrow", ms: DAY },
  { label: "In 3 days", ms: 3 * DAY },
  { label: "In a week", ms: 7 * DAY },
  { label: "In 2 weeks", ms: 14 * DAY },
] as const;

export function UnsubscribeDialog({ mailboxId, m, onDone, onClose }: { mailboxId: string; m: MessageDetail; onDone: (doneAt: string) => void; onClose: () => void }) {
  const toast = useToast();
  const [block, setBlock] = useState(false);
  const [busy, setBusy] = useState(false);
  const u = m.unsubscribe!;
  const sender = m.fromName ? `${m.fromName} <${m.fromAddress}>` : m.fromAddress;
  const how = u.method === "one_click" ? "Relaymail asks the sender's server to remove you. Nothing else is needed."
    : u.method === "mailto" ? `An unsubscribe email is sent from your address to ${u.target}. You'll find it in Sent.`
    : "The sender's unsubscribe page opens in a new tab. Follow the steps there to finish.";
  const go = async () => {
    setBusy(true);
    try {
      const r = await api<{ method: string; url?: string; blocked: boolean }>(`mailboxes/${mailboxId}/messages/${m.id}/unsubscribe`, { body: { block } });
      if (r.url) window.open(r.url, "_blank", "noopener,noreferrer");
      toast({ text: r.method === "link" ? "Finish unsubscribing on the sender's page" : `Unsubscribed${r.blocked ? " and sender blocked" : ""}` });
      onDone(new Date().toISOString());
      onClose();
    } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setBusy(false); }
  };
  return (
    <Modal title="Unsubscribe" onClose={onClose}>
      <p style={{ marginTop: 0 }}>Stop getting mail from <strong>{sender}</strong>{u.listKey !== m.fromAddress?.toLowerCase() ? <> (list {u.listKey})</> : null}?</p>
      <p className="muted" style={{ fontSize: 12.5 }}>{how} Some senders take a few days to stop.</p>
      <label className="row" style={{ gap: 8, margin: "10px 0" }}>
        <input type="checkbox" checked={block} onChange={(e) => setBlock(e.target.checked)} />
        Also block this sender (their future mail goes to Spam)
      </label>
      <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy} onClick={() => void go()}>{busy ? "Unsubscribing…" : "Unsubscribe"}</button>
      </div>
    </Modal>
  );
}

export function ReplyReminderDialog({ mailboxId, m, onSaved, onClose }: { mailboxId: string; m: MessageDetail; onSaved: (r: MessageDetail["replyReminder"]) => void; onClose: () => void }) {
  const toast = useToast();
  const current = m.replyReminder?.status === "pending" ? new Date(m.replyReminder.remindAt) : null;
  const [custom, setCustom] = useState(toInput(current ?? new Date(Date.now() + 3 * DAY)));
  const [busy, setBusy] = useState(false);
  const save = async (at: Date | null) => {
    if (!at) { toast({ text: "Pick a date and time" }); return; }
    setBusy(true);
    try {
      const r = await api<NonNullable<MessageDetail["replyReminder"]>>(`mailboxes/${mailboxId}/messages/${m.id}/reply-reminder`, { method: "PUT", body: { at: at.toISOString() } });
      toast({ text: `We'll remind you ${fmtDate(r.remindAt)} if nobody replies` });
      onSaved(r);
      onClose();
    } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setBusy(false); }
  };
  const remove = async () => {
    setBusy(true);
    try { await api(`mailboxes/${mailboxId}/messages/${m.id}/reply-reminder`, { method: "DELETE" }); toast({ text: "Reminder removed" }); onSaved(null); onClose(); }
    catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setBusy(false); }
  };
  return (
    <Modal title="Remind me if no reply" onClose={onClose}>
      <p className="muted" style={{ marginTop: 0, fontSize: 12.5 }}>If nobody has replied by then, you get a notification and the message is flagged for follow-up. Automatic replies (such as out-of-office) don't count.</p>
      <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
        {REMINDER_PRESETS.map((p) => <button key={p.label} className="btn" disabled={busy} onClick={() => void save(new Date(Date.now() + p.ms))}>{p.label}</button>)}
      </div>
      <div className="row" style={{ gap: 8, marginTop: 12 }}>
        <input className="input" type="datetime-local" value={custom} onChange={(e) => setCustom(e.target.value)} style={{ width: "auto" }} />
        <button className="btn btn-primary" disabled={busy} onClick={() => void save(fromInput(custom))}>Set</button>
      </div>
      <div className="row" style={{ justifyContent: "space-between", marginTop: 14 }}>
        {current ? <button className="btn btn-ghost" disabled={busy} onClick={() => void remove()}>Remove reminder</button> : <span />}
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}

export async function muteConversation(mailboxId: string, conversationId: string, muted: boolean) {
  return api<{ muted: boolean; archived: number }>(`mailboxes/${mailboxId}/conversations/${conversationId}/mute`, { body: { muted } });
}
