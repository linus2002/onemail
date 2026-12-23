"use client";
/**
 * Team chat, docked at the right like the sticky notes: people, direct and group chats, channels, threads and
 * pins, with search, a filter for messages that mention you and your presence status.
 *
 * Always mounted (closed it renders nothing but keeps the rail badge and presence up to date): it sends a presence
 * heartbeat every minute while the app is open, and listens for live chat changes from the app's events stream.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AtSign, Hash, Maximize2, MessageCircle, MessagesSquare, Minimize2, Pin, Plus, Search, Users, X } from "lucide-react";
import { api } from "../api";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";
import { isModalOpen, useMenu, useToast } from "../mail/ui";
import { ChatConversation } from "./ChatConversation";
import { NewChannelDialog, NewChatDialog } from "./ChatDialogs";
import { Avatar, Empty, MessageText, PRESENCE_LABEL, PresenceDot, shortWhen, useSlowTick } from "./parts";
import { CHAT_EVENT, chatChanged, clearTarget, liveChatChanged, refreshSummary, setChatOpen, toggleChat, useChat } from "./store";
import type { ChannelItem, ChatMessage, ConversationDetail, ConversationItem, ManualStatus, Person, Pins, Presence, SearchResult, ThreadItem } from "./types";

type Tab = "pins" | "chats" | "channels" | "threads" | "people";
const TABS: { key: Tab; label: string; icon: typeof Pin }[] = [
  { key: "pins", label: "My pins", icon: Pin },
  { key: "chats", label: "Chats", icon: MessageCircle },
  { key: "channels", label: "Channels", icon: Hash },
  { key: "threads", label: "Threads", icon: MessagesSquare },
  { key: "people", label: "People", icon: Users },
];
const STATUS_LABEL: Record<ManualStatus, string> = { available: "Available", busy: "Busy", away: "Away", offline: "Appear offline" };
const HEARTBEAT_MS = 60_000;
const PEOPLE_POLL_MS = 60_000;
/** Lists that needn't follow every change (people, channels to join, mentions) refetch at most this often. */
const SLOW_MS = 30_000;
/** Conversations per "Show more" (the server's page), and at most. */
const LIST_PAGE = 100, LIST_MAX = 1000;
/** Messages are searched from this many characters (the server's MIN_MESSAGE_SEARCH). */
const MIN_MESSAGE_SEARCH = 3;

/**
 * Loads `path` now and again whenever `refresh` changes; null while loading the first time. keep: while another
 * path loads (a longer list), the last one's data stays on screen.
 */
function useLoad<T>(path: string | null, refresh: number, keep = false) {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string | null }>({ path: null, data: null, error: null });
  useEffect(() => {
    if (!path) return;
    let live = true;
    api<T>(path).then((data) => { if (live) setState({ path, data, error: null }); }, (e: unknown) => { if (live) setState((s) => ({ path, data: s.path === path ? s.data : null, error: errText(e) })); });
    return () => { live = false; };
  }, [path, refresh]);
  // Data for another path (the search changed) isn't shown as this one's.
  return state.path === path || keep ? state : { path, data: null, error: null };
}

/** The person's chats or channels, LIST_PAGE more at a time. */
function useConversations(kind: "chats" | "channels", tick: number) {
  const [limit, setLimit] = useState(LIST_PAGE);
  const res = useLoad<ConversationItem[]>(`chat/conversations?kind=${kind}&limit=${limit}`, tick, true);
  const more = !!res.data && res.data.length >= limit && limit < LIST_MAX ? () => setLimit((n) => Math.min(n + LIST_PAGE, LIST_MAX)) : null;
  return { ...res, more };
}

function ShowMore({ onMore }: { onMore: (() => void) | null }) {
  return onMore ? <div className="chat-older"><button className="btn" onClick={onMore}>{t("Show more")}</button></div> : null;
}

// ---------------------------------------------------------------- the rail button
export function ChatButton({ onOpen }: { onOpen?: () => void }) {
  const { open, summary } = useChat();
  const n = summary.unread;
  return (
    <button className={`icon-btn chat-rail-btn${open ? " active" : ""}`} aria-pressed={open}
      title={n ? t("Chat ({n} unread)", { n }) : t("Chat")} aria-label={n ? t("Chat ({n} unread)", { n }) : t("Chat")}
      onClick={() => { if (!open) onOpen?.(); toggleChat(); }}>
      <MessageCircle size={18} />
      {n > 0 && <span className="chat-badge" aria-hidden="true">{n > 99 ? "99+" : n}</span>}
    </button>
  );
}

// ---------------------------------------------------------------- the panel
export function ChatPanel() {
  const { open, target, tick } = useChat();
  const toast = useToast();
  const statusMenu = useMenu();
  const panel = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<Tab>("chats");
  const [conversation, setConversation] = useState<{ id: string; thread: string | null } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [mentionsOnly, setMentionsOnly] = useState(false);
  const [dialog, setDialog] = useState<"chat" | "channel" | null>(null);
  const [status, setStatus] = useState<ManualStatus>("available");
  const [announcement, setAnnouncement] = useState("");
  const [peopleTick, setPeopleTick] = useState(0);

  // A notification's link (or anything else) asked for a conversation: show it, each time it is asked for (also
  // the same one again, after going back to the list).
  const [seenTarget, setSeenTarget] = useState(0);
  if (target && target.seq !== seenTarget) {
    setSeenTarget(target.seq);
    setConversation({ id: target.id, thread: target.thread });
    setMentionsOnly(false);
    setSearching(false);
  }
  useEffect(() => { if (target) clearTarget(); }, [target]);

  // Live changes from the app's events stream (gathered: store.ts), and the badge on start.
  useEffect(() => {
    void refreshSummary();
    const on = (e: Event) => liveChatChanged((e as CustomEvent<{ conversationId?: string }>).detail?.conversationId ?? null);
    window.addEventListener(CHAT_EVENT, on);
    // Missed events (a dropped connection) are caught up every few minutes.
    const poll = setInterval(() => void refreshSummary(), 5 * 60_000);
    return () => { window.removeEventListener(CHAT_EVENT, on); clearInterval(poll); };
  }, []);

  // Presence: a heartbeat every minute while the app is open, saying whether the person did anything since the last.
  useEffect(() => {
    let lastActivity = Date.now();
    const activity = () => { lastActivity = Date.now(); };
    const events = ["keydown", "pointerdown", "mousemove", "wheel", "touchstart"] as const;
    events.forEach((ev) => window.addEventListener(ev, activity, { passive: true }));
    const beat = () => api<{ status: ManualStatus }>("chat/presence/heartbeat", { body: { active: document.visibilityState === "visible" && Date.now() - lastActivity < HEARTBEAT_MS + 5000 } })
      .then((r) => setStatus(r.status), () => undefined);
    void beat();
    const timer = setInterval(() => void beat(), HEARTBEAT_MS);
    const onVisible = () => { if (document.visibilityState === "visible") { activity(); void beat(); } };
    document.addEventListener("visibilitychange", onVisible);
    return () => { events.forEach((ev) => window.removeEventListener(ev, activity)); clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, []);

  // People's presence is polled while the People tab is on screen.
  useEffect(() => {
    if (!open || tab !== "people" || conversation) return;
    const i = setInterval(() => setPeopleTick((n) => n + 1), PEOPLE_POLL_MS);
    return () => clearInterval(i);
  }, [open, tab, conversation]);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const close = useCallback(() => setChatOpen(false), []);
  // Esc closes the panel when focus is in it and nothing else (a menu, a dialog, the mention list) took the key.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isModalOpen()) return;
      const active = document.activeElement;
      if (active && active !== document.body && !panel.current?.contains(active)) return;
      if (searching) { setSearching(false); setQuery(""); return; }
      close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, close, searching]);

  const announce = useCallback((text: string) => setAnnouncement(text), []);
  const openConversation = (id: string, thread: string | null = null) => { setConversation({ id, thread }); setSearching(false); setQuery(""); setMentionsOnly(false); };
  const backToList = () => { setConversation(null); requestAnimationFrame(() => panel.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus()); };
  const opened = (c: ConversationDetail) => { setDialog(null); chatChanged(c.id); openConversation(c.id); };
  const fail = (e: unknown) => toast({ text: errText(e), kind: "error" });
  const openPerson = (p: Person) => api<ConversationDetail>("chat/conversations", { body: { userIds: [p.id] } }).then(opened, fail);
  const join = (c: ChannelItem) => api<ConversationDetail>(`chat/conversations/${c.id}/join`, { method: "POST" }).then(opened, fail);
  const chooseStatus = (s: ManualStatus) => api<{ status: ManualStatus }>("chat/presence", { method: "PUT", body: { status: s } }).then((r) => setStatus(r.status), fail);

  if (!open) return null;

  const onTabKey = (e: React.KeyboardEvent, i: number) => {
    const next = e.key === "ArrowRight" ? (i + 1) % TABS.length : e.key === "ArrowLeft" ? (i - 1 + TABS.length) % TABS.length : e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    setTab(TABS[next]!.key);
    (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };
  const myDot: Presence = status === "available" ? "available" : status;

  return (
    <div ref={panel} className={`chat-panel${expanded ? " expanded" : ""}`} role="dialog" aria-label={t("Chat")}>
      <div className="chat-head">
        <strong className="chat-head-title">{t("Chat")}</strong>
        <button className="tb chat-status-btn" aria-haspopup="menu" title={t("Your status: {status}", { status: t(STATUS_LABEL[status]) })}
          aria-label={t("Your status: {status}", { status: t(STATUS_LABEL[status]) })}
          onClick={(e) => statusMenu.openAt(e.currentTarget, (Object.keys(STATUS_LABEL) as ManualStatus[]).map((s) => ({ label: t(STATUS_LABEL[s]), radio: true, checked: s === status, onClick: () => void chooseStatus(s) })))}>
          <PresenceDot presence={myDot} label={false} /><span className="chat-status-text">{t(STATUS_LABEL[status])}</span>
        </button>
        <span className="tb-spacer" />
        <button className="tb" aria-pressed={searching} title={t("Search chat")} aria-label={t("Search chat")} onClick={() => { setSearching((v) => !v); setQuery(""); }}><Search size={16} /></button>
        <button className="tb" aria-pressed={mentionsOnly} title={t("Messages that mention you")} aria-label={t("Messages that mention you")} onClick={() => { setMentionsOnly((v) => !v); setConversation(null); }}><AtSign size={16} /></button>
        <button className="tb chat-expand" title={expanded ? t("Make smaller") : t("Make larger")} aria-label={expanded ? t("Make smaller") : t("Make larger")} onClick={() => setExpanded((v) => !v)}>{expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>
        <button className="tb" title={t("Close")} aria-label={t("Close")} onClick={close}><X size={17} /></button>
      </div>
      {searching && (
        <div className="chat-search">
          <Search size={15} aria-hidden="true" />
          <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("Search people, chats, channels and messages")} aria-label={t("Search chat")} maxLength={100} />
        </div>
      )}
      <div className="chat-body">
        {searching && debounced ? <SearchView q={debounced} onPerson={openPerson} onConversation={(id) => openConversation(id)} onJoin={join} onMessage={(m) => openConversation(m.conversationId, m.parentId)} />
          : conversation ? <ChatConversation key={`${conversation.id}:${conversation.thread ?? ""}`} id={conversation.id} initialThread={conversation.thread} onBack={backToList} announce={announce} />
            : mentionsOnly ? <MentionsView tick={tick} onMessage={(m) => openConversation(m.conversationId, m.parentId)} />
              : (
                <div role="tabpanel" id={`chat-tab-${tab}`} aria-labelledby={`chat-tabbtn-${tab}`} className="chat-tabpanel">
                  {tab === "chats" && <ChatsTab tick={tick} onOpen={(id) => openConversation(id)} onNew={() => setDialog("chat")} />}
                  {tab === "channels" && <ChannelsTab tick={tick} onOpen={(id) => openConversation(id)} onJoin={join} onNew={() => setDialog("channel")} />}
                  {tab === "threads" && <ThreadsTab tick={tick} onOpen={(m) => openConversation(m.conversationId, m.id)} />}
                  {tab === "people" && <PeopleTab tick={tick} extra={peopleTick} onOpen={openPerson} />}
                  {tab === "pins" && <PinsTab tick={tick} onConversation={(id) => openConversation(id)} onMessage={(m) => openConversation(m.conversationId, m.parentId)} />}
                </div>
              )}
      </div>
      {!conversation && !(searching && debounced) && !mentionsOnly && (
        <div className="chat-tabs" role="tablist" aria-label={t("Chat sections")}>
          {TABS.map((x, i) => {
            const Icon = x.icon;
            return (
              <button key={x.key} role="tab" id={`chat-tabbtn-${x.key}`} aria-selected={tab === x.key} aria-controls={`chat-tab-${x.key}`} tabIndex={tab === x.key ? 0 : -1}
                className={`chat-tab${tab === x.key ? " active" : ""}`} onClick={() => setTab(x.key)} onKeyDown={(e) => onTabKey(e, i)}>
                <Icon size={17} aria-hidden="true" /><span>{t(x.label)}</span><TabCount tab={x.key} />
              </button>
            );
          })}
        </div>
      )}
      <div className="sr-only" aria-live="polite" role="status">{announcement}</div>
      {statusMenu.node}
      {dialog === "chat" && <NewChatDialog onClose={() => setDialog(null)} onDone={opened} />}
      {dialog === "channel" && <NewChannelDialog onClose={() => setDialog(null)} onDone={opened} />}
    </div>
  );
}

function TabCount({ tab }: { tab: Tab }) {
  const { summary } = useChat();
  const n = tab === "chats" ? summary.chats : tab === "channels" ? summary.channels : tab === "threads" ? summary.threads : 0;
  return n > 0 ? <span className="chat-tab-count" aria-label={t("{n} unread", { n })}>{n > 99 ? "99+" : n}</span> : null;
}

function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(i); }, []);
  return now;
}

function Loading({ error }: { error: string | null }) {
  return error ? <p className="error chat-pad" role="alert">{error}</p> : <p className="muted chat-pad">{t("Loading…")}</p>;
}

// ---------------------------------------------------------------- rows
function ConversationRow({ c, now, onOpen }: { c: ConversationItem; now: number; onOpen: (id: string) => void }) {
  const title = c.kind === "channel" ? `#${c.title}` : c.title || t("Unknown person");
  const preview = c.lastMessage ? (c.lastMessage.deleted ? t("This message was deleted") : `${c.lastMessage.mine ? t("You") : c.lastMessage.senderName}: ${c.lastMessage.body || t("Sent a file")}`) : c.kind === "channel" ? c.description : "";
  return (
    <li>
      <button className={`chat-row${c.unread ? " unread" : ""}`} onClick={() => onOpen(c.id)}>
        <Avatar name={c.title || "?"} kind={c.kind} visibility={c.visibility} presence={c.presence} />
        <span className="chat-row-main">
          <span className="chat-row-title">{title}</span>
          {preview && <span className="chat-row-sub muted">{preview}</span>}
        </span>
        <span className="chat-row-side">
          {c.lastMessage && <time className="muted" dateTime={c.lastMessage.createdAt}>{shortWhen(c.lastMessage.createdAt, now)}</time>}
          {c.unread > 0 && <span className="chat-unread" aria-label={t("{n} unread", { n: c.unread })}>{c.unread > 99 ? "99+" : c.unread}</span>}
        </span>
      </button>
    </li>
  );
}

function MessageRow({ m, now, onOpen }: { m: ChatMessage; now: number; onOpen: (m: ChatMessage) => void }) {
  return (
    <li>
      <button className="chat-row chat-row-msg" onClick={() => onOpen(m)}>
        <Avatar name={m.senderName || "?"} size={28} />
        <span className="chat-row-main">
          <span className="chat-row-title">{m.senderName || t("Unknown person")} <span className="muted chat-row-where">· {m.conversationKind === "channel" ? `#${m.conversationTitle}` : m.conversationTitle}</span></span>
          <span className="chat-row-sub"><MessageText body={m.body.length > 200 ? `${m.body.slice(0, 199)}…` : m.body} /></span>
        </span>
        <span className="chat-row-side"><time className="muted" dateTime={m.createdAt}>{shortWhen(m.createdAt, now)}</time></span>
      </button>
    </li>
  );
}

function PersonRow({ p, onOpen }: { p: Person; onOpen: (p: Person) => void }) {
  return (
    <li>
      <button className="chat-row" onClick={() => onOpen(p)} aria-label={`${p.name}, ${t(PRESENCE_LABEL[p.presence])}`}>
        <Avatar name={p.name} presence={p.presence} />
        <span className="chat-row-main">
          <span className="chat-row-title">{p.name}</span>
          <span className="chat-row-sub muted">{t(PRESENCE_LABEL[p.presence])}{p.jobTitle ? ` · ${p.jobTitle}` : ""}</span>
        </span>
      </button>
    </li>
  );
}

// ---------------------------------------------------------------- tabs
function ChatsTab({ tick, onOpen, onNew }: { tick: number; onOpen: (id: string) => void; onNew: () => void }) {
  const { data, error, more: showMore } = useConversations("chats", tick);
  const [filter, setFilter] = useState<"recent" | "unread">("recent");
  const now = useNow();
  if (!data) return <Loading error={error} />;
  const unread = data.filter((c) => c.unread > 0);
  const shown = filter === "unread" ? unread : data;
  return (
    <>
      <div className="chat-tools">
        <div className="chat-chips" role="group" aria-label={t("Show")}>
          <button className={`chat-chip${filter === "recent" ? " on" : ""}`} aria-pressed={filter === "recent"} onClick={() => setFilter("recent")}>{t("Recent")}</button>
          <button className={`chat-chip${filter === "unread" ? " on" : ""}`} aria-pressed={filter === "unread"} onClick={() => setFilter("unread")}>{t("Unread ({n})", { n: unread.length })}</button>
        </div>
        <span className="tb-spacer" />
        <button className="tb" title={t("Start a chat")} aria-label={t("Start a chat")} onClick={onNew}><Plus size={17} /></button>
      </div>
      {shown.length === 0 ? (
        filter === "unread" && data.length ? <Empty title={t("You're all caught up")} />
          : <Empty title={t("No chats yet")} hint={t("Chat one-to-one or with a few colleagues.")} action={<button className="btn btn-primary" onClick={onNew}><Plus size={15} />{t("Start a chat")}</button>} />
      ) : <><ul className="chat-list">{shown.map((c) => <ConversationRow key={c.id} c={c} now={now} onOpen={onOpen} />)}</ul><ShowMore onMore={showMore} /></>}
    </>
  );
}

function ChannelsTab({ tick, onOpen, onJoin, onNew }: { tick: number; onOpen: (id: string) => void; onJoin: (c: ChannelItem) => void; onNew: () => void }) {
  const mine = useConversations("channels", tick);
  const more = useLoad<ChannelItem[]>("chat/channels/browse", useSlowTick(tick, SLOW_MS));
  const now = useNow();
  if (!mine.data) return <Loading error={mine.error} />;
  const others = more.data ?? [];
  return (
    <>
      <div className="chat-tools">
        <span className="chat-tools-label">{t("Your channels")}</span>
        <span className="tb-spacer" />
        <button className="tb" title={t("Create a channel")} aria-label={t("Create a channel")} onClick={onNew}><Plus size={17} /></button>
      </div>
      {mine.data.length === 0 && others.length === 0 ? (
        <Empty title={t("No channels yet")} hint={t("Channels keep a team's conversation in one place.")} action={<button className="btn btn-primary" onClick={onNew}><Plus size={15} />{t("Create a channel")}</button>} />
      ) : (
        <>
          {mine.data.length === 0 ? <p className="muted chat-pad">{t("You haven't joined any channels yet.")}</p>
            : <><ul className="chat-list">{mine.data.map((c) => <ConversationRow key={c.id} c={c} now={now} onOpen={onOpen} />)}</ul><ShowMore onMore={mine.more} /></>}
          {others.length > 0 && (
            <>
              <h4 className="chat-section">{t("More channels to join")}</h4>
              <ul className="chat-list">
                {others.map((c) => (
                  <li key={c.id} className="chat-row chat-row-static">
                    <Avatar name={c.name} kind="channel" />
                    <span className="chat-row-main">
                      <span className="chat-row-title">#{c.name}</span>
                      <span className="chat-row-sub muted">{c.description || t("{n} members", { n: c.memberCount })}</span>
                    </span>
                    <button className="btn" onClick={() => onJoin(c)} aria-label={t("Join #{name}", { name: c.name })}>{t("Join")}</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </>
  );
}

function ThreadsTab({ tick, onOpen }: { tick: number; onOpen: (m: ChatMessage) => void }) {
  const { data, error } = useLoad<ThreadItem[]>("chat/threads", tick);
  const now = useNow();
  if (!data) return <Loading error={error} />;
  if (!data.length) return <Empty title={t("No threads yet")} hint={t("Reply to a message to start a thread. Threads you start or reply in show here.")} />;
  return (
    <ul className="chat-list">
      {data.map((x) => (
        <li key={x.root.id}>
          <button className={`chat-row${x.unread ? " unread" : ""}`} onClick={() => onOpen(x.root)}>
            <Avatar name={x.conversationTitle || "?"} kind={x.conversationKind} size={28} />
            <span className="chat-row-main">
              <span className="chat-row-title">{x.conversationKind === "channel" ? `#${x.conversationTitle}` : x.conversationTitle}</span>
              <span className="chat-row-sub">{x.root.senderName}: {x.root.body.length > 140 ? `${x.root.body.slice(0, 139)}…` : x.root.body}</span>
              <span className="chat-row-sub muted">{x.replyCount === 1 ? t("1 reply") : t("{n} replies", { n: x.replyCount })} · {t("last {when}", { when: shortWhen(x.lastReplyAt, now) })}</span>
            </span>
            {x.unread && <span className="chat-unread-dot" aria-label={t("Unread")} />}
          </button>
        </li>
      ))}
    </ul>
  );
}

function PeopleTab({ tick, extra, onOpen }: { tick: number; extra: number; onOpen: (p: Person) => void }) {
  const { data, error } = useLoad<Person[]>("chat/people", useSlowTick(tick, SLOW_MS) + extra);
  if (!data) return <Loading error={error} />;
  if (!data.length) return <Empty title={t("No colleagues yet")} hint={t("People in your organization show here.")} />;
  const groups: { key: Person["group"]; label: string }[] = [{ key: "recent", label: "Recent" }, { key: "frequent", label: "Frequent" }, { key: "other", label: "Everyone" }];
  return (
    <>
      {groups.map((g) => {
        const list = data.filter((p) => p.group === g.key);
        if (!list.length) return null;
        return (
          <section key={g.key} aria-label={t(g.label)}>
            <h4 className="chat-section">{t(g.label)}</h4>
            <ul className="chat-list">{list.map((p) => <PersonRow key={p.id} p={p} onOpen={onOpen} />)}</ul>
          </section>
        );
      })}
    </>
  );
}

function PinsTab({ tick, onConversation, onMessage }: { tick: number; onConversation: (id: string) => void; onMessage: (m: ChatMessage) => void }) {
  const { data, error } = useLoad<Pins>("chat/pins", tick);
  const now = useNow();
  if (!data) return <Loading error={error} />;
  if (!data.conversations.length && !data.messages.length) return <Empty title={t("Nothing pinned yet")} hint={t("Pin a chat, a channel or a message to find it here quickly.")} />;
  return (
    <>
      {data.conversations.length > 0 && <><h4 className="chat-section">{t("Pinned conversations")}</h4><ul className="chat-list">{data.conversations.map((c) => <ConversationRow key={c.id} c={c} now={now} onOpen={onConversation} />)}</ul></>}
      {data.messages.length > 0 && <><h4 className="chat-section">{t("Pinned messages")}</h4><ul className="chat-list">{data.messages.map((m) => <MessageRow key={m.id} m={m} now={now} onOpen={onMessage} />)}</ul></>}
    </>
  );
}

function MentionsView({ tick, onMessage }: { tick: number; onMessage: (m: ChatMessage) => void }) {
  const { data, error } = useLoad<ChatMessage[]>("chat/mentions", useSlowTick(tick, SLOW_MS));
  const now = useNow();
  return (
    <div className="chat-tabpanel">
      <h4 className="chat-section">{t("Messages that mention you")}</h4>
      {!data ? <Loading error={error} /> : !data.length ? <Empty title={t("No mentions yet")} hint={t("When someone @mentions you, the message shows here.")} />
        : <ul className="chat-list">{data.map((m) => <MessageRow key={m.id} m={m} now={now} onOpen={onMessage} />)}</ul>}
    </div>
  );
}

/** Results for what was typed; not refetched on every chat change (typing again searches again). */
function SearchView({ q, onPerson, onConversation, onJoin, onMessage }: {
  q: string; onPerson: (p: Person) => void; onConversation: (id: string) => void; onJoin: (c: ChannelItem) => void; onMessage: (m: ChatMessage) => void;
}) {
  const { data, error } = useLoad<SearchResult>(`chat/search?q=${encodeURIComponent(q)}`, 0);
  const now = useNow();
  if (!data) return <Loading error={error} />;
  const short = [...q].length < MIN_MESSAGE_SEARCH;
  const shortNote = short ? <p className="muted chat-pad">{t("Type at least 3 characters to search messages too.")}</p> : null;
  const nothing = !data.people.length && !data.conversations.length && !data.channels.length && !data.messages.length;
  if (nothing) return <><Empty title={t("Nothing found for \"{q}\"", { q })} />{shortNote}</>;
  return (
    <div className="chat-tabpanel" aria-label={t("Search results")}>
      {shortNote}
      {data.people.length > 0 && <><h4 className="chat-section">{t("People")}</h4><ul className="chat-list">{data.people.map((p) => <PersonRow key={p.id} p={p} onOpen={onPerson} />)}</ul></>}
      {data.conversations.length > 0 && <><h4 className="chat-section">{t("Chats and channels")}</h4><ul className="chat-list">{data.conversations.map((c) => <ConversationRow key={c.id} c={c} now={now} onOpen={onConversation} />)}</ul></>}
      {data.channels.length > 0 && (
        <>
          <h4 className="chat-section">{t("More channels to join")}</h4>
          <ul className="chat-list">
            {data.channels.map((c) => (
              <li key={c.id} className="chat-row chat-row-static">
                <Avatar name={c.name} kind="channel" />
                <span className="chat-row-main"><span className="chat-row-title">#{c.name}</span><span className="chat-row-sub muted">{c.description}</span></span>
                <button className="btn" onClick={() => onJoin(c)} aria-label={t("Join #{name}", { name: c.name })}>{t("Join")}</button>
              </li>
            ))}
          </ul>
        </>
      )}
      {data.messages.length > 0 && <><h4 className="chat-section">{t("Messages")}</h4><ul className="chat-list">{data.messages.map((m) => <MessageRow key={m.id} m={m} now={now} onOpen={onMessage} />)}</ul></>}
    </div>
  );
}
