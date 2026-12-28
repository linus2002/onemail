"use client";
/**
 * Calendar extras: files on events (uploaded like mail attachments, server/apps/event-attachments.ts) and rooms that
 * need approval (server/apps/resource-approvals.ts): the booking state in event details and the approvers' list.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { CheckSquare, Paperclip, X } from "lucide-react";
import { api } from "../api";
import { Modal, useToast } from "../mail/ui";
import { formatSize } from "../mail/types";
import { fmt as fmtDate } from "../time";
import { errText } from "./dialogs";
import { t as tr } from "../i18n";

export interface EventFile { id: string; filename: string; sizeBytes: number; contentType?: string; infected?: boolean }
export interface BookingState { resourceId: string; name: string; status: "confirmed" | "pending" | "declined"; note: string | null }

// The person's own mailbox: event files are uploaded there, like attachments of a draft (quota and virus scan included).
let ownMailbox: Promise<string | null> | null = null;
function ownMailboxId(): Promise<string | null> {
  ownMailbox ??= api<{ mailboxes?: { id: string; permission: string; kind?: string }[] }>("me")
    .then((r) => r.mailboxes?.find((m) => m.permission === "owner" && (!m.kind || m.kind === "user"))?.id ?? r.mailboxes?.find((m) => m.permission === "owner")?.id ?? null)
    .catch(() => { ownMailbox = null; return null; });
  return ownMailbox;
}

/** The event's files (editable list) and its rooms' approval state; a new event starts with none. */
export function useEventExtras(eventId?: string) {
  const [orig, setOrig] = useState<EventFile[] | null>(eventId ? null : []);
  const [files, setFiles] = useState<EventFile[] | null>(eventId ? null : []);
  const [bookings, setBookings] = useState<BookingState[]>([]);
  useEffect(() => {
    if (!eventId) return;
    let cancelled = false;
    api<{ files: EventFile[]; bookings: BookingState[] }>(`calendar/events/${eventId}/extras`).then((r) => {
      if (cancelled) return;
      setOrig(r.files); setFiles(r.files); setBookings(r.bookings);
    }, () => { if (!cancelled) { setOrig([]); setFiles([]); } });
    return () => { cancelled = true; };
  }, [eventId]);
  const key = (l: EventFile[] | null) => (l ?? []).map((f) => f.id).join(",");
  // Sent only once loaded, so a failed load never empties the event's files.
  return { files, setFiles, bookings, changed: files !== null && orig !== null && key(files) !== key(orig), ids: files?.map((f) => f.id) };
}

/** Files of an event: download for everyone who sees the details, add and remove when the event can be changed. */
export function EventFiles({ files, onChange, disabled }: { files: EventFile[] | null; onChange: (files: EventFile[]) => void; disabled: boolean }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(0);
  if (files === null) return null;
  if (disabled && !files.length) return null;

  async function add(list: FileList) {
    const mb = await ownMailboxId();
    if (!mb) return toast({ text: tr("Files can't be added without a mailbox of your own"), kind: "error" });
    const added: EventFile[] = [];
    setUploading((n) => n + list.length);
    for (const file of Array.from(list)) {
      const form = new FormData();
      form.append("file", file);
      try { added.push(await api<EventFile>(`mailboxes/${mb}/attachments`, { form })); }
      catch (e) { toast({ text: tr("Couldn't add {name}: {error}", { name: file.name, error: errText(e) }), kind: "error" }); }
      finally { setUploading((n) => n - 1); }
    }
    if (added.length) onChange([...(files ?? []), ...added]);
  }

  return (
    <div style={{ display: "grid", gap: 4 }}>
      <span className="muted" style={{ fontSize: 11 }}>{tr("Files")}</span>
      {files.map((f) => (
        <div key={f.id} className="row" style={{ fontSize: 12.5, gap: 6 }}>
          <Paperclip size={14} strokeWidth={1.6} aria-hidden />
          {f.infected
            ? <span className="error ellipsis" title={tr("Blocked: a virus was found in this file")}>{f.filename}</span>
            : <a className="ellipsis" href={`/api/calendar/attachments/${f.id}`} download={f.filename}>{f.filename}</a>}
          <span className="muted" style={{ fontSize: 11 }}>{formatSize(f.sizeBytes)}</span>
          {!disabled && <button type="button" className="icon-btn sm" aria-label={tr("Remove {name}", { name: f.filename })} title={tr("Remove {name}", { name: f.filename })}
            onClick={() => onChange(files.filter((x) => x.id !== f.id))}><X size={14} strokeWidth={1.6} /></button>}
        </div>
      ))}
      {!disabled && (
        <div className="row">
          <button type="button" className="btn" disabled={uploading > 0} onClick={() => input.current?.click()}><Paperclip size={15} strokeWidth={1.6} />{uploading > 0 ? tr("Uploading…") : tr("Attach files")}</button>
          <span className="muted" style={{ fontSize: 11 }}>{tr("Guests in your organization can open them; invitations include them.")}</span>
          <input ref={input} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) void add(e.target.files); e.target.value = ""; }} />
        </div>
      )}
    </div>
  );
}

const BOOKING_LABEL: Record<BookingState["status"], string> = { confirmed: "Booked", pending: "Waiting for approval", declined: "Declined" };

/** Each room of the event with its approval state, and the approver's note when there is one. */
export function BookingStates({ bookings }: { bookings: BookingState[] }) {
  if (!bookings.some((b) => b.status !== "confirmed" || b.note)) return null;
  return (
    <div style={{ display: "grid", gap: 2 }} role="status">
      {bookings.map((b) => (
        <div key={b.resourceId} style={{ fontSize: 12 }}>
          <strong>{b.name}</strong>: <span className={b.status === "declined" ? "error" : b.status === "pending" ? "muted" : undefined}>{tr(BOOKING_LABEL[b.status])}</span>
          {b.note ? <span className="muted"> · “{b.note}”</span> : null}
        </div>
      ))}
    </div>
  );
}

interface ApprovalRequest {
  resourceId: string; resourceName: string; eventId: string; title: string; startsAt: string; endsAt: string; allDay: boolean; rrule: string | null;
  organizer: { name: string; email: string };
}

/** Toolbar button for approvers of rooms: the booking requests waiting for them. Nothing for anyone else. */
export function ApprovalsButton({ onDecided }: { onDecided?: () => void }) {
  const [data, setData] = useState<{ approver: boolean; requests: ApprovalRequest[] } | null>(null);
  const [open, setOpen] = useState(false);
  const load = useCallback(() => api<{ approver: boolean; requests: ApprovalRequest[] }>("calendar/approvals").then(setData, () => undefined), []);
  useEffect(() => { void load(); }, [load]);
  if (!data?.approver) return null;
  const n = data.requests.length;
  return (
    <>
      <button className="btn" title={tr("Booking requests for rooms you approve")} onClick={() => { setOpen(true); void load(); }}>
        <CheckSquare size={16} strokeWidth={1.6} />{tr("Room approvals")}{n > 0 && <span className="count-badge" aria-label={tr("{n} waiting", { n })}>{n}</span>}
      </button>
      {open && <ApprovalsDialog requests={data.requests} onClose={() => setOpen(false)} onDecided={() => { void load(); onDecided?.(); }} />}
    </>
  );
}

function ApprovalsDialog({ requests, onClose, onDecided }: { requests: ApprovalRequest[]; onClose: () => void; onDecided: () => void }) {
  const toast = useToast();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const keyOf = (r: ApprovalRequest) => `${r.resourceId}/${r.eventId}`;
  async function decide(r: ApprovalRequest, decision: "approve" | "decline") {
    const k = keyOf(r);
    setBusy(k);
    try {
      await api(`calendar/approvals/${r.resourceId}/${r.eventId}`, { body: { decision, note: notes[k] ?? "" } });
      toast({ text: decision === "approve" ? tr("Approved; the organizer has been told") : tr("Declined; the organizer has been told") });
      onDecided();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
    finally { setBusy(null); }
  }
  return (
    <Modal title={tr("Room approvals")} onClose={onClose}>
      <div style={{ display: "grid", gap: 12, minWidth: "min(520px, 90vw)" }}>
        {!requests.length && <div className="muted">{tr("No booking requests are waiting for you.")}</div>}
        {requests.map((r) => {
          const k = keyOf(r);
          return (
            <section key={k} style={{ display: "grid", gap: 6, padding: 10, border: "1px solid var(--border)", borderRadius: 8 }} aria-label={r.title || tr("(no title)")}>
              <div><strong>{r.resourceName}</strong> · {r.title || tr("(no title)")}</div>
              <div className="muted" style={{ fontSize: 12 }}>
                {r.allDay ? fmtDate(r.startsAt, "date") : `${fmtDate(r.startsAt)} – ${fmtDate(r.endsAt, "time")}`}
                {r.rrule ? ` · ${tr("Repeats: the decision covers every date")}` : ""}
              </div>
              <div className="muted" style={{ fontSize: 12 }}>{tr("Requested by {who}", { who: r.organizer.name ? `${r.organizer.name} <${r.organizer.email}>` : r.organizer.email })}</div>
              <input className="input" maxLength={500} placeholder={tr("Note to the organizer (optional)")} aria-label={tr("Note to the organizer (optional)")}
                value={notes[k] ?? ""} onChange={(e) => setNotes({ ...notes, [k]: e.target.value })} />
              <div className="row" style={{ justifyContent: "flex-end" }}>
                <button className="btn btn-danger" disabled={busy !== null} onClick={() => void decide(r, "decline")}>{tr("Decline")}</button>
                <button className="btn btn-primary" disabled={busy !== null} onClick={() => void decide(r, "approve")}>{tr("Approve")}</button>
              </div>
            </section>
          );
        })}
      </div>
    </Modal>
  );
}
