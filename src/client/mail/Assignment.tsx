"use client";
/** Shared mailboxes: who a message is assigned to, and whether it has been handled. */
import { useEffect, useState } from "react";
import { CheckCircle2, UserRound } from "lucide-react";
import { api, ApiError } from "../api";
import { fmt as fmtDate } from "../time";
import { useToast } from "./ui";
import type { MessageDetail } from "./types";
import { t } from "../i18n";

type Member = { userId: string; displayName: string; email: string };
const membersCache = new Map<string, Promise<Member[]>>();
export const mailboxMembers = (mailboxId: string) => {
  if (!membersCache.has(mailboxId)) membersCache.set(mailboxId, api<Member[]>(`mailboxes/${mailboxId}/members`).catch(() => []));
  return membersCache.get(mailboxId)!;
};

export function Assignment({ mailboxId, message, onChanged }: { mailboxId: string; message: MessageDetail; onChanged: () => void }) {
  const toast = useToast();
  const [members, setMembers] = useState<Member[]>([]);
  const [assigned, setAssigned] = useState<string | null>(message.assignedUserId ?? null);
  const [handled, setHandled] = useState<{ by: string | null; at: string | null }>({ by: message.handledByUserId ?? null, at: message.handledAt ?? null });
  useEffect(() => { void mailboxMembers(mailboxId).then(setMembers, (e: Error) => toast({ text: t("Couldn't load the mailbox members: {error}", { error: e.message }), kind: "error" })); }, [mailboxId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setAssigned(message.assignedUserId ?? null); setHandled({ by: message.handledByUserId ?? null, at: message.handledAt ?? null }); }, [message]);
  const nameOf = (id: string | null) => (id === "me" ? t("you") : members.find((m) => m.userId === id)?.displayName ?? t("someone"));
  const run = async (fn: () => Promise<unknown>) => { try { await fn(); onChanged(); } catch (e) { toast({ text: e instanceof ApiError ? e.message : String(e) }); } };

  return (
    <div className="banner" style={{ margin: "0 0 8px", flexWrap: "wrap" }}>
      <UserRound size={16} strokeWidth={1.6} />
      <label className="row" style={{ gap: 6 }}>{t("Assigned to")}
        <select className="input" style={{ width: "auto", padding: "2px 6px" }} value={assigned ?? ""} onChange={(e) => {
          const userId = e.target.value || null;
          setAssigned(userId);
          void run(() => api(`mailboxes/${mailboxId}/messages/${message.id}/assign`, { body: { userId } }).then(() => { setHandled({ by: null, at: null }); toast({ text: userId ? t("Assigned to {name}", { name: nameOf(userId) }) : t("Unassigned") }); }));
        }}>
          <option value="">{t("Nobody")}</option>
          {members.map((m) => <option key={m.userId} value={m.userId}>{m.displayName}</option>)}
        </select>
      </label>
      {handled.at
        ? <span className="row" style={{ gap: 6 }}><CheckCircle2 size={16} strokeWidth={1.6} color="#16a34a" />{t("Handled by {name} {time}", { name: nameOf(handled.by), time: fmtDate(handled.at) })}
            <button className="btn btn-ghost" onClick={() => void run(() => api(`mailboxes/${mailboxId}/messages/${message.id}/handled`, { body: { handled: false } }).then(() => setHandled({ by: null, at: null })))}>{t("Reopen")}</button></span>
        : <button className="btn" onClick={() => void run(() => api<{ ok: boolean }>(`mailboxes/${mailboxId}/messages/${message.id}/handled`, { body: { handled: true } }).then(() => setHandled({ by: "me", at: new Date().toISOString() })))}><CheckCircle2 size={16} strokeWidth={1.6} />{t("Mark handled")}</button>}
    </div>
  );
}
