"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "../api";
import { Composer, type ComposeInit } from "./Composer";
import { MessageList } from "./MessageList";
import { Reader } from "./Reader";
import { Settings } from "./Settings";
import {
  Archive, Bell, ChevronDown, Filter, FolderInput, Inbox, Keyboard, LayoutList, Mail, Mail as MailIcon, MailOpen, MessagesSquare, Moon, MoreVertical, ArrowDownUp,
  PanelBottom, PanelRight, Paperclip, PenLine, RefreshCw, Rows3, Search, SearchCheck, Settings as SettingsIcon, SquarePlus, Sun, Tag as TagIcon, Trash2, X,
} from "lucide-react";
import { Bookmark, CalendarDays, ListTodo, MessageSquareText, NotebookPen, Users } from "lucide-react";
import { BookmarksApp } from "../apps/BookmarksApp";
import { StreamsApp } from "../apps/StreamsApp";
import { CalendarApp } from "../apps/CalendarApp";
import { ContactsApp } from "../apps/ContactsApp";
import { NotesApp } from "../apps/NotesApp";
import { TodoApp } from "../apps/TodoApp";
import { formatSize, type Action, type Folder, type ListItem, type Mailbox, type MessageDetail, type Preferences, type Tag, type View } from "./types";
import SecureAccount from "./SecureAccount";
import { EmptyState, Modal, PromptModal, ToastProvider, useMenu, useToast, type MenuItem } from "./ui";
import { configureRegion, deviceTimeZone, fmt as fmtDate, fromInput, toInput } from "../time";

const VIEWS: [View, string, boolean?][] = [
  [{ kind: "unread" }, "Unread", true], [{ kind: "all" }, "All messages"], [{ kind: "flagged" }, "Flagged"],
  [{ kind: "flagged", flag: "important" }, "  Important"], [{ kind: "flagged", flag: "info" }, "  Info"], [{ kind: "flagged", flag: "followup" }, "  Follow-up"],
  [{ kind: "archived" }, "Archived"], [{ kind: "attachments" }, "With attachments"],
];

type AppKey = "mail" | "calendar" | "todo" | "notes" | "contacts" | "bookmarks" | "streams";
const APPS: { key: AppKey; label: string; Icon: typeof Mail }[] = [
  { key: "mail", label: "Mail", Icon: Mail }, { key: "calendar", label: "Calendar", Icon: CalendarDays }, { key: "todo", label: "ToDo", Icon: ListTodo },
  { key: "notes", label: "Notes", Icon: NotebookPen }, { key: "contacts", label: "Contacts", Icon: Users }, { key: "bookmarks", label: "Bookmarks", Icon: Bookmark },
  { key: "streams", label: "Streams", Icon: MessageSquareText },
];

const LAST_MAILBOX = "rm.mailbox";
type Tab = { id: string; kind: "mail" } | { id: string; kind: "compose"; init: ComposeInit; title: string; mailboxId: string } | { id: string; kind: "settings" } | { id: string; kind: "message"; messageId: string; conversationId: string | null; title: string };

export default function MailApp() {
  // The organization's security policy may require steps (new password, two-factor) before the app can be used.
  const [gate, setGate] = useState<"loading" | "ok" | { requiredActions: ("password_change" | "mfa_setup")[]; passwordRules: string[] }>("loading");
  useEffect(() => {
    api<{ requiredActions?: ("password_change" | "mfa_setup")[]; passwordRules?: string[] }>("me").then(
      (r) => setGate(r.requiredActions?.length ? { requiredActions: r.requiredActions, passwordRules: r.passwordRules ?? [] } : "ok"),
      () => setGate("ok"),
    );
  }, []);
  if (gate === "loading") return null;
  if (gate !== "ok") return <SecureAccount actions={gate.requiredActions} passwordRules={gate.passwordRules} />;
  return <ToastProvider><Workspace /></ToastProvider>;
}

function viewParams(v: View): Record<string, string> {
  switch (v.kind) {
    case "folder": return { view: "folder", folderId: v.folderId };
    case "flagged": return v.flag ? { view: "flagged", flag: v.flag } : { view: "flagged" };
    case "tag": return { view: "tag", tagId: v.tagId };
    default: return { view: v.kind };
  }
}

function Workspace() {
  const toast = useToast();
  const menu = useMenu();
  const [me, setMe] = useState<{ user: { email: string; displayName: string }; orgRole: "super_admin" | "admin" | "user"; adminAccess?: boolean; mailboxes: Mailbox[]; preferences: Preferences } | null>(null);
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  const [mailboxId, setMailboxId] = useState<string | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [view, setView] = useState<View | null>(null);
  type Sort = "date_desc" | "date_asc" | "size_desc" | "size_asc";
  const [sort, setSort] = useState<Sort>("date_desc");
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [items, setItems] = useState<ListItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [searchErrors, setSearchErrors] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<ListItem | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [tabs, setTabs] = useState<Tab[]>([{ id: "mail", kind: "mail" }]);
  const [activeTab, setActiveTab] = useState("mail");
  const [paneOpen, setPaneOpen] = useState(true);
  const [prompt, setPrompt] = useState<null | { title: string; label: string; initial?: string; onSubmit: (v: string) => Promise<void> }>(null);
  const [advanced, setAdvanced] = useState(false);
  const [shortcutsHelp, setShortcutsHelp] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [app, setApp] = useState<AppKey>("mail");
  const [streamTick, setStreamTick] = useState(0);
  const [streamFocus, setStreamFocus] = useState<string | null>(null);
  const [recent, setRecent] = useState<{ from: string; subject: string; folderId: string }[]>([]);
  const [notes, setNotes] = useState<{ id: string; title: string; body: string | null; link: string | null; readAt: string | null }[]>([]);
  const loadNotes = useCallback(() => api<typeof notes>("notifications").then(setNotes, () => undefined), []);
  const listVersion = useRef(0);
  const mailboxIdRef = useRef<string | null>(null);
  mailboxIdRef.current = mailboxId;
  const seenEvents = useRef(new Set<string>());

  // ---------------------------------------------------------------- bootstrap
  useEffect(() => {
    api<NonNullable<typeof me>>("me").then((r) => {
      setMe(r);
      setPrefs(r.preferences);
      const device = deviceTimeZone();
      const region = (r.preferences as unknown as { region?: { deviceTimeZone?: string } }).region;
      if (region && region.deviceTimeZone !== device) void api("me/preferences", { method: "PATCH", body: { region: { deviceTimeZone: device } } }).catch(() => undefined);
      let last: string | null = null;
      try { last = localStorage.getItem(LAST_MAILBOX); } catch { /* storage unavailable */ }
      setMailboxId(r.mailboxes.find((m) => m.id === last)?.id ?? r.mailboxes[0]?.id ?? null);
      if (window.innerWidth < 820) setPaneOpen(false);
    }, (e: Error) => toast({ text: e.message }));
  }, [toast]);

  /** Switch between my mailbox and shared mailboxes: everything shown belongs to one mailbox at a time. */
  const switchMailbox = useCallback((id: string) => {
    if (id === mailboxId) return;
    setView(null); setFolders([]); setTags([]); setItems([]); setCursor(null); setSelected(new Set()); setOpen(null); setRecent([]);
    setQuery(""); setActiveQuery("");
    setTabs((t) => t.filter((x) => x.kind !== "message")); // message tabs belong to the old mailbox; drafts keep theirs
    setActiveTab("mail");
    try { localStorage.setItem(LAST_MAILBOX, id); } catch { /* storage unavailable */ }
    setMailboxId(id);
  }, [mailboxId]);

  /** Re-read my mailboxes (access granted or removed, unread counts); leave a mailbox I can no longer open. */
  const reloadMe = useCallback(() => {
    void api<NonNullable<typeof me>>("me").then((r) => {
      setMe((cur) => (cur ? { ...cur, mailboxes: r.mailboxes } : r));
      const cur = mailboxIdRef.current;
      if (cur && !r.mailboxes.some((m) => m.id === cur)) {
        toast({ text: "You no longer have access to that mailbox" });
        setView(null); setFolders([]); setItems([]); setOpen(null); setSelected(new Set());
        setTabs((t) => t.filter((x) => x.kind !== "message" && (x.kind !== "compose" || x.mailboxId !== cur)));
        setActiveTab("mail");
        setMailboxId(r.mailboxes[0]?.id ?? null);
      }
    }, () => undefined);
  }, [toast]);

  useEffect(() => {
    if (!prefs) return;
    const root = document.documentElement;
    if (prefs.appearance.theme === "system") root.removeAttribute("data-theme"); else root.dataset.theme = prefs.appearance.theme;
    root.dataset.accent = prefs.appearance.accent;
    root.dataset.fs = prefs.appearance.fontSize;
  }, [prefs]);

  if (prefs) configureRegion(prefs as unknown as Parameters<typeof configureRegion>[0]);
  const mailbox = me?.mailboxes.find((m) => m.id === mailboxId) ?? null;
  const canSend = mailbox?.permission === "owner" || mailbox?.permission === "delegate";

  const loadFolders = useCallback(async () => {
    if (!mailboxId) return;
    const r = await api<{ folders: Folder[]; tags: Tag[] }>(`mailboxes/${mailboxId}/folders`);
    setFolders(r.folders);
    setTags(r.tags);
    setView((v) => v ?? { kind: "folder", folderId: r.folders.find((f) => f.kind === "inbox")!.id });
  }, [mailboxId]);
  useEffect(() => { void loadFolders(); }, [loadFolders]);

  // ---------------------------------------------------------------- listing
  const loadList = useCallback(async (append: boolean) => {
    if (!mailboxId || !view || !prefs) return;
    const version = append ? listVersion.current : ++listVersion.current;
    setLoading(true);
    const params = new URLSearchParams({
      ...(activeQuery ? { view: "all", q: activeQuery } : viewParams(view)),
      conversation: String(prefs.conversation.enabled && sort.startsWith("date")),
      sort,
      limit: "50",
      ...(append && cursor ? { cursor } : {}),
    });
    try {
      const r = await api<{ items: ListItem[]; nextCursor: string | null; errors?: string[] }>(`mailboxes/${mailboxId}/messages?${params}`);
      if (version !== listVersion.current) return; // stale response
      setItems((cur) => (append ? [...cur, ...r.items.filter((i) => !cur.some((c) => c.id === i.id))] : r.items));
      setCursor(r.nextCursor);
      setSearchErrors(r.errors ?? []);
    } catch (e) {
      toast({ text: (e as Error).message });
    } finally {
      if (version === listVersion.current) setLoading(false);
    }
  }, [mailboxId, view, prefs, activeQuery, cursor, toast, sort]);

  useEffect(() => {
    setSelected(new Set());
    setOpen(null);
    void loadList(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mailboxId, view, activeQuery, prefs?.conversation.enabled, sort]);

  const refresh = useCallback(() => {
    void loadFolders();
    void loadList(false);
    setReloadKey((k) => k + 1);
  }, [loadFolders, loadList]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // ---------------------------------------------------------------- realtime (SSE, deduped, debounced, auto-reconnect)
  useEffect(() => {
    if (!mailboxId) return;
    const es = new EventSource("/api/events");
    let t: ReturnType<typeof setTimeout> | undefined;
    let mt: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => { clearTimeout(t); t = setTimeout(() => refreshRef.current(), 250); };
    const handle = (e: MessageEvent) => {
      if (e.lastEventId && seenEvents.current.has(e.lastEventId)) return;
      if (e.lastEventId) seenEvents.current.add(e.lastEventId);
      const ev = JSON.parse(e.data);
      if (ev.mailboxId !== mailboxId) {
        if (ev.type === "mail.new") { clearTimeout(mt); mt = setTimeout(reloadMe, 1500); } // unread badge of another mailbox
        return;
      }
      if (ev.type === "mail.new") setRecent((r) => [{ from: ev.from, subject: ev.subject, folderId: ev.folderId }, ...r].slice(0, 10));
      if (ev.type === "mail.new" && prefs?.general.desktopNotifications && document.hidden && "Notification" in window && Notification.permission === "granted") {
        new Notification(ev.from || "New message", { body: ev.subject, tag: ev.messageId });
      }
      schedule();
    };
    for (const type of ["mail.new", "mail.changed", "folders.changed"]) es.addEventListener(type, handle as EventListener);
    // Calendar reminders and invitation responses (already filtered to this user by the server).
    // Streams activity in one of my groups (server only sends it to members).
    let st: ReturnType<typeof setTimeout> | undefined;
    es.addEventListener("stream.changed", (() => { clearTimeout(st); st = setTimeout(() => setStreamTick((n) => n + 1), 300); }) as EventListener);
    es.addEventListener("notification", ((e: MessageEvent) => {
      if (e.lastEventId && seenEvents.current.has(e.lastEventId)) return;
      if (e.lastEventId) seenEvents.current.add(e.lastEventId);
      const ev = JSON.parse(e.data) as { title: string };
      toast({ text: ev.title, ttl: 10_000 });
      if (prefs?.general.desktopNotifications && "Notification" in window && Notification.permission === "granted") new Notification(ev.title, { tag: e.lastEventId });
      void loadNotes();
    }) as EventListener);
    // Shared mailbox access was granted or removed: refresh the mailbox list (the server already re-filtered this stream).
    es.addEventListener("access.changed", (() => reloadMe()) as EventListener);
    es.onopen = () => { schedule(); void loadNotes(); }; // resync after reconnect (events may have been missed)
    return () => { clearTimeout(t); clearTimeout(mt); es.close(); };
  }, [mailboxId, prefs?.general.desktopNotifications, toast, loadNotes, reloadMe]);

  const updatePrefs = useCallback(async (patch: Record<string, unknown>) => {
    try { setPrefs(await api<Preferences>("me/preferences", { method: "PATCH", body: patch })); } catch (e) { toast({ text: (e as Error).message }); }
  }, [toast]);

  // ---------------------------------------------------------------- actions
  const act = useCallback(async (ids: string[], action: Action, label: string) => {
    if (!mailboxId || ids.length === 0) return;
    // Optimistic local update for instant feedback; the server result + SSE reconciles.
    setItems((cur) => {
      if (["trash", "spam", "not_spam", "move", "archive", "snooze", "delete_forever", "restore"].includes(action.op)) return cur.filter((i) => !ids.includes(i.id));
      return cur.map((i) => (!ids.includes(i.id) ? i
        : action.op === "mark_read" ? { ...i, isRead: true } : action.op === "mark_unread" ? { ...i, isRead: false }
          : action.op === "flag" ? { ...i, flag: action.flag } : i));
    });
    if (["trash", "spam", "move", "archive", "snooze", "delete_forever"].includes(action.op) && open && ids.includes(open.id)) setOpen(null);
    try {
      const r = await api<{ affected: number; undo?: Action & { ids: string[] } }>(`mailboxes/${mailboxId}/messages/actions`, { body: { ids, action } });
      const undo = r.undo ? () => {
        const { ids: uids, ...ua } = r.undo!;
        lastUndo.current = null;
        void api(`mailboxes/${mailboxId}/messages/actions`, { body: { ids: uids, action: ua } }).then(() => { toast({ text: "Action undone" }); refreshRef.current(); });
      } : null;
      if (undo && label) lastUndo.current = undo; // Ctrl+Z
      if (label) toast({ text: label, action: undo ? { label: "Undo", run: undo } : undefined });
      void loadFolders();
    } catch (e) {
      toast({ text: e instanceof ApiError ? e.message : "Action failed" });
      refreshRef.current();
    }
  }, [mailboxId, open, toast, loadFolders]);

  const lastUndo = useRef<(() => void) | null>(null);

  const snoozeItems = useCallback((ids: string[]): MenuItem[] => [
    ...(prefs?.snoozePresets ?? []).map((s) => ({ label: s.label, onClick: () => void act(ids, { op: "snooze", until: new Date(Date.now() + s.minutes * 60_000).toISOString() }, `Snoozed: ${s.label}`) })),
    { label: "Custom date & time…", onClick: () => setPrompt({ title: "Snooze until", label: "Date and time (YYYY-MM-DD HH:MM)", initial: toInput(new Date(Date.now() + 86400_000)).replace("T", " "), onSubmit: async (v) => {
      const d = fromInput(v.trim().replace(" ", "T")); // read in the chosen time zone
      if (!d || d.getTime() <= Date.now()) throw new Error("Enter a future date and time");
      await act(ids, { op: "snooze", until: d.toISOString() }, `Snoozed until ${fmtDate(d)}`);
    } }) },
  ], [prefs, act]);

  // ---------------------------------------------------------------- open / read marking
  const openTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const openItem = useCallback((item: ListItem) => {
    if (!prefs || !mailboxId) return;
    const folder = folders.find((f) => f.id === item.folderId);
    if (folder?.kind === "drafts") { void editDraft(item.id); return; }
    if (prefs.appearance.readingPane === "off") {
      const id = `msg-${item.id}`;
      setTabs((t) => (t.some((x) => x.id === id) ? t : [...t, { id, kind: "message", messageId: item.id, conversationId: item.conversationId, title: item.subject || "(no subject)" }]));
      setActiveTab(id);
    }
    setOpen(item);
    clearTimeout(openTimer.current);
    if (!item.isRead && prefs.reading.markRead !== "never") {
      const ids = prefs.conversation.enabled ? items.filter((i) => i.conversationId && i.conversationId === item.conversationId).map((i) => i.id) : [];
      const mark = () => void act(ids.length ? ids : [item.id], { op: "mark_read" }, "");
      if (prefs.reading.markRead === "on_open") mark(); else openTimer.current = setTimeout(mark, prefs.reading.markReadDelaySeconds * 1000);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefs, mailboxId, folders, items, act]);

  // ---------------------------------------------------------------- compose
  const openCompose = useCallback((init: Omit<ComposeInit, "key">) => {
    if (!mailboxId) return;
    const key = `compose-${Date.now()}`;
    // The draft stays with the mailbox it was started in, even if the person switches mailbox meanwhile.
    setTabs((t) => [...t, { id: key, kind: "compose", init: { ...init, key }, title: init.subject || "New message", mailboxId }]);
    setActiveTab(key);
  }, [mailboxId]);
  const newMessage = useCallback(() => mailbox && openCompose({ from: mailbox.address }), [mailbox, openCompose]);
  const reply = useCallback(async (messageId: string, mode: "reply" | "reply_all" | "forward") => {
    if (!mailboxId) return;
    try {
      const r = await api<{ from: string; to: string; cc: string; subject: string; html: string; inReplyToMessageId?: string; forwardOfMessageId?: string; forwardAttachmentIds: string[] }>(`mailboxes/${mailboxId}/prepare/${messageId}?mode=${mode}`);
      openCompose({ ...r, replyMode: mode, attachments: r.forwardAttachmentIds.map((id) => ({ id, filename: "Forwarded attachment", sizeBytes: 0 })) });
    } catch (e) { toast({ text: (e as Error).message }); }
  }, [mailboxId, openCompose, toast]);
  async function editDraft(id: string) {
    if (!mailboxId) return;
    const m = await api<MessageDetail>(`mailboxes/${mailboxId}/messages/${id}`);
    openDraft(m);
  }
  function openDraft(m: MessageDetail) {
    const fmt = (l: { name?: string; address: string }[]) => l.map((a) => (a.name ? `"${a.name}" <${a.address}>` : a.address)).join(", ");
    const isTemplate = folders.find((f) => f.id === m.folderId)?.kind === "templates";
    openCompose({
      draftId: isTemplate ? undefined : m.id, from: m.fromAddress ?? mailbox!.address, to: fmt(m.toList), cc: fmt(m.ccList), bcc: fmt(m.bccList), subject: m.subject,
      html: m.htmlBody ?? m.textBody ?? "", plainText: !m.htmlBody && Boolean(m.textBody),
      attachments: m.attachments.map((a) => ({ id: a.id, filename: a.filename, sizeBytes: a.sizeBytes, contentId: a.contentId, isInline: a.isInline })),
    });
  }
  const closeTab = (id: string) => {
    setTabs((t) => t.filter((x) => x.id !== id));
    setActiveTab((cur) => (cur === id ? "mail" : cur));
  };

  // ---------------------------------------------------------------- keyboard shortcuts
  useEffect(() => {
    if (!prefs?.general.keyboardShortcuts) return;
    let pendingG = false;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName)) return;
      if (app !== "mail" || (activeTab !== "mail" && !activeTab.startsWith("msg-"))) return;
      const idx = open ? items.findIndex((i) => i.id === open.id) : -1;
      const target = selected.size ? [...selected] : open ? [open.id] : [];
      if (pendingG) {
        pendingG = false;
        const kind = { i: "inbox", s: "sent", d: "drafts", t: "trash" }[e.key];
        if (kind) { const f = folders.find((x) => x.kind === kind); if (f) { setActiveQuery(""); setView({ kind: "folder", folderId: f.id }); } return; }
        if (e.key === "u") { setView({ kind: "unread" }); return; }
      }
      if ((e.ctrlKey || e.metaKey) && e.key === "z") { e.preventDefault(); lastUndo.current?.(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      switch (e.key) {
        case "c": case "n": e.preventDefault(); newMessage(); break;
        case "/": e.preventDefault(); document.getElementById("rm-search")?.focus(); break;
        case "j": case "ArrowDown": if (items[idx + 1]) { setSelected(new Set([items[idx + 1]!.id])); openItem(items[idx + 1]!); } break;
        case "k": case "ArrowUp": if (idx > 0) { setSelected(new Set([items[idx - 1]!.id])); openItem(items[idx - 1]!); } break;
        case "r": if (open) void reply(open.id, "reply"); break;
        case "a": if (open) void reply(open.id, "reply_all"); break;
        case "f": if (open) void reply(open.id, "forward"); break;
        case "#": case "Delete": void act(target, { op: "trash" }, "Moved to Trash"); break;
        case "e": void act(target, { op: "archive" }, "Archived"); break;
        case "!": void act(target, { op: "spam" }, "Marked as spam"); break;
        case "U": void act(target, { op: "mark_unread" }, "Marked as unread"); break;
        case "I": void act(target, { op: "mark_read" }, "Marked as read"); break;
        case "s": void act(target, { op: "flag", flag: "followup" }, "Flagged for follow-up"); break;
        case "Escape": setOpen(null); setSelected(new Set()); break;
        case "g": pendingG = true; break;
        case "?": setShortcutsHelp(true); break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prefs, app, activeTab, items, open, selected, folders, newMessage, openItem, reply, act]);

  // ---------------------------------------------------------------- folder tree
  const tree = useMemo(() => {
    const byParent = new Map<string | null, Folder[]>();
    for (const f of folders) byParent.set(f.parentId, [...(byParent.get(f.parentId) ?? []), f]);
    const out: { f: Folder; depth: number }[] = [];
    const walk = (parent: string | null, depth: number) => {
      const children = (byParent.get(parent) ?? []).sort((a, b) => (a.kind === "custom" && b.kind === "custom" ? a.name.localeCompare(b.name) : a.position - b.position));
      for (const f of children) { out.push({ f, depth }); walk(f.id, depth + 1); }
    };
    walk(null, 0);
    return out;
  }, [folders]);

  if (!me || !prefs || !mailbox) return <div className="empty">{me && !mailbox ? "No mailbox is assigned to your account." : "Loading…"}</div>;

  const currentFolder = view?.kind === "folder" ? folders.find((f) => f.id === view.folderId) : undefined;
  const title = activeQuery ? `Search: ${activeQuery}` : currentFolder?.name
    ?? (view?.kind === "tag" ? `Tag: ${tags.find((t) => t.id === view.tagId)?.name ?? ""}` : { unread: "Unread", flagged: "Flagged", archived: "Archived", attachments: "With attachments", all: "All messages" }[view?.kind as string] ?? "");
  const goView = (v: View, nextSort: Sort = "date_desc") => { setActiveQuery(""); setQuery(""); setSort(nextSort); setView(v); setActiveTab("mail"); if (window.innerWidth < 820) setPaneOpen(false); };
  const isView = (v: View) => !activeQuery && JSON.stringify(v) === JSON.stringify(view);
  const sel = [...selected];
  const totalUnread = folders.filter((f) => ["inbox", "custom", "snoozed"].includes(f.kind)).reduce((n, f) => n + f.unread, 0);

  const folderMenu = (f: Folder): MenuItem[] => [
    { label: "New subfolder…", onClick: () => setPrompt({ title: "New subfolder", label: `Inside "${f.name}"`, onSubmit: async (name) => { await api(`mailboxes/${mailboxId}/folders`, { body: { name, parentId: f.id } }); await loadFolders(); } }) },
    { label: "Mark all as read", onClick: () => void api(`mailboxes/${mailboxId}/folders/${f.id}/mark-read`, { method: "POST" }).then(refresh) },
    ...(f.kind === "custom" ? [
      { label: "Rename…", onClick: () => setPrompt({ title: "Rename folder", label: "Folder name", initial: f.name, onSubmit: async (name: string) => { await api(`mailboxes/${mailboxId}/folders/${f.id}`, { method: "PATCH", body: { name } }); await loadFolders(); } }) },
      { label: "Move to top level", disabled: !f.parentId, onClick: () => void api(`mailboxes/${mailboxId}/folders/${f.id}`, { method: "PATCH", body: { parentId: null } }).then(loadFolders) },
      { label: "Delete folder", danger: true, onClick: () => { if (confirm(`Delete "${f.name}" and its subfolders? Messages will be moved to Trash.`)) void api(`mailboxes/${mailboxId}/folders/${f.id}`, { method: "DELETE" }).then(() => { if (isView({ kind: "folder", folderId: f.id })) goView({ kind: "folder", folderId: folders.find((x) => x.kind === "inbox")!.id }); refresh(); }); } },
    ] : []),
    ...(f.kind === "trash" || f.kind === "spam" ? [{ label: `Empty ${f.name}`, danger: true, onClick: () => { if (confirm(`Permanently delete all messages in ${f.name}?`)) void api(`mailboxes/${mailboxId}/folders/${f.id}/empty`, { method: "POST" }).then(refresh); } }] : []),
  ];

  const dropProps = (key: string, onDrop: (ids: string[]) => void) => ({
    onDragOver: (e: React.DragEvent) => { if (e.dataTransfer.types.includes("application/x-relaymail-ids")) { e.preventDefault(); setDropTarget(key); } },
    onDragLeave: () => setDropTarget(null),
    onDrop: (e: React.DragEvent) => { e.preventDefault(); setDropTarget(null); const ids = JSON.parse(e.dataTransfer.getData("application/x-relaymail-ids") || "[]") as string[]; if (ids.length) onDrop(ids); },
  });

  const listMenu = (e: React.MouseEvent, item: ListItem) => {
    const ids = selected.has(item.id) ? sel : [item.id];
    menu.open(e, [
      { label: "Open", onClick: () => openItem(item) },
      { label: "Reply", onClick: () => void reply(item.id, "reply") },
      { label: "Reply all", onClick: () => void reply(item.id, "reply_all") },
      { label: "Forward", onClick: () => void reply(item.id, "forward") },
      { divider: true, label: "" },
      { label: item.isRead ? "Mark as unread" : "Mark as read", onClick: () => void act(ids, { op: item.isRead ? "mark_unread" : "mark_read" }, "") },
      { label: "Archive", onClick: () => void act(ids, { op: "archive" }, "Archived") },
      { label: "Delete", onClick: () => void act(ids, { op: "trash" }, "Moved to Trash") },
      { label: "Mark as spam", onClick: () => void act(ids, { op: "spam" }, "Marked as spam; sender blocked") },
      { divider: true, label: "" },
      { label: "List emails from this sender", onClick: () => { if (item.fromAddress) { setQuery(`from:${item.fromAddress}`); setActiveQuery(`from:${item.fromAddress}`); } } },
      { label: "List emails with this subject", onClick: () => { const s = `subject:"${item.subject.replace(/"/g, "")}"`; setQuery(s); setActiveQuery(s); } },
    ]);
  };

  const moveTargets = folders.filter((f) => !["drafts", "outbox", "templates", "snoozed"].includes(f.kind));
  const bulkBar = sel.length > 0 && (
    <>
      <span className="muted" style={{ marginRight: 6 }}>{sel.length} selected</span>
      <button className="tool" onClick={() => void act(sel, { op: "mark_read" }, "Marked as read")}><MailOpen size={16} strokeWidth={1.6} />Read</button>
      <button className="tool" onClick={() => void act(sel, { op: "mark_unread" }, "Marked as unread")}><Mail size={16} strokeWidth={1.6} />Unread</button>
      <button className="tool" onClick={() => void act(sel, { op: currentFolder?.kind === "trash" ? "delete_forever" : "trash" }, currentFolder?.kind === "trash" ? "Deleted permanently" : "Moved to Trash")}><Trash2 size={16} strokeWidth={1.6} />Delete</button>
      <button className="tool" onClick={() => void act(sel, { op: "archive" }, "Archived")}><Archive size={16} strokeWidth={1.6} />Archive</button>
      <button className="tool" onClick={(e) => menu.openAt(e.currentTarget, moveTargets.map((f) => ({ label: f.name, onClick: () => void act(sel, { op: "move", folderId: f.id }, `Moved to ${f.name}`) })))}><FolderInput size={16} strokeWidth={1.6} />Move<ChevronDown size={15} /></button>
      <button className="tool" onClick={(e) => menu.openAt(e.currentTarget, tags.length ? tags.map((t) => ({ label: t.name, onClick: () => void act(sel, { op: "tag_add", tagId: t.id }, `Tagged ${t.name}`) })) : [{ label: "No tags yet", disabled: true }])}><TagIcon size={16} strokeWidth={1.6} />Tag<ChevronDown size={15} /></button>
      <button className="icon-btn" title="More actions" onClick={(e) => menu.openAt(e.currentTarget, [
        { label: "Flag as important", onClick: () => void act(sel, { op: "flag", flag: "important" }, "Flagged") },
        { label: "Flag as info", onClick: () => void act(sel, { op: "flag", flag: "info" }, "Flagged") },
        { label: "Flag for follow-up", onClick: () => void act(sel, { op: "flag", flag: "followup" }, "Flagged") },
        { label: "Clear flag", onClick: () => void act(sel, { op: "flag", flag: "none" }, "Flag cleared") },
        { divider: true, label: "" }, ...snoozeItems(sel),
        ...(currentFolder?.kind === "spam" ? [{ label: "Not spam", onClick: () => void act(sel, { op: "not_spam" }, "Moved to Inbox") }] : [{ label: "Mark as spam", onClick: () => void act(sel, { op: "spam" }, "Marked as spam") }]),
        ...(currentFolder?.kind === "trash" ? [{ label: "Restore", onClick: () => void act(sel, { op: "restore" }, "Restored") }] : []),
      ])}><MoreVertical size={17} strokeWidth={1.6} /></button>
    </>
  );

  const messageTab = tabs.find((t) => t.id === activeTab && t.kind === "message") as Extract<Tab, { kind: "message" }> | undefined;
  const readerFor = (messageId: string, conversationId: string | null, onClose: () => void) => (
    <Reader
      mailboxId={mailbox.id} messageId={messageId} conversationId={conversationId} conversationMode={prefs.conversation.enabled}
      folders={folders} tags={tags} prefs={prefs} reloadKey={reloadKey} onAction={(ids, a, l) => void act(ids, a, l)}
      onReply={(id, mode) => void reply(id, mode)} onEditDraft={openDraft} openMenu={menu.openAt} onClose={onClose} snoozeItems={snoozeItems}
    />
  );
  const openSettings = () => { if (!tabs.some((t) => t.kind === "settings")) setTabs((t) => [...t, { id: "settings", kind: "settings" }]); setActiveTab("settings"); };
  const initials = me.user.displayName.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "?";
  const paneCycle: Preferences["appearance"]["readingPane"][] = ["vertical", "horizontal", "off"];
  const densityCycle: Preferences["appearance"]["density"][] = ["classic", "compact", "super_compact"];
  const PaneIcon = prefs.appearance.readingPane === "vertical" ? PanelRight : prefs.appearance.readingPane === "horizontal" ? PanelBottom : Rows3;
  const unreadHere = currentFolder?.unread ?? 0;
  const ic = { size: 20, strokeWidth: 1.6 } as const;

  return (
    <div className="ws">
      <div className={`ws-brand${paneOpen ? "" : " narrow"}`}>
        <button className="icon-btn" onClick={() => setPaneOpen((v) => !v)} title={paneOpen ? "Hide folder pane" : "Show folder pane"} aria-label="Toggle folder pane"><MailIcon size={23} strokeWidth={1.5} /></button>
        {(paneOpen || app !== "mail") && <span>{APPS.find((a) => a.key === app)!.label}</span>}
      </div>
      <header className="ws-head">
        <div className="tabs" role="tablist">
          {app !== "mail" && (() => { const A = APPS.find((a) => a.key === app)!; return <button role="tab" aria-selected className="tab active"><span className="tab-ico"><A.Icon size={16} strokeWidth={1.6} /></span><span>{A.label}</span></button>; })()}
          {app === "mail" && tabs.map((t) => (
            <button key={t.id} role="tab" aria-selected={activeTab === t.id} className={`tab${activeTab === t.id ? " active" : ""}`} onClick={() => setActiveTab(t.id)}>
              <span className="tab-ico">{t.kind === "mail" ? <Inbox size={16} strokeWidth={1.6} /> : t.kind === "settings" ? <SettingsIcon size={16} strokeWidth={1.6} /> : t.kind === "compose" ? <PenLine size={16} strokeWidth={1.6} /> : <Mail size={16} strokeWidth={1.6} />}</span>
              <span>{t.kind === "mail" ? "Mail" : t.kind === "settings" ? "Settings" : t.title}</span>
              {t.kind !== "mail" && <span className="x" role="button" aria-label="Close tab" onClick={(e) => { e.stopPropagation(); if (t.kind === "compose") { setActiveTab(t.id); return; } closeTab(t.id); }}><X size={15} /></span>}
            </button>
          ))}
        </div>
        <div className="head-tools">
          <form className="search" onSubmit={(e) => { e.preventDefault(); setActiveQuery(query.trim()); setActiveTab("mail"); }}>
            <Search size={17} strokeWidth={1.6} />
            <button type="button" className="scope" onClick={() => setAdvanced(true)} title="Advanced search">Mail<ChevronDown size={15} /></button>
            <input id="rm-search" placeholder="Search ( / )" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search mail" />
            {activeQuery && <button type="button" className="icon-btn sm" title="Clear search" onClick={() => { setQuery(""); setActiveQuery(""); }}><X size={16} /></button>}
          </form>
          <button className="icon-btn" title="Sync now" onClick={refresh}><RefreshCw {...ic} /></button>
          <button className="icon-btn" title="Notifications" onClick={(e) => {
            const items: MenuItem[] = [
              ...notes.map((n) => ({ label: `${n.readAt ? "" : "● "}${n.title}${n.body ? ` — ${n.body}` : ""}`, onClick: () => { if (n.link?.startsWith("calendar:")) setApp("calendar"); else if (n.link?.startsWith("todo:")) setApp("todo"); else if (n.link?.startsWith("streams:")) { setStreamFocus(n.link.slice(8)); setApp("streams"); } } })),
              ...(notes.length && recent.length ? [{ divider: true, label: "" }] : []),
              ...recent.map((n) => ({ label: `New mail · ${n.from}: ${n.subject || "(no subject)"}`, onClick: () => { setApp("mail"); const f = folders.find((x) => x.id === n.folderId); if (f) goView({ kind: "folder", folderId: f.id }); } })),
            ];
            menu.openAt(e.currentTarget, items.length ? items : [{ label: "No notifications", disabled: true }]);
            setRecent([]);
            if (notes.some((n) => !n.readAt)) void api("notifications/read", { method: "POST" }).then(loadNotes);
          }}>
            <span style={{ position: "relative", display: "grid" }}><Bell {...ic} />{(recent.length > 0 || notes.some((n) => !n.readAt)) && <span style={{ position: "absolute", top: -2, right: -2, width: 8, height: 8, borderRadius: 4, background: "var(--danger)" }} />}</span>
          </button>
          <button className="avatar online" title={me.user.email} onClick={(e) => menu.openAt(e.currentTarget, [
            { label: `${me.user.displayName} · ${me.user.email}`, disabled: true },
            { divider: true, label: "" },
            { label: "Settings", onClick: openSettings },
            ...(me.adminAccess || me.orgRole !== "user" ? [{ label: "Admin console", onClick: () => { window.location.href = "/admin"; } }] : []),
            { label: "Keyboard shortcuts", onClick: () => setShortcutsHelp(true) },
            { label: "Sign out", onClick: () => void api("auth/logout", { method: "POST" }).then(() => { window.location.href = "/login"; }) },
          ])}>{initials}</button>
        </div>
      </header>

      <nav className="appbar" aria-label="Applications">
        {APPS.map(({ key, label, Icon }) => (
          <button key={key} data-app={key} className={app === key ? "active" : ""} title={label} aria-current={app === key ? "page" : undefined} onClick={() => { setApp(key); if (key === "mail" && activeTab === "settings") setActiveTab("mail"); }}>
            <span className="ico"><Icon size={17} strokeWidth={1.7} /></span>{label}
          </button>
        ))}
      </nav>

      {app !== "mail" && (
        <main className="main" style={{ gridColumn: "2 / 4" }}>
          {app === "calendar" && <CalendarApp />}
          {app === "todo" && <TodoApp />}
          {app === "notes" && <NotesApp />}
          {app === "contacts" && <ContactsApp onCompose={(to) => { setApp("mail"); openCompose({ from: mailbox.address, to }); }} />}
          {app === "bookmarks" && <BookmarksApp />}
          {app === "streams" && <StreamsApp tick={streamTick} focusGroupId={streamFocus} />}
        </main>
      )}

      {app === "mail" && <aside className={`folderpane${paneOpen ? "" : " collapsed"}`} aria-label="Folders">
        {canSend ? <div className="split">
          <button className="main-part" onClick={newMessage}>New Mail</button>
          <button className="drop-part" title="More compose options" onClick={(e) => menu.openAt(e.currentTarget, [
            { label: "New mail", onClick: newMessage },
            { label: "New mail from a template", onClick: () => { const t = folders.find((f) => f.kind === "templates"); if (t) goView({ kind: "folder", folderId: t.id }); toast({ text: "Open a template to start a new message from it" }); } },
          ])}><ChevronDown size={16} /></button>
        </div> : <div className="muted" style={{ padding: "12px 22px 4px", fontSize: 12 }}>{mailbox.permission === "read" ? "You can read this mailbox" : "You can read and organize this mailbox"}, but not send from it.</div>}
        <nav>
          {me.mailboxes.length > 1 && (
            <>
              <div className="section-title">Mailboxes</div>
              {me.mailboxes.map((m) => (
                <button key={m.id} className={`navitem${m.id === mailbox.id ? " active" : ""}${(m.unread ?? 0) > 0 ? " unread" : ""}`} title={m.address} onClick={() => switchMailbox(m.id)}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.permission === "owner" ? "My mailbox" : m.displayName}</span>
                  {m.id !== mailbox.id && (m.unread ?? 0) > 0 && <span className="count-badge">{m.unread}</span>}
                </button>
              ))}
            </>
          )}
          <div className="section-title">Folders<button className="icon-btn sm" title="New folder" onClick={() => setPrompt({ title: "New folder", label: "Folder name", onSubmit: async (name) => { await api(`mailboxes/${mailbox.id}/folders`, { body: { name, parentId: null } }); await loadFolders(); } })}><SquarePlus size={16} strokeWidth={1.6} /></button></div>
          {tree.map(({ f, depth }) => {
            const n = f.kind === "drafts" || f.kind === "outbox" ? f.total : f.unread;
            return (
              <button key={f.id} className={`navitem${isView({ kind: "folder", folderId: f.id }) ? " active" : ""}${f.unread > 0 && f.kind !== "drafts" ? " unread" : ""}${dropTarget === f.id ? " drop" : ""}`} style={{ paddingLeft: 14 + depth * 16 }}
                onClick={() => goView({ kind: "folder", folderId: f.id })} onContextMenu={(e) => menu.open(e, folderMenu(f))}
                {...(["drafts", "outbox", "templates", "snoozed"].includes(f.kind) ? {} : dropProps(f.id, (ids) => void act(ids, { op: "move", folderId: f.id }, `Moved to ${f.name}`)))}>
                <span>{f.name}</span>
                {n > 0 && <span className="count">{n}</span>}
              </button>
            );
          })}
          <div className="section-title">Tags<button className="icon-btn sm" title="New tag" onClick={() => setPrompt({ title: "New tag", label: "Tag name (max 25 characters)", onSubmit: async (name) => {
            const palette = ["#d92d20", "#e8710a", "#d4a106", "#16a34a", "#2563eb", "#9334e6", "#0891b2", "#4b5563"];
            await api(`mailboxes/${mailbox.id}/tags`, { body: { name, color: palette[tags.length % palette.length] } });
            await loadFolders();
          } })}><SquarePlus size={16} strokeWidth={1.6} /></button></div>
          {tags.map((t) => (
            <button key={t.id} className={`navitem${isView({ kind: "tag", tagId: t.id }) ? " active" : ""}${dropTarget === t.id ? " drop" : ""}`} onClick={() => goView({ kind: "tag", tagId: t.id })}
              onContextMenu={(e) => menu.open(e, [
                { label: "Rename…", onClick: () => setPrompt({ title: "Rename tag", label: "Tag name", initial: t.name, onSubmit: async (name) => { await api(`mailboxes/${mailbox.id}/tags/${t.id}`, { method: "PATCH", body: { name } }); await loadFolders(); } }) },
                { label: "Change colour…", onClick: () => setPrompt({ title: "Tag colour", label: "Hex colour, e.g. #2563eb", initial: t.color, onSubmit: async (color) => { await api(`mailboxes/${mailbox.id}/tags/${t.id}`, { method: "PATCH", body: { color } }); await loadFolders(); } }) },
                { label: "Delete tag (messages are kept)", danger: true, onClick: () => { if (confirm(`Delete tag "${t.name}"?`)) void api(`mailboxes/${mailbox.id}/tags/${t.id}`, { method: "DELETE" }).then(refresh); } },
              ])}
              {...dropProps(t.id, (ids) => void act(ids, { op: "tag_add", tagId: t.id }, `Tagged ${t.name}`))}>
              <span className="dot" style={{ background: t.color }} />{t.name}
            </button>
          ))}
          {tags.length === 0 && <div className="muted" style={{ padding: "2px 22px", fontSize: 11.5 }}>No tags yet</div>}
          <div className="section-title">Views</div>
          {VIEWS.map(([v, l, unreadCount]) => (
            <button key={l} className={`navitem${isView(v) ? " active" : ""}`} onClick={() => goView(v)}>
              <span className={l.startsWith("  ") ? "sub" : undefined} style={l.startsWith("  ") ? { paddingLeft: 14 } : undefined}>{l.trim()}</span>
              {unreadCount && totalUnread > 0 && <span className="count">{totalUnread}</span>}
            </button>
          ))}
        </nav>
        <div className="quota" title={`${formatSize(mailbox.usedBytes)} of ${formatSize(mailbox.quotaBytes)}`}>
          {formatSize(mailbox.usedBytes)} of {formatSize(mailbox.quotaBytes)} used
          <div className="bar"><span style={{ width: `${Math.min(100, (mailbox.usedBytes / mailbox.quotaBytes) * 100)}%` }} /></div>
        </div>
      </aside>}

      {app === "mail" && <main className="main">
        {tabs.map((t) => { if (t.kind !== "compose") return null; const box = me.mailboxes.find((m) => m.id === t.mailboxId) ?? mailbox; return (
          <div key={t.id} style={{ display: activeTab === t.id ? "flex" : "none", flex: 1, minHeight: 0, flexDirection: "column" }}>
            <Composer init={t.init} mailboxId={box.id} fromAddresses={[box.address, ...(box.aliases ?? []), ...(box.sendAs ?? [])]} prefs={prefs} onClose={() => { closeTab(t.id); refresh(); }}
              onTitle={(title) => setTabs((list) => list.map((x) => (x.id === t.id && x.kind === "compose" && x.title !== title ? { ...x, title } : x)))} />
          </div>
        ); })}
        {activeTab === "settings" && <div style={{ flex: 1, minHeight: 0 }}><Settings onShowFolder={(folderId) => goView({ kind: "folder", folderId }, "size_desc")} mailboxId={mailbox.id} mailboxAddress={mailbox.address} mailboxName={mailbox.displayName} sharedMailbox={mailbox.permission === "owner" ? undefined : { displayName: mailbox.displayName, canChange: canSend }} prefs={prefs} folders={folders} tags={tags} onPrefs={setPrefs} /></div>}
        {messageTab && readerFor(messageTab.messageId, messageTab.conversationId, () => closeTab(messageTab.id))}

        {activeTab === "mail" && (
          <div className={`mailview ${prefs.appearance.readingPane}${open ? " has-open" : ""}`}>
            <div className="listpane">
              <div className="list-head">
                <button className="title btn-ghost" style={{ border: 0, background: "none", padding: 0 }}
                  onClick={(e) => currentFolder && menu.openAt(e.currentTarget, folderMenu(currentFolder))} disabled={!currentFolder}>
                  {title}{currentFolder && <ChevronDown size={16} />}
                </button>
                {currentFolder && unreadHere > 0 && (
                  <button className="unread-link" onClick={() => { const s = `in:${currentFolder.kind === "custom" ? `"${currentFolder.name}"` : currentFolder.kind} is:unread`; setQuery(s); setActiveQuery(s); }}>
                    {unreadHere} unread {unreadHere === 1 ? "email" : "emails"}
                  </button>
                )}
                <div className="tools">
                  <button className="icon-btn" title="Sort" style={sort !== "date_desc" ? { color: "var(--accent)" } : undefined} onClick={(e) => menu.openAt(e.currentTarget, ([
                    ["date_desc", "Newest first"], ["date_asc", "Oldest first"], ["size_desc", "Largest first"], ["size_asc", "Smallest first"],
                  ] as [Sort, string][]).map(([v, l]) => ({ label: `${sort === v ? "✓ " : ""}${l}`, onClick: () => setSort(v) })))}><ArrowDownUp {...ic} /></button>
                  <button className="icon-btn" title={prefs.conversation.enabled ? "Conversation view on" : "Conversation view off"} onClick={() => void updatePrefs({ conversation: { enabled: !prefs.conversation.enabled } })}
                    style={prefs.conversation.enabled ? { color: "var(--accent)" } : undefined}><MessagesSquare {...ic} /></button>
                  <button className="icon-btn" title={`Density: ${prefs.appearance.density.replace("_", " ")}`} onClick={() => void updatePrefs({ appearance: { density: densityCycle[(densityCycle.indexOf(prefs.appearance.density) + 1) % 3] } })}><LayoutList {...ic} /></button>
                  <button className="icon-btn" title={`Reading pane: ${prefs.appearance.readingPane}`} onClick={() => void updatePrefs({ appearance: { readingPane: paneCycle[(paneCycle.indexOf(prefs.appearance.readingPane) + 1) % 3] } })}><PaneIcon {...ic} /></button>
                </div>
              </div>
              <div className="listtools">
                <input className="check" type="checkbox" aria-label="Select all" checked={items.length > 0 && selected.size === items.length} onChange={(e) => setSelected(e.target.checked ? new Set(items.map((i) => i.id)) : new Set())} />
                <button className="icon-btn sm" title="Select" onClick={(e) => menu.openAt(e.currentTarget, [
                  { label: "All", onClick: () => setSelected(new Set(items.map((i) => i.id))) },
                  { label: "None", onClick: () => setSelected(new Set()) },
                  { label: "Read", onClick: () => setSelected(new Set(items.filter((i) => i.isRead).map((i) => i.id))) },
                  { label: "Unread", onClick: () => setSelected(new Set(items.filter((i) => !i.isRead).map((i) => i.id))) },
                  { label: "Flagged", onClick: () => setSelected(new Set(items.filter((i) => i.flag !== "none").map((i) => i.id))) },
                ])}><ChevronDown size={16} /></button>
                {bulkBar || (
                  <>
                    <button className="tool" onClick={(e) => menu.openAt(e.currentTarget, VIEWS.map(([v, l]) => ({ label: l.trim(), onClick: () => goView(v) })))}><Filter size={16} strokeWidth={1.6} />Views</button>
                    <button className="tool" onClick={(e) => menu.openAt(e.currentTarget, [
                      { label: "Emails with attachments", onClick: () => goView({ kind: "attachments" }) },
                      ...(currentFolder ? [{ label: "Attachments in this folder", onClick: () => { const s = `in:${currentFolder.kind === "custom" ? `"${currentFolder.name}"` : currentFolder.kind} has:attachment`; setQuery(s); setActiveQuery(s); } }] : []),
                    ])}><Paperclip size={16} strokeWidth={1.6} />Attachment options</button>
                    {currentFolder && <button className="icon-btn" title="More" onClick={(e) => menu.openAt(e.currentTarget, folderMenu(currentFolder))}><MoreVertical size={17} strokeWidth={1.6} /></button>}
                  </>
                )}
              </div>
              {searchErrors.length > 0 && <div className="banner error" style={{ margin: "8px 24px" }}>{searchErrors.join("; ")}</div>}
              <MessageList grouped={sort.startsWith("date")} items={items} loading={loading} hasMore={Boolean(cursor)} loadMore={() => void loadList(true)} selected={selected} openId={open?.id ?? null} tags={tags} prefs={prefs}
                emptyText={activeQuery ? "No messages match your search." : `No messages in ${title}.`}
                onSelect={(s) => setSelected(s)} onOpen={openItem} onContextMenu={listMenu}
                onQuickAction={(item, op) => void act([item.id], { op }, op === "trash" ? "Moved to Trash" : "Archived")}
                onToggleFlag={(item, e) => item.flag === "none" ? menu.open(e, [
                  { label: "Important", onClick: () => void act([item.id], { op: "flag", flag: "important" }, "") },
                  { label: "Info", onClick: () => void act([item.id], { op: "flag", flag: "info" }, "") },
                  { label: "Follow-up", onClick: () => void act([item.id], { op: "flag", flag: "followup" }, "") },
                ]) : void act([item.id], { op: "flag", flag: "none" }, "")} />
            </div>
            {prefs.appearance.readingPane !== "off" && (open ? readerFor(open.id, open.conversationId, () => setOpen(null))
              : <div className="reader"><EmptyState kind="reader" text="Select a message to read it." /></div>)}
          </div>
        )}
      </main>}

      <aside className="rrail" aria-label="Utilities">
        <button className="icon-btn" title="Settings" onClick={() => { setApp("mail"); openSettings(); }}><SettingsIcon {...ic} /></button>
        <button className="icon-btn" title={prefs.appearance.theme === "dark" ? "Switch to light mode" : "Switch to night mode"} onClick={() => void updatePrefs({ appearance: { theme: prefs.appearance.theme === "dark" ? "light" : "dark" } })}>
          {prefs.appearance.theme === "dark" ? <Sun {...ic} /> : <Moon {...ic} />}
        </button>
        <button className="icon-btn" title="Keyboard shortcuts" onClick={() => setShortcutsHelp(true)}><Keyboard {...ic} /></button>
        <button className="icon-btn" title="Advanced search" onClick={() => setAdvanced(true)}><SearchCheck {...ic} /></button>
      </aside>

      {menu.node}
      {prompt && <PromptModal title={prompt.title} label={prompt.label} initial={prompt.initial} onSubmit={prompt.onSubmit} onClose={() => setPrompt(null)} />}
      {advanced && <AdvancedSearch folders={folders} tags={tags} onClose={() => setAdvanced(false)} onSearch={(q) => { setQuery(q); setActiveQuery(q); setAdvanced(false); setActiveTab("mail"); }} />}
      {shortcutsHelp && (
        <Modal title="Keyboard shortcuts" onClose={() => setShortcutsHelp(false)}>
          <table className="table"><tbody>
            {[["c / n", "New mail"], ["/", "Search"], ["j / k", "Next / previous message"], ["r / a / f", "Reply / reply all / forward"], ["# or Delete", "Move to Trash"], ["e", "Archive"], ["!", "Mark as spam"],
              ["Shift+U / Shift+I", "Mark unread / read"], ["s", "Flag for follow-up"], ["g then i/s/d/t/u", "Go to Inbox / Sent / Drafts / Trash / Unread"], ["Ctrl+Enter", "Send (in composer)"], ["Ctrl+S", "Save draft"], ["Ctrl+Z", "Undo last action"], ["Esc", "Close message"], ["?", "This help"]]
              .map(([k, d]) => <tr key={k}><td><code>{k}</code></td><td>{d}</td></tr>)}
          </tbody></table>
        </Modal>
      )}
    </div>
  );
}

function AdvancedSearch({ folders, tags, onClose, onSearch }: { folders: Folder[]; tags: Tag[]; onClose: () => void; onSearch: (q: string) => void }) {
  const [f, setF] = useState({ words: "", from: "", to: "", subject: "", folder: "", tag: "", after: "", before: "", status: "", attachment: false, filename: "" });
  const q = (v: string) => (/\s/.test(v) ? `"${v.replace(/"/g, "")}"` : v);
  const build = () => [
    f.from && `from:${q(f.from)}`, f.to && `to:${q(f.to)}`, f.subject && `subject:${q(f.subject)}`, f.folder && `in:${q(f.folder)}`, f.tag && `tag:${q(f.tag)}`,
    f.after && `after:${f.after}`, f.before && `before:${f.before}`, f.status && `is:${f.status}`, f.attachment && "has:attachment", f.filename && `filename:${q(f.filename)}`, f.words,
  ].filter(Boolean).join(" ");
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.type === "checkbox" ? (e.target as HTMLInputElement).checked : e.target.value });
  return (
    <Modal title="Advanced search" onClose={onClose}>
      <form style={{ display: "grid", gap: 8 }} onSubmit={(e) => { e.preventDefault(); onSearch(build()); }}>
        <label className="muted">Has the words<input className="input" value={f.words} onChange={set("words")} autoFocus /></label>
        <div className="row"><label className="muted" style={{ flex: 1 }}>From<input className="input" value={f.from} onChange={set("from")} /></label><label className="muted" style={{ flex: 1 }}>To<input className="input" value={f.to} onChange={set("to")} /></label></div>
        <label className="muted">Subject<input className="input" value={f.subject} onChange={set("subject")} /></label>
        <div className="row">
          <label className="muted" style={{ flex: 1 }}>Folder<select className="input" value={f.folder} onChange={set("folder")}><option value="">Any (excl. Spam/Trash)</option>{folders.map((x) => <option key={x.id} value={x.kind === "custom" ? x.name : x.kind}>{x.name}</option>)}</select></label>
          <label className="muted" style={{ flex: 1 }}>Tag<select className="input" value={f.tag} onChange={set("tag")}><option value="">Any</option>{tags.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}</select></label>
        </div>
        <div className="row"><label className="muted" style={{ flex: 1 }}>After<input className="input" type="date" value={f.after} onChange={set("after")} /></label><label className="muted" style={{ flex: 1 }}>Before<input className="input" type="date" value={f.before} onChange={set("before")} /></label></div>
        <div className="row">
          <label className="muted" style={{ flex: 1 }}>Status<select className="input" value={f.status} onChange={set("status")}><option value="">Any</option><option value="unread">Unread</option><option value="read">Read</option><option value="flagged">Flagged</option><option value="answered">Replied</option><option value="archived">Archived</option></select></label>
          <label className="muted" style={{ flex: 1 }}>Attachment name<input className="input" value={f.filename} onChange={set("filename")} /></label>
        </div>
        <label className="row"><input type="checkbox" checked={f.attachment} onChange={set("attachment")} /> Has attachment</label>
        <div className="muted" style={{ fontSize: 10 }}>Query: <code>{build() || "—"}</code></div>
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={!build()}>Search</button></div>
      </form>
    </Modal>
  );
}
