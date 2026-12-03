"use client";
/**
 * One message (or conversation) in its own window: /mail/message?mb=…&id=…
 * Opened from the reader ("Open in new window"). Reply and forward continue in the
 * pop-out composer; moving to Trash, archiving and the like close the window.
 */
import { useCallback, useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { configureRegion } from "../time";
import { Reader } from "./Reader";
import { ToastProvider, useMenu, useToast } from "./ui";
import type { Action, Folder, Mailbox, MessageDetail, Preferences, Tag } from "./types";

export default function MessageWindow() {
  return <ToastProvider><Window /></ToastProvider>;
}

type Prefill = { from: string; to: string; cc: string; subject: string; html: string; inReplyToMessageId?: string; forwardOfMessageId?: string; forwardAttachments?: { id: string }[] };

function Window() {
  const toast = useToast();
  const menu = useMenu();
  const [st, setSt] = useState<{ box: Mailbox; prefs: Preferences; folders: Folder[]; tags: Tag[]; msg: MessageDetail } | { error: string } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const mb = q.get("mb"), id = q.get("id");
    (async () => {
      const me = await api<{ mailboxes: Mailbox[]; preferences: Preferences }>("me");
      const box = me.mailboxes.find((m) => m.id === mb);
      if (!box || !id) throw new Error("This message isn't available to you");
      const [{ folders, tags }, msg] = await Promise.all([api<{ folders: Folder[]; tags: Tag[] }>(`mailboxes/${box.id}/folders`), api<MessageDetail>(`mailboxes/${box.id}/messages/${id}`)]);
      setSt({ box, prefs: me.preferences, folders, tags, msg });
    })().catch((e: unknown) => setSt({ error: e instanceof Error ? e.message : "Couldn't open the message" }));
  }, []);

  const prefs = st && "prefs" in st ? st.prefs : null;
  useEffect(() => {
    if (!prefs) return;
    const root = document.documentElement;
    if (prefs.appearance.theme === "system") root.removeAttribute("data-theme"); else root.dataset.theme = prefs.appearance.theme;
    root.dataset.accent = prefs.appearance.accent;
    root.dataset.fs = prefs.appearance.fontSize;
  }, [prefs]);
  useEffect(() => { if (st && "msg" in st) document.title = `${st.msg.subject || "(no subject)"} · Relaymail`; }, [st]);
  if (prefs) configureRegion(prefs as unknown as Parameters<typeof configureRegion>[0]);

  const openDraft = useCallback((mailboxId: string, draftId: string) => {
    window.open(`/mail/compose?mb=${encodeURIComponent(mailboxId)}&draft=${encodeURIComponent(draftId)}`, "_blank", "popup,width=920,height=780");
  }, []);

  if (!st) return <div className="muted" style={{ padding: 24 }}>Opening the message…</div>;
  if ("error" in st) return <div style={{ padding: 24 }}><p>{st.error}</p><a className="btn" href="/mail">Go to Mail</a></div>;
  const { box, folders, tags, msg } = st;

  const onAction = async (ids: string[], action: Action, label: string) => {
    try {
      await api(`mailboxes/${box.id}/messages/actions`, { body: { ids, action } });
      if (label) toast({ text: label });
      // Leaving the folder (trash, spam, move, archive, snooze): nothing more to show here.
      if (["trash", "spam", "move", "archive", "snooze", "delete_forever"].includes(action.op)) window.close();
      setReloadKey((k) => k + 1);
    } catch (e) { toast({ text: e instanceof ApiError ? e.message : "Action failed" }); }
  };
  const onReply = async (id: string, mode: "reply" | "reply_all" | "forward") => {
    try {
      const r = await api<Prefill>(`mailboxes/${box.id}/prepare/${id}?mode=${mode}`);
      const draft = await api<{ id: string }>(`mailboxes/${box.id}/drafts`, { body: {
        from: r.from, to: r.to, cc: r.cc, bcc: "", subject: r.subject, html: r.html, plainText: false, priority: "normal", requestReadReceipt: false,
        attachmentIds: (r.forwardAttachments ?? []).map((a) => a.id), saveAsTemplate: false, replyMode: mode, inReplyToMessageId: r.inReplyToMessageId, forwardOfMessageId: r.forwardOfMessageId,
      } });
      openDraft(box.id, draft.id);
    } catch (e) { toast({ text: e instanceof ApiError ? e.message : "Couldn't start the reply" }); }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      <Reader
        mailboxId={box.id} shared={box.kind === "shared"} messageId={msg.id} conversationId={msg.conversationId} conversationMode={st.prefs.conversation.enabled}
        folders={folders} tags={tags} prefs={st.prefs} reloadKey={reloadKey} onAction={(ids, a, l) => void onAction(ids, a, l)}
        onReply={(id, mode) => void onReply(id, mode)} onForwardAsAttachment={() => toast({ text: "Forward as attachment from the main window" })}
        onEditDraft={(m) => openDraft(box.id, m.id)} openMenu={menu.openAt} onClose={() => window.close()} snoozeItems={() => []}
      />
      {menu.node}
    </div>
  );
}
