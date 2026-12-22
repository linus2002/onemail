"use client";
/**
 * One conversation in the chat panel: its messages by day (older ones on request), the message box, and the
 * thread of a message (its replies) in place of the list. Messages are marked read while they are on screen.
 * Messages carry reactions and files; files can be dropped anywhere on the conversation; who is typing shows
 * above the message box.
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, MessageSquareReply, MoreHorizontal, Pencil, Pin, PinOff, SmilePlus, Trash2, Upload } from "lucide-react";
import { api, ApiError } from "../api";
import { askConfirm, errText } from "../apps/dialogs";
import { t } from "../i18n";
import { useMenu, useToast } from "../mail/ui";
import { fmt } from "../time";
import { ChatComposer, type ComposerHandle } from "./ChatComposer";
import { AddPeopleDialog } from "./ChatDialogs";
import { MessageFiles, ReactionPicker, Reactions, TypingLine } from "./ChatExtras";
import { Avatar, dayLabel, MessageText, PRESENCE_LABEL } from "./parts";
import { CHAT_TYPING_EVENT, chatChanged, useChat } from "./store";
import type { ChatMessage, ConversationDetail, MessagePage, ThreadView } from "./types";

/** Messages from the same person this close together are shown under one name. */
const GROUP_MS = 5 * 60_000;
/** "Is typing" shows this long after the last sign of it (the typist's client repeats it every 3 s). */
const TYPING_SHOWN_MS = 5000;

/** Who is typing in the conversation now (live "chat.typing" events), each until a few seconds after the last one. */
function useTyping(id: string) {
  const [typers, setTypers] = useState<Map<string, { name: string; until: number }>>(new Map());
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ conversationId: string; userId: string; name: string }>).detail;
      if (d?.conversationId !== id) return;
      setTypers((m) => new Map(m).set(d.userId, { name: d.name, until: Date.now() + TYPING_SHOWN_MS }));
    };
    window.addEventListener(CHAT_TYPING_EVENT, on);
    return () => window.removeEventListener(CHAT_TYPING_EVENT, on);
  }, [id]);
  const active = typers.size > 0;
  useEffect(() => {
    if (!active) return;
    const i = setInterval(() => setTypers((m) => {
      const now = Date.now();
      const left = new Map([...m].filter(([, v]) => v.until > now));
      return left.size === m.size ? m : left;
    }), 1000);
    return () => clearInterval(i);
  }, [active]);
  /** Someone's message arrived: they've stopped typing it. */
  const stopped = useCallback((userIds: string[]) => setTypers((m) => (userIds.some((u) => m.has(u)) ? new Map([...m].filter(([k]) => !userIds.includes(k))) : m)), []);
  return { names: [...typers.values()].map((v) => v.name), stopped };
}

function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(i); }, []);
  return now;
}

/** Re-fetches when this conversation changes (live events) and when the page becomes visible again. */
function useConversationTick(id: string) {
  const { tick, changed } = useChat();
  const [visibleTick, setVisibleTick] = useState(0);
  useEffect(() => {
    const on = () => { if (document.visibilityState === "visible") setVisibleTick((n) => n + 1); };
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  const mine = !changed || changed === id;
  const [last, setLast] = useState({ tick, value: 0 });
  // Only ticks for this conversation (or for everything) count.
  if (tick !== last.tick) setLast({ tick, value: mine ? last.value + 1 : last.value });
  return last.value + visibleTick;
}

export function ChatConversation({ id, initialThread, onBack, announce }: {
  id: string; initialThread: string | null; onBack: () => void; announce: (text: string) => void;
}) {
  const toast = useToast();
  const menu = useMenu();
  const now = useNow();
  const refresh = useConversationTick(id);
  const [detail, setDetail] = useState<ConversationDetail | null>(null);
  const [page, setPage] = useState<MessagePage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [thread, setThread] = useState<string | null>(initialThread);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [reacting, setReacting] = useState<{ messageId: string; anchor: HTMLElement } | null>(null);
  const [dragging, setDragging] = useState(false);
  const typing = useTyping(id);
  const stoppedTyping = typing.stopped;
  const list = useRef<HTMLDivElement>(null);
  const composer = useRef<ComposerHandle>(null);
  const stick = useRef(true);
  const keepFrom = useRef<number | null>(null);
  const known = useRef<Set<string> | null>(null);
  const announceRef = useRef(announce);
  useEffect(() => { announceRef.current = announce; }, [announce]);

  // Load (and reload on changes): the conversation and its latest messages, merged with older ones already shown.
  useEffect(() => {
    let live = true;
    Promise.all([api<ConversationDetail>(`chat/conversations/${id}`), api<MessagePage>(`chat/conversations/${id}/messages?limit=50`)]).then(([d, p]) => {
      if (!live) return;
      setDetail(d);
      setError(null);
      const fresh = p.messages.filter((m) => !m.mine && known.current && !known.current.has(m.id));
      if (fresh.length) announceRef.current(t("New message from {name}", { name: fresh[fresh.length - 1]!.senderName }));
      stoppedTyping(fresh.map((m) => m.senderId ?? ""));
      setPage((old) => {
        if (!old || !p.messages.length) return p;
        const first = p.messages[0]!.createdAt;
        return { ...p, nextBefore: old.nextBefore && old.messages.length > p.messages.length ? old.nextBefore : p.nextBefore, messages: [...old.messages.filter((m) => m.createdAt < first), ...p.messages] };
      });
      known.current = new Set([...(known.current ?? []), ...p.messages.map((m) => m.id)]);
      // Read while on screen: only when something from someone else is newer than what was read (so this settles).
      const unread = p.messages.some((m) => !m.mine && m.createdAt > p.lastReadAt);
      if (unread && document.visibilityState === "visible") void api(`chat/conversations/${id}/read`, { method: "POST" }).then(() => chatChanged(id), () => undefined);
    }, (e: unknown) => { if (live) setError(e instanceof ApiError && e.status === 404 ? t("This conversation isn't available any more.") : errText(e)); });
    return () => { live = false; };
  }, [id, refresh, stoppedTyping]);

  useEffect(() => { if (!thread) composer.current?.focus(); }, [thread, detail?.id]);

  // Stay at the newest message while reading there; keep the place when older ones are added above.
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    if (keepFrom.current !== null) { el.scrollTop = el.scrollHeight - keepFrom.current; keepFrom.current = null; }
    else if (stick.current) el.scrollTop = el.scrollHeight;
  }, [page, thread]);

  const loadOlder = async () => {
    if (!page?.nextBefore || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const older = await api<MessagePage>(`chat/conversations/${id}/messages?limit=50&before=${encodeURIComponent(page.nextBefore)}`);
      keepFrom.current = list.current ? list.current.scrollHeight - list.current.scrollTop : null;
      setPage((p) => p && { ...p, nextBefore: older.nextBefore, messages: [...older.messages.filter((m) => !p.messages.some((x) => x.id === m.id)), ...p.messages] });
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
    setLoadingOlder(false);
  };

  const fail = useCallback((e: unknown) => toast({ text: errText(e), kind: "error" }), [toast]);
  const send = async (body: string, mentions: string[], fileIds: string[], parentId?: string) => {
    try {
      await api(`chat/conversations/${id}/messages`, { body: { body, mentions, fileIds, parentId } });
      stick.current = true;
      chatChanged(id);
      return true;
    } catch (e) { fail(e); return false; }
  };
  const act = (p: Promise<unknown>) => p.then(() => chatChanged(id), fail);
  const react = (messageId: string, emoji: string) => void act(api(`chat/messages/${messageId}/reactions`, { body: { emoji } }));
  const signalTyping = () => void api(`chat/conversations/${id}/typing`, { method: "POST" }).catch(() => undefined);
  const hasFiles = (e: React.DragEvent) => [...e.dataTransfer.types].includes("Files");
  const saveEdit = async () => {
    if (!editing) return;
    const text = editing.text.trim();
    if (!text) return;
    try { await api(`chat/messages/${editing.id}`, { method: "PATCH", body: { body: text } }); setEditing(null); chatChanged(id); } catch (e) { fail(e); }
  };
  const remove = async (m: ChatMessage) => {
    if (await askConfirm(t("Delete this message? It can't be brought back."), { title: t("Delete message"), ok: t("Delete"), danger: true })) void act(api(`chat/messages/${m.id}`, { method: "DELETE" }));
  };
  const leave = async () => {
    if (!detail) return;
    if (!(await askConfirm(t("Leave {name}? You can be added again later.", { name: detail.title }), { title: t("Leave conversation"), ok: t("Leave"), danger: true }))) return;
    try { await api(`chat/conversations/${id}/leave`, { method: "POST" }); chatChanged(null); onBack(); } catch (e) { fail(e); }
  };

  if (error) {
    return (
      <div className="chat-conv">
        <div className="chat-conv-head"><button className="tb" onClick={onBack} aria-label={t("Back")} title={t("Back")}><ArrowLeft size={17} /></button></div>
        <p className="error chat-pad" role="alert">{error}</p>
      </div>
    );
  }
  if (!detail || !page) return <div className="chat-conv"><p className="muted chat-pad">{t("Loading…")}</p></div>;

  const others = detail.members.filter((m) => m.id !== detail.meId);
  const other = detail.kind === "dm" ? others[0] : undefined;
  const mentionable = others.map((m) => ({ id: m.id, name: m.name }));
  const names = detail.members.map((m) => m.name);
  const subtitle = other ? t(PRESENCE_LABEL[other.presence]) : detail.kind === "channel" ? t("{n} members", { n: detail.members.length }) : others.map((m) => m.name).join(", ");
  const title = detail.kind === "channel" ? `#${detail.title}` : detail.title || t("Unknown person");
  const placeholder = detail.kind === "channel" ? t("Message #{name}", { name: detail.title }) : t("Message {name}", { name: detail.title || t("Unknown person") });

  const moreItems = () => [
    ...(detail.kind !== "dm" && (detail.kind !== "channel" || detail.visibility === "public" || detail.role === "owner") ? [{ label: t("Add people"), onClick: () => setAdding(true) }] : []),
    { label: detail.muted ? t("Unmute") : t("Mute"), onClick: () => void act(api(`chat/conversations/${id}`, { method: "PATCH", body: { muted: !detail.muted } })) },
    ...(detail.kind !== "dm" ? [{ divider: true, label: "" }, { label: t("Leave"), danger: true, onClick: () => void leave() }] : []),
  ];

  const messageRow = (m: ChatMessage, prev: ChatMessage | undefined, inThread: boolean) => {
    const grouped = prev && !prev.deleted && prev.senderId === m.senderId && new Date(m.createdAt).getTime() - new Date(prev.createdAt).getTime() < GROUP_MS;
    const isEditing = editing?.id === m.id;
    return (
      <div key={m.id} className={`chat-msg${grouped ? " grouped" : ""}${m.mine ? " mine" : ""}${reacting?.messageId === m.id ? " reacting" : ""}`}>
        {grouped ? <span className="chat-msg-gutter" aria-hidden="true" /> : <Avatar name={m.senderName || "?"} size={28} />}
        <div className="chat-msg-main">
          {!grouped && <div className="chat-msg-head"><strong>{m.senderName || t("Unknown person")}</strong> <time dateTime={m.createdAt} className="muted">{fmt(m.createdAt, "time")}</time></div>}
          {m.deleted ? <p className="chat-msg-body muted"><em>{t("This message was deleted")}</em></p>
            : isEditing ? (
              <div className="chat-edit">
                <textarea className="input" autoFocus rows={2} value={editing.text} maxLength={4000} aria-label={t("Edit message")}
                  onChange={(e) => setEditing({ id: m.id, text: e.target.value })}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void saveEdit(); } else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setEditing(null); } }} />
                <div className="row"><button className="btn btn-primary" onClick={() => void saveEdit()}>{t("Save")}</button><button className="btn" onClick={() => setEditing(null)}>{t("Cancel")}</button></div>
              </div>
            ) : (
              <>
                {(m.body || m.editedAt) && <p className="chat-msg-body"><MessageText body={m.body} names={names} />{m.editedAt && <span className="muted chat-edited"> ({t("edited")})</span>}</p>}
                <MessageFiles messageId={m.id} files={m.files} />
              </>
            )}
          {!m.deleted && <Reactions reactions={m.reactions} onToggle={(e) => react(m.id, e)} onAdd={(anchor) => setReacting({ messageId: m.id, anchor })} />}
          {!inThread && m.replyCount > 0 && (
            <button className="chat-replies" onClick={() => setThread(m.id)}>
              {m.replyCount === 1 ? t("1 reply") : t("{n} replies", { n: m.replyCount })}
              {m.lastReplyAt && <span className="muted"> · {fmt(m.lastReplyAt, "time")}</span>}
            </button>
          )}
        </div>
        {!m.deleted && !isEditing && (
          <div className="chat-msg-actions" role="toolbar" aria-label={t("Message actions")}>
            <button className="tb" title={t("Add reaction")} aria-label={t("Add reaction")} aria-haspopup="true" onClick={(e) => setReacting({ messageId: m.id, anchor: e.currentTarget })}><SmilePlus size={15} /></button>
            {!inThread && <button className="tb" title={t("Reply in thread")} aria-label={t("Reply in thread")} onClick={() => setThread(m.id)}><MessageSquareReply size={15} /></button>}
            <button className="tb" title={m.pinned ? t("Unpin") : t("Pin")} aria-label={m.pinned ? t("Unpin") : t("Pin")} aria-pressed={m.pinned}
              onClick={() => void act(api(`chat/messages/${m.id}/pin`, { method: m.pinned ? "DELETE" : "POST" }))}>{m.pinned ? <PinOff size={15} /> : <Pin size={15} />}</button>
            {m.mine && <button className="tb" title={t("Edit")} aria-label={t("Edit")} onClick={() => setEditing({ id: m.id, text: m.body })}><Pencil size={15} /></button>}
            {m.mine && <button className="tb" title={t("Delete")} aria-label={t("Delete")} onClick={() => void remove(m)}><Trash2 size={15} /></button>}
          </div>
        )}
      </div>
    );
  };

  /** Messages with a line between days, and one before the first unread message. */
  const withDays = (msgs: ChatMessage[], inThread: boolean, readAt: string | null) => {
    let firstUnread = readAt ? msgs.findIndex((m) => !m.mine && m.createdAt > readAt) : -1;
    if (firstUnread === 0 && !inThread && page.nextBefore === null && msgs.every((m) => !m.mine)) firstUnread = -1; // a whole new chat: no line needed
    return msgs.map((m, i) => {
      const prev = msgs[i - 1];
      const newDay = !prev || dayLabel(prev.createdAt, now) !== dayLabel(m.createdAt, now);
      return (
        <Fragment key={m.id}>
          {newDay && <div className="chat-day" role="separator"><span>{dayLabel(m.createdAt, now)}</span></div>}
          {i === firstUnread && <div className="chat-new-line" role="separator"><span>{t("New")}</span></div>}
          {messageRow(m, newDay ? undefined : prev, inThread)}
        </Fragment>
      );
    });
  };

  return (
    <div className={`chat-conv${dragging ? " dropping" : ""}`}
      onDragEnter={(e) => { if (hasFiles(e)) { e.preventDefault(); setDragging(true); } }}
      onDragOver={(e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(e) => { if (!hasFiles(e)) return; e.preventDefault(); setDragging(false); composer.current?.addFiles([...e.dataTransfer.files]); }}>
      {dragging && <div className="chat-drop" aria-hidden="true"><Upload size={26} /><span>{t("Drop files to send them")}</span></div>}
      <div className="chat-conv-head">
        <button className="tb" onClick={thread ? () => setThread(null) : onBack} aria-label={thread ? t("Back to the conversation") : t("Back")} title={thread ? t("Back to the conversation") : t("Back")}><ArrowLeft size={17} /></button>
        <Avatar name={detail.title || "?"} kind={detail.kind} visibility={detail.visibility} presence={other?.presence} size={30} />
        <div className="chat-conv-title">
          <h3 id={`chat-title-${id}`}>{thread ? t("Thread") : title}</h3>
          <span className="muted">{thread ? title : subtitle}</span>
        </div>
        {!thread && (
          <>
            <button className="tb" aria-pressed={detail.pinned} title={detail.pinned ? t("Unpin conversation") : t("Pin conversation")} aria-label={detail.pinned ? t("Unpin conversation") : t("Pin conversation")}
              onClick={() => void act(api(`chat/conversations/${id}`, { method: "PATCH", body: { pinned: !detail.pinned } }))}>{detail.pinned ? <PinOff size={16} /> : <Pin size={16} />}</button>
            <button className="tb" title={t("More")} aria-label={t("More")} aria-haspopup="menu" onClick={(e) => menu.openAt(e.currentTarget, moreItems())}><MoreHorizontal size={16} /></button>
          </>
        )}
      </div>
      {thread ? (
        <ChatThread key={thread} rootId={thread} refresh={refresh} render={(v) => (
          <>
            <div className="chat-msgs" ref={list} role="log" aria-labelledby={`chat-title-${id}`}>
              {messageRow(v.root, undefined, true)}
              <div className="chat-thread-count muted">{v.replies.length === 1 ? t("1 reply") : t("{n} replies", { n: v.replies.length })}</div>
              {withDays(v.replies, true, v.lastReadAt)}
            </div>
            <TypingLine names={typing.names} />
            {!v.root.deleted && <ChatComposer ref={composer} conversationId={id} members={mentionable} placeholder={t("Reply in thread")} onSend={(b, mm, f) => send(b, mm, f, v.root.id)} onTyping={signalTyping} />}
          </>
        )} />
      ) : (
        <>
          <div className="chat-msgs" ref={list} role="log" aria-labelledby={`chat-title-${id}`}
            onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
            {page.nextBefore && <div className="chat-older"><button className="btn" onClick={() => void loadOlder()} disabled={loadingOlder}>{loadingOlder ? t("Loading…") : t("Load older messages")}</button></div>}
            {page.messages.length === 0 && <p className="muted chat-pad chat-first">{detail.kind === "channel" ? t("This is the start of #{name}.", { name: detail.title }) : t("Say hello to start the conversation.")}</p>}
            {detail.kind === "channel" && detail.description && !page.nextBefore && <p className="muted chat-pad chat-desc">{detail.description}</p>}
            {withDays(page.messages, false, page.lastReadAt)}
          </div>
          <TypingLine names={typing.names} />
          <ChatComposer ref={composer} conversationId={id} members={mentionable} placeholder={placeholder} onSend={(b, mm, f) => send(b, mm, f)} onTyping={signalTyping} />
        </>
      )}
      {menu.node}
      {reacting && <ReactionPicker anchor={reacting.anchor} onPick={(e) => react(reacting.messageId, e)} onClose={() => setReacting(null)} />}
      {adding && <AddPeopleDialog conversation={detail} onClose={() => setAdding(false)} onDone={() => { setAdding(false); chatChanged(id); }} />}
    </div>
  );
}

/** Loads a thread (again on changes) and marks unread replies read; the parent draws it. */
function ChatThread({ rootId, refresh, render }: { rootId: string; refresh: number; render: (v: ThreadView) => React.ReactNode }) {
  const [view, setView] = useState<ThreadView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    api<ThreadView>(`chat/messages/${rootId}/thread`).then((v) => {
      if (!live) return;
      setView(v);
      setError(null);
      const unread = v.replies.some((r) => !r.mine && (!v.lastReadAt || r.createdAt > v.lastReadAt));
      if (unread && document.visibilityState === "visible") void api(`chat/messages/${rootId}/thread/read`, { method: "POST" }).then(() => chatChanged(null), () => undefined);
    }, (e: unknown) => { if (live) setError(errText(e)); });
    return () => { live = false; };
  }, [rootId, refresh]);
  if (error) return <p className="error chat-pad" role="alert">{error}</p>;
  if (!view) return <p className="muted chat-pad">{t("Loading…")}</p>;
  return <>{render(view)}</>;
}
