"use client";
/**
 * The Outbox: a message waiting there (its send time, Cancel sending and Edit, and a warning once it is late), and a
 * notice over the folder when mail can't leave at all (no worker running, or outgoing mail held by the server's
 * settings). Details for administrators are in Admin console → Status, not here.
 */
import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Clock } from "lucide-react";
import { api } from "../api";
import { errText } from "../apps/dialogs";
import { t as tr } from "../i18n";
import { useToast } from "./ui";
import type { MessageDetail } from "./types";
import { noteServerTime, onServerClock, serverNow } from "./server-clock";

/** Still in the Outbox this long after its send time: late (the server says the same: compose-service OVERDUE_MS). */
export const OVERDUE_MS = 2 * 60_000;

const I = { size: 16, strokeWidth: 1.6 } as const;

/** By the server's clock (server-clock.ts), not this device's. */
const hasPassed = (ms: number) => serverNow() >= ms;

/** Re-renders once `at` + OVERDUE_MS has passed (by the server's clock), so a message turns "late" without a reload. */
function useOverdue(at: string): boolean {
  const due = Date.parse(at) + OVERDUE_MS;
  const [clock, tick] = useState(0);
  useEffect(() => onServerClock(() => tick((x) => x + 1)), []);
  useEffect(() => {
    const ms = due - serverNow();
    if (ms <= 0) return;
    const timer = setTimeout(() => tick((x) => x + 1), ms + 500);
    return () => clearTimeout(timer);
  }, [due, clock]);
  return hasPassed(due);
}

export function OutboxBanner({ m, mailboxId, canAct, onEdit, onCancelled, children }: {
  m: MessageDetail & { scheduledSendAt: string };
  mailboxId: string;
  /** May cancel sending (send permission, not read-only). */
  canAct: boolean;
  /** Edit: it is back in Drafts; open it in the composer. */
  onEdit: (draft: MessageDetail) => void;
  /** It has left the Outbox (back to Drafts). */
  onCancelled: () => void;
  /** What the banner says while it isn't late yet (the send time and repeat). */
  children: ReactNode;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const overdue = useOverdue(m.scheduledSendAt);
  const cancel = async (edit: boolean) => {
    setBusy(true);
    try {
      await api(`mailboxes/${mailboxId}/send/${m.id}/cancel`, { method: "POST" });
      // Without the signature and disclaimer added at send time: the server took them off on the way back to Drafts.
      if (edit) onEdit(await api<MessageDetail>(`mailboxes/${mailboxId}/messages/${m.id}`));
      else toast({ text: tr("Sending cancelled — message moved to Drafts") });
      onCancelled();
    } catch (e) {
      toast({ text: errText(e), kind: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`banner${overdue ? " error" : ""}`} role={overdue ? "alert" : undefined}>
      {overdue ? <AlertTriangle {...I} /> : <Clock {...I} />}
      <span style={{ flex: 1 }}>{overdue ? tr("Not sent yet. The server's sending service may be stopped.") : children}</span>
      {canAct && (
        <>
          <button className="btn" disabled={busy} onClick={() => void cancel(false)}>{tr("Cancel sending")}</button>
          <button className="btn" disabled={busy} onClick={() => void cancel(true)}>{tr("Edit")}</button>
        </>
      )}
    </div>
  );
}

type SendingStatus = { workerRunning: boolean; outgoingPaused: boolean; serverTime?: string };

/**
 * Over the Outbox and Sent folders: mail can't leave right now (no worker running, or outgoing mail held by the
 * server's settings; the organization's administrators are told). Checked when shown and every minute while it is.
 */
export function OutboxNotice() {
  const [status, setStatus] = useState<SendingStatus | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => void api<SendingStatus>("sending-status").then((s) => {
      if (s.serverTime) noteServerTime(s.serverTime);
      if (live) setStatus(s);
    }, () => undefined);
    load();
    const timer = setInterval(load, 60_000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  if (!status || (status.workerRunning && !status.outgoingPaused)) return null;
  return (
    <div className="banner error" role="status" style={{ margin: "8px 12px" }}>
      <AlertTriangle {...I} />
      {status.workerRunning
        ? tr("Outgoing mail is paused by the server; your administrator has been told.")
        : tr("Mail is waiting to be sent: the sending service isn't running. Your administrator has been told.")}
    </div>
  );
}
