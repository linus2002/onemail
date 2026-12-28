"use client";
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api, ApiError, cancelLeave, confirmLeave, hasUnsavedWork, isOffline, onOfflineChange } from "../api";
import { LoadError } from "../admin/LoadError";
import { askConfirm, errText } from "../apps/dialogs";
import { toggleSideDrawer, useSideDrawerOpen } from "../SideDrawer";
import { Composer, stopFollowingSends, type ComposeInit } from "./Composer";
import { MessageList } from "./MessageList";
import { OutboxNotice } from "./OutboxBanner";
import { translateServerMessage } from "../apps/server-messages";
import { Reader } from "./Reader";
import { goToSettingsSection, isSettingsSection, Settings, settingsHaveUnsavedChanges } from "./Settings";
import {
  Bell, ChevronDown, Clock, Filter, FolderInput, Inbox, Keyboard, LayoutList, Mail, MessagesSquare, Moon, MoreVertical, ArrowDownUp,
  BookmarkPlus, PanelBottom, PanelRight, Paperclip, PenLine, RefreshCw, Rows3, Search, SearchCheck, Settings as SettingsIcon, SquarePlus, FolderCog, StickyNote, Sun, Tag as TagIcon, Trash2, X,
} from "lucide-react";
import { MoreHorizontal } from "lucide-react";
import { Archive as ArchiveIcon, Bookmark, CalendarDays, ChevronsLeft, ChevronsRight, FileText, Folder as FolderIcon, LayoutTemplate, ListTodo, Loader2, Menu as MenuIcon, MessageSquareText, NotebookPen, Send, SendHorizontal, ShieldAlert, ShieldCheck, Sparkles, SquarePen, Users } from "lucide-react";
import { aiSearchQuery } from "./AiHelp";
import { BookmarksApp } from "../apps/BookmarksApp";
import { StreamsApp } from "../apps/StreamsApp";
import { CalendarApp } from "../apps/CalendarApp";
import { ContactsApp } from "../apps/ContactsApp";
import { NotesApp } from "../apps/NotesApp";
import { TodoApp } from "../apps/TodoApp";
import { conversationIn, formatAddressList, formatSize, mailboxCan, type Action, type Folder, type ListItem, type Mailbox, type MessageDetail, type Preferences, type SavedSearch, type Tag, type View } from "./types";
import SecureAccount from "./SecureAccount";
import { mailSuggestions, SCOPES, ScopeMenu, scopeFromSlash, scopeLabel, SearchResults, useContactAddress, type ResultActions, type ScopeKey } from "./SearchScope";
import { EmptyState, isModalOpen, LoadingBar, LoadingMail, Modal, PromptModal, ToastProvider, useDialogFocus, useMenu, useToast, type MenuItem } from "./ui";
import { configureRegion, deviceTimeZone, fmt as fmtDate, fromInput, toInput } from "../time";
import { folderLabel, t as tr, useT } from "../i18n";
import { matchers, type SearchHighlight } from "./highlight";
import { addToHistory, clearAllHistory, clearHistory, loadHistory, removeFromHistory } from "./search-history";
import { currentHistoryIndex, historyIndexOf, notePop, pushPlace, replacePlace } from "./history-index";
import { mailMoveTargets, templateFolderIds } from "./folders";
import { NotificationPanel, type Note } from "./Notifications";
import { TagColourModal } from "./TagColour";
import { useStable } from "./use-stable";
import { AppLauncher } from "./AppLauncher";
import { Logo } from "../Logo";
import { clearOfflineMail, currentSubscription, flushOfflineOutbox, registerServiceWorker, setOfflineUser } from "../pwa";
import { TeamStats } from "./TeamNotes";
import { StickyNotes } from "./StickyNotes";
import { ChatButton, ChatPanel } from "../chat/ChatPanel";
import { appOff, type Managed } from "./Managed";
import { CHAT_EVENT, CHAT_TYPING_EVENT, openChat, toggleChat } from "../chat/store";
import { conversationView, tabNotifies } from "./mail-rules";
import { applyAppearance } from "../appearance";
import { ShareFolderDialog, SharedFolderView, type SharedFolder } from "./SharedFolders";
import { AttachmentBrowser } from "./AttachmentBrowser";
import { smartViewOn } from "./SmartViews";
import { ImportantBanner } from "./ImportantView";
import { handOffToQuickReply } from "../ui/quick-reply";

const VIEWS: [View, string, boolean?][] = [
  [{ kind: "unread" }, "Unread", true], [{ kind: "all" }, "All messages"], [{ kind: "flagged" }, "Flagged"],
  [{ kind: "flagged", flag: "important" }, "  Important"], [{ kind: "flagged", flag: "info" }, "  Info"], [{ kind: "flagged", flag: "followup" }, "  Follow-up"],
  [{ kind: "archived" }, "Archived"], [{ kind: "attachments" }, "With attachments"], [{ kind: "files" }, "  Attachments"],
  // Smart views (server: mail/smart-views.ts); each can be hidden in Settings → Folders.
  [{ kind: "important" }, "Important mail"], [{ kind: "newsletters" }, "Newsletters"], [{ kind: "notifications" }, "Notifications"],
];

type AppKey = "mail" | "calendar" | "todo" | "notes" | "contacts" | "bookmarks" | "streams";
const APPS: { key: AppKey; label: string; Icon: typeof Mail }[] = [
  { key: "mail", label: "Mail", Icon: Mail }, { key: "calendar", label: "Calendar", Icon: CalendarDays }, { key: "todo", label: "ToDo", Icon: ListTodo },
  { key: "notes", label: "Notes", Icon: NotebookPen }, { key: "contacts", label: "Contacts", Icon: Users }, { key: "bookmarks", label: "Bookmarks", Icon: Bookmark },
  { key: "streams", label: "Streams", Icon: MessageSquareText },
];

const APP_HINTS: Record<AppKey, string> = {
  mail: "Your mailboxes and shared folders", calendar: "Events, invitations and shared calendars", todo: "Tasks, lists and assigned work",
  notes: "Notes and notebooks", contacts: "People, groups and the organization directory", bookmarks: "Saved links and shared collections",
  streams: "Group conversations with your colleagues",
};

const LAST_MAILBOX = "rm.mailbox";

// ---------------------------------------------------------------- address bar state: /mail?app=…&mb=…&view=…&q=…&msg=…
/** settings: the open Settings section (?settings=filters) while the Settings tab is showing. */
/** share: a folder shared with me that is open in place of the mail list (?share=<share id>). */
type UrlState = { app: AppKey; mb: string | null; view: View | null; q: string; msg: string | null; settings: string | null; share: string | null };
const APP_KEYS = new Set<string>(["mail", "calendar", "todo", "notes", "contacts", "bookmarks", "streams"]);
function encodeView(v: View | null): string {
  if (!v) return "";
  switch (v.kind) {
    case "folder": return `folder:${v.folderId}`;
    case "tag": return `tag:${v.tagId}`;
    case "flagged": return v.flag ? `flagged:${v.flag}` : "flagged";
    case "assigned": return `assigned:${v.who}`;
    default: return v.kind;
  }
}
function decodeView(s: string | null): View | null {
  if (!s) return null;
  const [kind, arg] = [s.slice(0, s.indexOf(":") < 0 ? s.length : s.indexOf(":")), s.includes(":") ? s.slice(s.indexOf(":") + 1) : ""];
  if (kind === "folder" && arg) return { kind: "folder", folderId: arg };
  if (kind === "tag" && arg) return { kind: "tag", tagId: arg };
  if (kind === "flagged") return arg === "info" || arg === "important" || arg === "followup" ? { kind: "flagged", flag: arg } : { kind: "flagged" };
  if (kind === "assigned" && (arg === "me" || arg === "none" || arg === "open")) return { kind: "assigned", who: arg };
  if (kind === "unread" || kind === "archived" || kind === "attachments" || kind === "all" || kind === "newsletters" || kind === "notifications" || kind === "files" || kind === "important") return { kind };
  return null;
}
/** Waits for `p` (failures ignored), but no longer than `ms`. */
const clearedSoon = (p: Promise<unknown>, ms = 2000) => Promise.race([p.catch(() => undefined), new Promise<void>((r) => setTimeout(r, ms))]);

function readUrl(): UrlState {
  const p = new URLSearchParams(window.location.search);
  const app = p.get("app") ?? "mail";
  const settings = p.get("settings");
  return { app: (APP_KEYS.has(app) ? app : "mail") as AppKey, mb: p.get("mb"), view: decodeView(p.get("view")), q: p.get("q") ?? "", msg: p.get("msg"), settings: isSettingsSection(settings) ? settings : null, share: p.get("share") };
}
function buildUrl(u: UrlState): string {
  const p = new URLSearchParams();
  if (u.app !== "mail") p.set("app", u.app);
  if (u.mb) p.set("mb", u.mb);
  if (u.view) p.set("view", encodeView(u.view));
  if (u.q) p.set("q", u.q);
  if (u.msg) p.set("msg", u.msg);
  if (u.settings) p.set("settings", u.settings);
  if (u.share) p.set("share", u.share);
  const qs = p.toString();
  return `${window.location.pathname}${qs ? `?${qs}` : ""}`;
}
type Prefill = { from: string; to: string; cc: string; subject: string; html: string; forwardOfMessageId?: string; forwardAttachments: { id: string; filename: string; sizeBytes: number }[] };
type Tab = { id: string; kind: "mail" } | { id: "search"; kind: "search"; query: string } | { id: string; kind: "compose"; init: ComposeInit; title: string; mailboxId: string } | { id: string; kind: "settings" } | { id: string; kind: "message"; messageId: string; conversationId: string | null; title: string; highlight?: SearchHighlight };


/** Icon for a folder in the collapsed folder pane. */
function folderIcon(kind: string) {
  const props = { size: 18, strokeWidth: 1.7 };
  switch (kind) {
    case "inbox": return <Inbox {...props} />;
    case "drafts": return <FileText {...props} />;
    case "templates": return <LayoutTemplate {...props} />;
    case "snoozed": return <Clock {...props} />;
    case "sent": return <Send {...props} />;
    case "spam": return <ShieldAlert {...props} />;
    case "trash": return <Trash2 {...props} />;
    case "outbox": return <SendHorizontal {...props} />;
    case "archive": return <ArchiveIcon {...props} />;
    default: return <FolderIcon {...props} />;
  }
}

/** The product name shown before the app's name in the header (a name, so not translated). */
const BRAND_NAME = "Bishnoi";

export default function MailApp() {
  const tt = useT(); // rendered on the server too: English until hydrated
  // The organization's security policy may require steps (new password, two-factor) before the app can be used.
  const [gate, setGate] = useState<"loading" | "ok" | { requiredActions: ("password_change" | "mfa_setup")[]; passwordRules: string[] }>("loading");
  // The answer is handed to the workspace, which would otherwise ask for it again straight away.
  const [firstMe, setFirstMe] = useState<unknown>(null);
  useEffect(() => {
    api<{ requiredActions?: ("password_change" | "mfa_setup")[]; passwordRules?: string[] }>("me").then(
      (r) => { setFirstMe(r); setGate(r.requiredActions?.length ? { requiredActions: r.requiredActions, passwordRules: r.passwordRules ?? [] } : "ok"); },
      () => setGate("ok"),
    );
  }, []);
  // Sends still being watched ("Message sent" toasts) stop with the app: their toasts would have nowhere to go.
  useEffect(() => () => stopFollowingSends(), []);
  if (gate === "loading") return <div style={{ display: "grid", height: "100vh" }}><LoadingMail text={tt("Opening your mailbox…")} /></div>;
  if (gate !== "ok") return <SecureAccount actions={gate.requiredActions} passwordRules={gate.passwordRules} />;
  return <ToastProvider><Workspace firstMe={firstMe} /></ToastProvider>;
}

function viewParams(v: View): Record<string, string> {
  switch (v.kind) {
    case "folder": return { view: "folder", folderId: v.folderId };
    case "flagged": return v.flag ? { view: "flagged", flag: v.flag } : { view: "flagged" };
    case "tag": return { view: "tag", tagId: v.tagId };
    case "assigned": return v.who === "open" ? { view: "all", open: "true" } : { view: "all", assignee: v.who };
    // The attachments browser loads its own list; behind it, the messages with attachments ("Open message" goes there).
    case "files": return { view: "attachments" };
    default: return { view: v.kind };
  }
}

function Workspace({ firstMe }: { firstMe: unknown }) {
  const toast = useToast();
  const toastError = useCallback((e: unknown) => toast({ text: errText(e), kind: "error" }), [toast]);
  const menu = useMenu();
  const [me, setMe] = useState<{ user: { id: string; email: string; displayName: string }; orgRole: "super_admin" | "admin" | "user"; adminAccess?: boolean; mailboxes: Mailbox[]; preferences: Preferences; ai?: boolean; managed?: Managed;
    branding?: { logoVersion: string | null; announcement: { id: string; text: string; level: "info" | "warning"; until: string | null } | null } | null } | null>(null);
  const [dismissedNotice, setDismissedNotice] = useState<string | null>(null);
  useEffect(() => { try { setDismissedNotice(localStorage.getItem("rm.announcement.dismissed")); } catch { /* storage unavailable */ } }, []);
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  const [mailboxId, setMailboxId] = useState<string | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  // The live-event handler (set up once per mailbox) reads the current folders through this.
  const foldersRef = useRef<Folder[]>([]);
  useEffect(() => { foldersRef.current = folders; }, [folders]);
  /** The latest preferences, for the live-update handler (which shouldn't reconnect on every preference change). */
  const prefsRef = useRef<Preferences | null>(null);
  useEffect(() => { prefsRef.current = prefs; }, [prefs]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [savedSearches, setSavedSearches] = useState<SavedSearch[]>([]);
  const [view, setView] = useState<View | null>(null);
  const viewRef = useRef<View | null>(null);
  viewRef.current = view;
  type Sort = "date_desc" | "date_asc" | "size_desc" | "size_asc";
  const [sort, setSort] = useState<Sort>("date_desc");
  const [query, setQuery] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [items, setItems] = useState<ListItem[]>([]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  // Selected messages that are no longer listed (moved, deleted, gone in a refresh) are unselected, so bulk
  // actions never touch messages the person can't see.
  useEffect(() => {
    setSelected((s) => {
      if (!s.size) return s;
      const shown = new Set(items.map((i) => i.id));
      const kept = [...s].filter((id) => shown.has(id));
      return kept.length === s.size ? s : new Set(kept);
    });
  }, [items]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  /** The list couldn't be loaded and nothing (not even a cached copy) is shown: an error with Retry instead of "No messages". */
  const [listError, setListError] = useState<string | null>(null);
  const [searchErrors, setSearchErrors] = useState<string[]>([]);
  const [searchHighlight, setSearchHighlight] = useState<SearchHighlight | undefined>(undefined);
  const hl = useMemo(() => matchers(searchHighlight), [searchHighlight]);
  const [history, setHistory] = useState<string[]>([]);
  const [histOpen, setHistOpen] = useState(false);
  const [aiSearching, setAiSearching] = useState(false);
  const [histIdx, setHistIdx] = useState(-1);
  const [scope, setScope] = useState<ScopeKey>("mail");
  const [scopeOpen, setScopeOpen] = useState(false);
  /** The scope menu was opened from the keyboard: it takes focus. */
  const [scopeKbd, setScopeKbd] = useState(false);
  const [results, setResults] = useState<{ scope: ScopeKey; query: string } | null>(null);
  const typedAddress = useContactAddress(scope === "mail" ? query : "");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<ListItem | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [tabs, setTabs] = useState<Tab[]>([{ id: "mail", kind: "mail" }]);
  const [activeTab, setActiveTab] = useState("mail");
  const tabsRef = useRef(tabs);
  useEffect(() => { tabsRef.current = tabs; }, [tabs]);
  // The Settings section shown (kept in the address while the Settings tab is open).
  const [settingsSection, setSettingsSection] = useState("appearance");
  const [paneOpen, setPaneOpen] = useState(true);
  /** Another app's side navigation drawer is open (narrow screens), for the header button's aria-expanded. */
  const sideDrawerOpen = useSideDrawerOpen();
  const paneRef = useRef<HTMLElement>(null);
  /** Whether the folder pane is shown on wide screens, as the person last left it there (phones start with the drawer closed). */
  const desktopPaneOpen = useRef(true);
  useEffect(() => { try { desktopPaneOpen.current = localStorage.getItem("rm.paneOpen") !== "0"; } catch { /* storage unavailable */ } }, []);
  const toggleDesktopPane = () => setPaneOpen((v) => { desktopPaneOpen.current = !v; try { localStorage.setItem("rm.paneOpen", v ? "0" : "1"); } catch { /* storage unavailable */ } return !v; });
  // Folder pane collapsed to a narrow rail of folder icons (remembered on this device, separately for wide windows and
  // for those between 901 and 1100 px). null: not chosen there, so it follows the window (the rail between 901 and
  // 1100 px, where the list and the reader need the room; the full pane when wider).
  const [paneMiniPrefs, setPaneMiniPrefs] = useState<{ wide: boolean | null; mid: boolean | null }>({ wide: null, mid: null });
  useEffect(() => {
    const read = (k: string) => { const v = localStorage.getItem(k); return v === "1" ? true : v === "0" ? false : null; };
    try { setPaneMiniPrefs({ wide: read("rm.paneMini"), mid: read("rm.paneMini.mid") }); } catch { /* storage unavailable */ }
  }, []);
  /** Narrow screen (same breakpoint as globals.css): the folder pane is an off-canvas drawer. */
  const [isMobile, setIsMobile] = useState(false);
  /** A window too narrow for the full folder pane, the list and the reader side by side. */
  const [isMid, setIsMid] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 900px)");
    const mid = window.matchMedia("(min-width: 901px) and (max-width: 1100px)");
    const sync = () => { setIsMobile(mq.matches); setIsMid(mid.matches); };
    sync();
    mq.addEventListener("change", sync);
    mid.addEventListener("change", sync);
    return () => { mq.removeEventListener("change", sync); mid.removeEventListener("change", sync); };
  }, []);
  // The drawer starts closed on narrow screens; when the window gets wide again the pane is as the person left it there.
  useEffect(() => { setPaneOpen(isMobile ? false : desktopPaneOpen.current); }, [isMobile]);
  const paneMini = (isMid ? paneMiniPrefs.mid : paneMiniPrefs.wide) ?? isMid;
  const togglePaneMini = () => {
    const next = !paneMini;
    setPaneMiniPrefs((p) => (isMid ? { ...p, mid: next } : { ...p, wide: next }));
    try { localStorage.setItem(isMid ? "rm.paneMini.mid" : "rm.paneMini", next ? "1" : "0"); } catch { /* storage unavailable */ }
  };
  /** The rail only on wide screens; on phones the folder pane is a drawer. */
  const mini = paneMini && !isMobile && paneOpen;
  /** Compose tabs asked to close from their tab's X (the composer saves the draft first). */
  const [closeSignals, setCloseSignals] = useState<Record<string, number>>({});
  /** "New mail from a template": the picker's list (null = closed). */
  const [tplPicker, setTplPicker] = useState<null | "loading" | { id: string; subject: string; snippet: string; category: string }[]>(null);
  /** Bootstrap failed (other than signed out): shown with Retry instead of an endless spinner. */
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootTick, setBootTick] = useState(0);
  /** The OS colour scheme, for the night-mode toggle when the theme follows the system. */
  const [osDark, setOsDark] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setOsDark(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  /** Address-bar state still to apply: the view once folders load, the message once the list is shown. */
  const pendingView = useRef<View | null>(null);
  const [pendingMsg, setPendingMsg] = useState<string | null>(null);
  const urlRestored = useRef<UrlState | null>(null);
  const [prompt, setPrompt] = useState<null | { title: string; label: string; initial?: string; onSubmit: (v: string) => Promise<void> }>(null);
  const [advanced, setAdvanced] = useState(false);
  const [stickyOpen, setStickyOpen] = useState(false);
  const [shortcutsHelp, setShortcutsHelp] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [app, setApp] = useState<AppKey>("mail");
  const appRef = useRef<AppKey>("mail");
  useEffect(() => { appRef.current = app; }, [app]);
  // An app the administrator turned off (Managed.tsx), opened from an old link or notification: back to Mail
  // (adjusted while rendering, React's pattern for state that follows other state).
  if (app !== "mail" && appOff(me?.managed, app)) setApp("mail");
  /**
   * Leaving Calendar, Contacts, Notes, ToDo… closes its editors, so an edit not saved there would be lost: ask first.
   * (Mail's composers and Settings stay mounted while another app shows: they don't count.) then: what goes with the switch.
   */
  const switchApp = useCallback((next: AppKey, then?: () => void) => {
    const go = () => { setApp(next); then?.(); };
    if (next === appRef.current || appRef.current === "mail" || !hasUnsavedWork("mail")) { go(); return; }
    void askConfirm(tr("You have unsaved changes. Close without saving them?"), { title: "Discard changes?", ok: "Discard changes", danger: true }).then((yes) => { if (yes) go(); });
  }, []);
  const [streamTick, setStreamTick] = useState(0);
  const [streamFocus, setStreamFocus] = useState<string | null>(null);
  // A calendar notification ("calendar:<eventId>") opens that event in Calendar.
  const [calendarEvent, setCalendarEvent] = useState<string | null>(null);
  /** A contact, note or task to open in its app (from a search result). */
  const [appItem, setAppItem] = useState<string | null>(null);
  const [recent, setRecent] = useState<{ from: string; subject: string; folderId: string; messageId?: string }[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  // Opened by a clicked notification push in a new window (public/sw.js: /mail?panel=notifications).
  const [notifOpen, setNotifOpen] = useState(() => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("panel") === "notifications");
  // Folder pane → Colour… (declared with the other state: hooks must come before the loading early return).
  const [folderColor, setFolderColor] = useState<Folder | null>(null);
  const [tagColour, setTagColour] = useState<{ id: string; name: string; color: string; mailboxId: string } | null>(null);
  // Folder sharing: folders others shared with me, the one open, and which of my folders are shared.
  const [sharedWithMe, setSharedWithMe] = useState<SharedFolder[]>([]);
  const [activeShare, setActiveShare] = useState<string | null>(null);
  // The list of folders shared with me has loaded once (a ?share= link waits for it before saying the share is gone).
  const [sharesLoaded, setSharesLoaded] = useState(false);
  // Live updates of shared folders (server sends "shared.changed"), and a search carried into one.
  const [sharedTick, setSharedTick] = useState(0);
  const [shareQuery, setShareQuery] = useState("");
  const [sharedHits, setSharedHits] = useState<{ shareId: string; folderName: string; ownerName: string; items: { id: string }[]; more: boolean }[]>([]);
  const [shareDialog, setShareDialog] = useState<Folder | null>(null);
  const [mySharedIds, setMySharedIds] = useState<Set<string>>(new Set());
  // Account switching: every account signed in on this browser (active one first).
  const [accountList, setAccountList] = useState<{ userId: string; email: string; displayName: string; active: boolean }[]>([]);
  useEffect(() => { void api<typeof accountList>("auth/accounts").then(setAccountList, () => undefined); }, []);
  const [teamStatsOpen, setTeamStatsOpen] = useState(false);
  // Installable app and push notifications (Settings → Notifications).
  useEffect(() => { void registerServiceWorker(); }, []);
  // A clicked notification push (public/sw.js) opens the bell panel: in this window when it's already open (a
  // message from the worker), or in a new one through ?panel=notifications.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("panel") === "notifications") { // opened above; the address loses the parameter
      url.searchParams.delete("panel");
      window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
    }
    if (!("serviceWorker" in navigator)) return;
    const onMessage = (e: MessageEvent) => { const d = e.data as { type?: string; panel?: string } | null; if (d?.type === "open-panel" && d.panel === "notifications") setNotifOpen(true); };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);
  // Offline (public/sw.js): a banner while mail comes from this device, and mail queued offline goes out on reconnect.
  const [offline, setOfflineState] = useState(false);
  /** The offline notice was closed; it comes back the next time the connection changes. */
  const [offlineHidden, setOfflineHidden] = useState(false);
  useEffect(() => { setOfflineHidden(false); }, [offline]);
  // Bottom of the screen: the notices sit above the phone's app bar and the toasts above both. Their heights are
  // shared as CSS variables (--appbar-offset, --notices-offset) on <html>, because the toasts live outside this shell.
  const [noticesEl, setNoticesEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!noticesEl) return;
    const root = document.documentElement;
    const appbar = noticesEl.parentElement?.querySelector<HTMLElement>(":scope > .appbar") ?? null;
    const sync = () => {
      const bar = appbar && getComputedStyle(appbar).gridRowStart === "3" ? appbar.offsetHeight : 0; // the app bar is at the bottom on phones only
      root.style.setProperty("--appbar-offset", `${bar}px`);
      root.style.setProperty("--notices-offset", noticesEl.offsetHeight ? `${noticesEl.offsetHeight + 8}px` : "0px");
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(noticesEl);
    if (appbar) ro.observe(appbar);
    window.addEventListener("resize", sync);
    return () => { ro.disconnect(); window.removeEventListener("resize", sync); root.style.removeProperty("--appbar-offset"); root.style.removeProperty("--notices-offset"); };
  }, [noticesEl]);
  const outboxUser = me?.user.id ?? null;
  useEffect(() => {
    const userId = outboxUser;
    setOfflineUser(userId);
    const update = () => setOfflineState(isOffline());
    const flush = () => {
      update();
      if (!navigator.onLine || !userId) return;
      void flushOfflineOutbox(userId).then((r) => {
        if (!r) return; // nothing waiting, another tab is sending it, or the session is someone else's now
        if (r.sent) toast({ text: tr(r.sent === 1 ? "Sent {n} message written offline" : "Sent {n} messages written offline", { n: r.sent }) });
        for (const f of r.failed) {
          const subject = f.subject || tr("(no subject)");
          toast({ text: f.savedToDrafts ? tr("Couldn't send \"{subject}\" (saved to Drafts): {error}", { subject, error: f.error })
            : tr("Couldn't send \"{subject}\" and couldn't save it to Drafts: {error}. It stays on this device and is tried again later.", { subject, error: f.error }), kind: "error" });
        }
      });
    };
    // Back online: the offline banner goes at once (api.ts clears its flag), fresh mail replaces what was saved here, and queued mail goes out.
    const online = () => { update(); refreshRef.current(); flush(); };
    const off = onOfflineChange(update);
    window.addEventListener("online", online);
    window.addEventListener("offline", update);
    flush();
    return () => { off(); window.removeEventListener("online", online); window.removeEventListener("offline", update); };
  }, [toast, outboxUser]);
  const loadSharedWithMe = useCallback(() => api<SharedFolder[]>("shared-folders").then((r) => { setSharedWithMe(r); setSharesLoaded(true); }, () => setSharesLoaded(true)), []);
  // A search runs over my own mailbox, so it closes a shared folder.
  useEffect(() => { if (activeQuery) setActiveShare(null); }, [activeQuery]);
  // Opening a shared folder (pane, menu, search, notification, Back) hides my own list: nothing of mine stays
  // selected or open there for the toolbar or a shortcut to act on unseen.
  useEffect(() => { if (activeShare) { setOpen(null); setSelected(new Set()); } }, [activeShare]);
  const loadNotes = useCallback(() => api<typeof notes>("notifications").then(setNotes, () => undefined), []);
  const listVersion = useRef(0);
  const mailboxIdRef = useRef<string | null>(null);
  mailboxIdRef.current = mailboxId;
  const seenEvents = useRef(new Set<string>());

  // ---------------------------------------------------------------- bootstrap
  useEffect(() => {
    // What the address says (after a reload or a shared link): app, mailbox, folder or view, search, open message.
    const u = readUrl();
    urlRestored.current = u;
    pendingView.current = u.view;
    if (u.app !== "mail") setApp(u.app);
    if (u.q) { setQuery(u.q); setActiveQuery(u.q); }
    if (u.msg) setPendingMsg(u.msg);
    if (u.share && !u.q) setActiveShare(u.share);
    if (u.settings) {
      setSettingsSection(u.settings);
      setTabs((t) => (t.some((x) => x.kind === "settings") ? t : [...t, { id: "settings", kind: "settings" }]));
      setActiveTab("settings");
    }
  }, []);
  const firstMeRef = useRef(firstMe);
  useEffect(() => {
    setBootError(null);
    // The first time, what the sign-in gate already fetched; a Retry asks again.
    const first = firstMeRef.current as NonNullable<typeof me> | null;
    firstMeRef.current = null;
    (first?.mailboxes ? Promise.resolve(first) : api<NonNullable<typeof me>>("me")).then((r) => {
      setMe(r);
      setPrefs(r.preferences);
      const device = deviceTimeZone();
      const region = (r.preferences as unknown as { region?: { deviceTimeZone?: string } }).region;
      if (region && region.deviceTimeZone !== device) void api("me/preferences", { method: "PATCH", body: { region: { deviceTimeZone: device } } }).catch(() => undefined);
      let last: string | null = null;
      try { last = localStorage.getItem(LAST_MAILBOX); } catch { /* storage unavailable */ }
      const fromUrl = urlRestored.current?.mb;
      setMailboxId(r.mailboxes.find((m) => m.id === fromUrl)?.id ?? r.mailboxes.find((m) => m.id === last)?.id ?? r.mailboxes[0]?.id ?? null);
    }, (e: unknown) => setBootError(errText(e) || tr("Couldn't open your mailbox")));
  }, [bootTick]);

  /** Switch between my mailbox and shared mailboxes: everything shown belongs to one mailbox at a time. */
  const doSwitchMailbox = useCallback((id: string) => {
    setView(null); setFolders([]); setTags([]); setSavedSearches([]); setItems([]); setCursor(null); setSelected(new Set()); setOpen(null); setRecent([]);
    setQuery(""); setActiveQuery("");
    // A folder shared with me, search results across apps and a message still to open all belong to the mailbox being left.
    setActiveShare(null); setResults(null); setPendingMsg(null);
    setTabs((t) => t.filter((x) => x.kind !== "message")); // message tabs belong to the old mailbox; drafts keep theirs
    setActiveTab("mail");
    try { localStorage.setItem(LAST_MAILBOX, id); } catch { /* storage unavailable */ }
    setMailboxId(id);
  }, []);
  /** then: after switching (at once, or once the person agreed to lose unsaved Settings); kept: they chose to stay. */
  const switchMailbox = useCallback((id: string, then?: () => void, kept?: () => void) => {
    if (id === mailboxId) return;
    // Settings belong to the mailbox (filters, vacation reply…) and start afresh in the new one (keyed by mailbox),
    // so a half-edited form there would be lost: ask first.
    if (settingsHaveUnsavedChanges()) {
      void askConfirm(tr("You have unsaved changes in Settings. Discard them and switch mailbox?"), { title: "Discard changes?", ok: "Discard changes", danger: true })
        .then((yes) => { if (!yes) { kept?.(); return; } if (mailboxIdRef.current !== id) doSwitchMailbox(id); then?.(); });
      return;
    }
    doSwitchMailbox(id);
    then?.();
  }, [mailboxId, doSwitchMailbox]);

  /** Re-read my mailboxes (access granted or removed, unread counts); leave a mailbox I can no longer open. */
  const reloadMe = useCallback(() => {
    void api<NonNullable<typeof me>>("me").then((r) => {
      setMe((cur) => (cur ? { ...cur, mailboxes: r.mailboxes } : r));
      const cur = mailboxIdRef.current;
      const gone = (id: string) => !r.mailboxes.some((m) => m.id === id);
      // Messages being written in any mailbox no longer open to us (not only the one shown) stay open, read-only: the
      // person can still copy their text.
      const writing = tabsRef.current.some((x) => x.kind === "compose" && gone(x.mailboxId));
      const leaving = Boolean(cur && gone(cur));
      if (leaving || writing) {
        toast({ text: writing ? tr("You no longer have access to that mailbox. A message you were writing there can't be saved: copy its text before closing it.") : tr("You no longer have access to that mailbox"), kind: writing ? "error" : undefined, ttl: writing ? 15_000 : undefined });
      }
      if (leaving) {
        const next = r.mailboxes[0]?.id;
        if (next) doSwitchMailbox(next);
        else {
          setTabs((t) => t.filter((x) => x.kind !== "message"));
          setView(null); setFolders([]); setItems([]); setOpen(null); setSelected(new Set()); setActiveShare(null); setResults(null);
          setActiveTab("mail");
          setMailboxId(null);
        }
      }
    }, () => undefined);
  }, [toast, doSwitchMailbox]);

  useEffect(() => { applyAppearance(prefs?.appearance); }, [prefs]);

  if (prefs) configureRegion(prefs as unknown as Parameters<typeof configureRegion>[0]);
  const mailbox = me?.mailboxes.find((m) => m.id === mailboxId) ?? null;
  const mailboxRef = useRef<Mailbox | null>(null);
  useEffect(() => { mailboxRef.current = mailbox; }, [mailbox]);
  const canSend = mailboxCan(mailbox?.permission, "send");
  /** Read state, flags, folders, drafts, reminders: read-only access (and group archives) can't change them. */
  const canWrite = mailboxCan(mailbox?.permission, "write");

  const loadFolders = useCallback(async () => {
    if (!mailboxId) return;
    const mb = mailboxId;
    const r = await api<{ folders: Folder[]; tags: Tag[]; savedSearches: SavedSearch[] }>(`mailboxes/${mb}/folders`);
    // An answer for a mailbox that is no longer shown (switched meanwhile) must not set this one's folders or view.
    if (mailboxIdRef.current !== mb) return;
    setFolders(r.folders);
    setTags(r.tags);
    setSavedSearches(r.savedSearches ?? []);
    // First load (or a new mailbox): the view from the address bar if it still exists here, else the Inbox.
    const want = pendingView.current;
    const ok = want && (want.kind === "folder" ? r.folders.some((f) => f.id === want.folderId) : want.kind === "tag" ? r.tags.some((t) => t.id === want.tagId) : true);
    if (!viewRef.current) pendingView.current = null;
    const home = r.folders.find((f) => f.kind === "inbox") ?? r.folders[0];
    const fallback: View = home ? { kind: "folder", folderId: home.id } : { kind: "all" };
    // A folder or tag shown that is gone (deleted here, or by another device): back to the Inbox rather than a list that can't load.
    setView((v) => (v?.kind === "folder" && !r.folders.some((f) => f.id === v.folderId)) || (v?.kind === "tag" && !r.tags.some((t) => t.id === v.tagId)) ? fallback : v ?? (ok ? want! : fallback));
    void api<string[]>(`mailboxes/${mailboxId}/folder-shares`).then((ids) => setMySharedIds(new Set(ids)), () => undefined);
    void loadSharedWithMe();
  }, [mailboxId, loadSharedWithMe]);
  useEffect(() => { loadFolders().catch(toastError); }, [loadFolders, toastError]);

  // ---------------------------------------------------------------- listing
  /**
   * Recently shown lists (first page), by mailbox + view + sort: switching back to a folder shows it at once
   * and refreshes it in the background. Hovering a folder fills this ahead of the click.
   */
  type ListPage = { items: ListItem[]; nextCursor: string | null; errors?: string[]; highlight?: SearchHighlight };
  const listCache = useRef(new Map<string, ListPage>());
  const listParams = useCallback((v: View, q: string) => (prefs ? new URLSearchParams({
    ...(q ? { view: "all", q } : viewParams(v)),
    conversation: String(conversationView(prefs, v, q, sort)),
    sort,
    limit: "50",
  }) : null), [prefs, sort]);
  const cacheKey = (mb: string, p: URLSearchParams) => `${mb}?${p}`;
  const prefetchView = useCallback((v: View) => {
    const p = listParams(v, "");
    if (!mailboxId || !p) return;
    const key = cacheKey(mailboxId, p);
    if (listCache.current.has(key)) return;
    void api<ListPage>(`mailboxes/${mailboxId}/messages?${p}`).then((r) => { if (!listCache.current.has(key)) listCache.current.set(key, r); }, () => undefined);
  }, [mailboxId, listParams]);

  /**
   * append: the next page. live: a refresh after an action or a live update, which keeps what is shown
   * (no cached copy flashing back, pages already scrolled to stay) and updates the first page in place.
   */
  const loadList = useCallback(async (append: boolean, live = false) => {
    if (!mailboxId || !view || !prefs) return;
    const version = append ? listVersion.current : ++listVersion.current;
    const base = listParams(view, activeQuery)!;
    const key = cacheKey(mailboxId, base);
    let showingCopy = live || append;
    if (!append && !live) {
      // Show the last copy of this list right away (or nothing, so the skeleton shows, never another folder's mail).
      const hit = listCache.current.get(key);
      setItems(hit?.items ?? []);
      setCursor(hit?.nextCursor ?? null);
      setListError(null);
      showingCopy = Boolean(hit);
    }
    setLoading(true);
    const params = new URLSearchParams(base);
    if (append && cursor) params.set("cursor", cursor);
    try {
      const r = await api<ListPage>(`mailboxes/${mailboxId}/messages?${params}`);
      if (version !== listVersion.current) return; // stale response
      if (!append) {
        setListError(null);
        listCache.current.set(key, r);
        if (listCache.current.size > 40) listCache.current.delete(listCache.current.keys().next().value!); // keep it small
      }
      const cur = itemsRef.current;
      if (append) setItems([...cur, ...r.items.filter((i) => !cur.some((c) => c.id === i.id))]);
      else if (!live || cur.length <= r.items.length) setItems(r.items);
      else {
        // Live refresh of a list scrolled past the first page: the fresh first page, then what was loaded
        // after its last message (anything that moved into the first page isn't repeated).
        const fresh = new Set(r.items.map((i) => i.id));
        let after = -1;
        for (let k = r.items.length - 1; k >= 0 && after < 0; k--) after = cur.findIndex((c) => c.id === r.items[k]!.id);
        const tail = cur.slice(after < 0 ? r.items.length : after + 1).filter((c) => !fresh.has(c.id));
        setItems([...r.items, ...tail]);
        if (tail.length) { setSearchErrors(r.errors ?? []); return; } // the cursor still points past the tail
      }
      setCursor(r.nextCursor);
      setSearchErrors(r.errors ?? []);
      if (!append) setSearchHighlight(r.highlight);
    } catch (e) {
      if (version !== listVersion.current) return; // a newer load is under way
      // Nothing on screen: the list itself says it failed (with Retry), rather than "No messages".
      if (!showingCopy && itemsRef.current.length === 0) setListError(errText(e) ?? "");
      else toast({ text: errText(e), kind: "error" });
    } finally {
      if (version === listVersion.current) setLoading(false);
    }
  }, [mailboxId, view, prefs, activeQuery, cursor, toast, listParams]);

  // Another folder, view, search or mailbox: nothing stays selected or open. Re-sorting or turning conversation view
  // on or off shows the same messages, so the open one stays (selected rows no longer listed are dropped above).
  useEffect(() => {
    setSelected(new Set());
    setOpen(null);
  }, [mailboxId, view, activeQuery]);
  useEffect(() => {
    void loadList(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mailboxId, view, activeQuery, prefs?.conversation.enabled, prefs?.folders?.flat.join(), sort]);

  // Recent searches for this person and mailbox (kept in this browser).
  const userId = me?.user.id;
  useEffect(() => { setHistory(userId && mailboxId ? loadHistory(userId, mailboxId) : []); }, [userId, mailboxId]);
  useEffect(() => { if (activeQuery && userId && mailboxId) setHistory(addToHistory(userId, mailboxId, activeQuery)); }, [activeQuery, userId, mailboxId]);
  // Search results get their own tab, so the Mail tab keeps showing the folder.
  useEffect(() => {
    if (!activeQuery) return;
    setTabs((t) => (t.some((x) => x.id === "search") ? t.map((x) => (x.id === "search" ? { id: "search", kind: "search", query: activeQuery } : x)) : [...t, { id: "search", kind: "search", query: activeQuery }]));
    setActiveTab("search");
  }, [activeQuery]);
  const closeSearch = () => { setTabs((t) => t.filter((x) => x.id !== "search")); setQuery(""); setActiveQuery(""); setActiveTab("mail"); };
  // The main search also looks in folders shared with me; hits are offered under the results.
  const hasShares = sharedWithMe.length > 0;
  useEffect(() => {
    if (!activeQuery || !hasShares) { setSharedHits([]); return; }
    let cancelled = false;
    api<typeof sharedHits>(`shared-folders/search?${new URLSearchParams({ q: activeQuery })}`).then((r) => !cancelled && setSharedHits(r), () => !cancelled && setSharedHits([]));
    return () => { cancelled = true; };
  }, [activeQuery, hasShares]);
  const openShareSearch = (shareId: string, q: string) => { closeSearch(); setShareQuery(q); setActiveShare(shareId); };

  const refresh = useCallback(() => {
    loadFolders().catch(() => undefined); // quiet: runs on every live update
    void loadList(false, true);
    setReloadKey((k) => k + 1);
  }, [loadFolders, loadList]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  /**
   * Whether this browser gets push notifications for the person signed in (then the service worker shows them, not
   * the tab). Not just any subscription in the browser: it must be one of theirs on the server (it may be someone
   * else's who used this browser, or removed on the server) and push allowed by the organization's policy, else
   * no push arrives and the tab must notify itself.
   */
  const pushOnRef = useRef(false);
  useEffect(() => {
    let live = true;
    pushOnRef.current = false;
    if (!userId) return;
    const check = async () => {
      try {
        const sub = await currentSubscription();
        const on = sub ? await api<{ devices: { endpoint: string }[]; allowed: boolean }>("me/push").then((r) => r.allowed && r.devices.some((d) => d.endpoint === sub.endpoint)) : false;
        if (live) pushOnRef.current = on;
      } catch { if (live) pushOnRef.current = false; }
    };
    void check();
    // Turned on or off in Settings meanwhile: checked again when the tab is left.
    const onVisibility = () => void check();
    document.addEventListener("visibilitychange", onVisibility);
    return () => { live = false; document.removeEventListener("visibilitychange", onVisibility); };
  }, [userId]);
  /** goView (below): a "g" chord leaves a shared folder or a message tab for the folder it names. */
  const goViewRef = useRef<(v: View) => void>(() => undefined);
  /**
   * Opens new mail from a desktop notification: its folder (if it's one of mine), then the message. The notification
   * names its mailbox: when another one is shown by now, that mailbox is opened first (the message is then found once
   * its folders load); one no longer open to the person is only explained.
   */
  const openNewMail = useStable((boxId: string, folderId: string, messageId: string) => switchApp("mail", () => {
    if (boxId && boxId !== mailboxIdRef.current) {
      if (!me?.mailboxes.some((m) => m.id === boxId)) { toast({ text: tr("You no longer have access to that mailbox") }); return; }
      switchMailbox(boxId, () => setPendingMsg(messageId));
      return;
    }
    if (foldersRef.current.some((x) => x.id === folderId)) goViewRef.current({ kind: "folder", folderId });
    setPendingMsg(messageId);
  }));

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
      if (ev.type === "mail.new") setRecent((r) => [{ from: ev.from, subject: ev.subject, folderId: ev.folderId, messageId: ev.messageId }, ...r].slice(0, 10));
      const evFolder = ev.type === "mail.new" ? foldersRef.current.find((f) => f.id === ev.folderId) : undefined;
      // Read through refs: per-folder choices and the mailbox change without reconnecting the stream.
      const p = prefsRef.current, box = mailboxRef.current;
      // With push on in this browser the service worker shows this one (its click opens the message), so the tab
      // doesn't put up a second notification under the same tag that would replace it.
      if (ev.type === "mail.new" && evFolder && p && box && tabNotifies(p, box, evFolder) && !(pushOnRef.current && p.notifications.newMail) && document.hidden && "Notification" in window && Notification.permission === "granted") {
        const n = new Notification(ev.from || tr("New message"), { body: ev.subject, tag: ev.messageId });
        n.onclick = () => { window.focus(); openNewMail(ev.mailboxId, ev.folderId, ev.messageId); n.close(); };
      }
      schedule();
    };
    for (const type of ["mail.new", "mail.changed", "folders.changed"]) es.addEventListener(type, handle as EventListener);
    // Calendar reminders and invitation responses (already filtered to this user by the server).
    // Streams activity in one of my groups (server only sends it to members).
    let st: ReturnType<typeof setTimeout> | undefined;
    es.addEventListener("stream.changed", (() => { clearTimeout(st); st = setTimeout(() => setStreamTick((n) => n + 1), 300); }) as EventListener);
    // Team chat (only my conversations' changes arrive): handed to the chat panel (chat/store.ts).
    es.addEventListener("chat.changed", ((e: MessageEvent) => { window.dispatchEvent(new CustomEvent(CHAT_EVENT, { detail: JSON.parse(e.data) })); }) as EventListener);
    es.addEventListener("chat.typing", ((e: MessageEvent) => { window.dispatchEvent(new CustomEvent(CHAT_TYPING_EVENT, { detail: JSON.parse(e.data) })); }) as EventListener);
    es.addEventListener("notification", ((e: MessageEvent) => {
      if (e.lastEventId && seenEvents.current.has(e.lastEventId)) return;
      if (e.lastEventId) seenEvents.current.add(e.lastEventId);
      const ev = JSON.parse(e.data) as { title: string };
      const title = translateServerMessage(ev.title); // fixed English templates from the server ("Couldn't send …")
      toast({ text: title, ttl: 10_000 });
      if (prefsRef.current?.general.desktopNotifications && !(pushOnRef.current && document.hidden) && "Notification" in window && Notification.permission === "granted") {
        const n = new Notification(title, { tag: e.lastEventId });
        n.onclick = () => { window.focus(); setNotifOpen(true); n.close(); };
      }
      void loadNotes();
    }) as EventListener);
    // Shared mailbox access was granted or removed: refresh the mailbox list (the server already re-filtered this stream).
    es.addEventListener("access.changed", (() => reloadMe()) as EventListener);
    // A folder shared with me changed: refresh its unread count and, if it is open, its list.
    let sh: ReturnType<typeof setTimeout> | undefined;
    es.addEventListener("shared.changed", (() => { clearTimeout(sh); sh = setTimeout(() => { void loadSharedWithMe(); setSharedTick((n) => n + 1); }, 300); }) as EventListener);
    es.onopen = () => { schedule(); void loadNotes(); }; // resync after reconnect (events may have been missed)
    return () => { clearTimeout(t); clearTimeout(mt); clearTimeout(st); clearTimeout(sh); es.close(); };
  }, [mailboxId, toast, loadNotes, reloadMe, loadSharedWithMe, openNewMail]);

  /** A conversation-view change from the toolbar is under way. */
  const convBusy = useRef(false);
  const updatePrefs = useCallback(async (patch: Record<string, unknown>) => {
    try { setPrefs(await api<Preferences>("me/preferences", { method: "PATCH", body: patch })); } catch (e) { toast({ text: errText(e), kind: "error" }); }
  }, [toast]);

  // ---------------------------------------------------------------- actions
  /** "After N seconds": the timer that marks the open message read. */
  const openTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** What that timer will mark read. */
  const openTimerIds = useRef<string[]>([]);
  /** "When I move to another email": what to mark read once the open message changes. */
  const readOnLeave = useRef<{ mailboxId: string; ids: string[] } | null>(null);
  const readingPane = prefs?.appearance.readingPane;
  const act = useCallback(async (ids: string[], action: Action, label: string) => {
    if (!mailboxId || ids.length === 0) return;
    // Marked unread on purpose: a mark-read still waiting (after a delay, or for moving on) mustn't undo it.
    // Only for those messages: marking another one unread leaves the open message's pending mark-read alone.
    if (action.op === "mark_unread") {
      if (openTimerIds.current.some((id) => ids.includes(id))) { clearTimeout(openTimer.current); openTimerIds.current = []; }
      if (readOnLeave.current?.ids.some((id) => ids.includes(id))) readOnLeave.current = null;
    }
    // Gone from this list: also from the copies kept for switching back, so they don't flash back. Deleted (Trash,
    // Spam, for ever) they leave every view; moved, archived, snoozed or restored only the folder they were in (they
    // still belong in All, Unread, Flagged and tag views).
    const everywhere = ["trash", "spam", "delete_forever"].includes(action.op);
    const removes = everywhere || ["not_spam", "move", "archive", "snooze", "restore"].includes(action.op);
    if (removes) for (const [k, page] of listCache.current) {
      if (k.startsWith(`${mailboxId}?`) && (everywhere || k.includes("folderId=")) && page.items.some((i) => ids.includes(i.id))) listCache.current.set(k, { ...page, items: page.items.filter((i) => !ids.includes(i.id)) });
    }
    // Optimistic local update for instant feedback; the server result + SSE reconciles.
    setItems((cur) => {
      if (["trash", "spam", "not_spam", "move", "archive", "snooze", "delete_forever", "restore"].includes(action.op)) return cur.filter((i) => !ids.includes(i.id));
      return cur.map((i) => (!ids.includes(i.id) ? i
        : action.op === "mark_read" ? { ...i, isRead: true } : action.op === "mark_unread" ? { ...i, isRead: false }
          : action.op === "flag" ? { ...i, flag: action.flag } : i));
    });
    if (["trash", "spam", "not_spam", "move", "archive", "snooze", "delete_forever", "restore"].includes(action.op) && open && ids.includes(open.id)) {
      // The open message went away: the next one in the list (as sorted) opens in its place, or the previous one
      // if it was the last, and the keyboard goes to the list (or the reader when the list isn't shown).
      const list = itemsRef.current;
      const at = list.findIndex((i) => i.id === open.id);
      const next = list.slice(at + 1).find((i) => !ids.includes(i.id)) ?? list.slice(0, Math.max(0, at)).reverse().find((i) => !ids.includes(i.id));
      const inTab = activeTab.startsWith("msg-");
      if (next && at >= 0 && (inTab || readingPane !== "off")) { setSelected(new Set([next.id])); openItemRef.current(next); }
      else {
        setOpen(null);
        if (inTab) { setTabs((t) => t.filter((x) => x.id !== activeTab)); setActiveTab(activeQuery ? "search" : "mail"); }
      }
      setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return; // focus is still somewhere useful
        const listEl = document.querySelector<HTMLElement>(".mailview .list[role='listbox']");
        (listEl && listEl.offsetParent ? listEl : document.querySelector<HTMLElement>(".main .reader .reader-toolbar .tb"))?.focus({ preventScroll: true });
      }, 0);
    }
    try {
      const r = await api<{ affected: number; undo?: Action & { ids: string[] } }>(`mailboxes/${mailboxId}/messages/actions`, { body: { ids, action } });
      const undo = r.undo ? () => {
        const { ids: uids, ...ua } = r.undo!;
        lastUndo.current = null;
        void api(`mailboxes/${mailboxId}/messages/actions`, { body: { ids: uids, action: ua } }).then(() => { toast({ text: tr("Action undone") }); refreshRef.current(); }, (e: unknown) => toast({ text: tr("Couldn't undo: {error}", { error: errText(e) }), kind: "error" }));
      } : null;
      if (undo && (label || action.op === "flag")) lastUndo.current = undo; // Ctrl+Z (also for the quiet flag toggle in the list)
      if (label) toast({ text: label, action: undo ? { label: tr("Undo"), run: undo } : undefined });
      void loadFolders();
    } catch (e) {
      toast({ text: e instanceof ApiError ? errText(e) : tr("Action failed"), kind: "error" });
      // The saved copies were changed as if it had worked: forget them, so other views are read again.
      if (removes) for (const k of [...listCache.current.keys()]) if (k.startsWith(`${mailboxId}?`)) listCache.current.delete(k);
      refreshRef.current();
    }
  }, [mailboxId, open, toast, loadFolders, activeTab, activeQuery, readingPane]);

  const lastUndo = useRef<(() => void) | null>(null);
  /** Trash: deleting is permanent, so ask first. */
  const deleteForever = useCallback(async (ids: string[]) => {
    if (!ids.length) return;
    const question = ids.length === 1 ? tr("Permanently delete this message? This can't be undone.") : tr("Permanently delete {n} messages? This can't be undone.", { n: ids.length });
    if (await askConfirm(question, { title: "Delete forever", ok: "Delete forever", danger: true })) void act(ids, { op: "delete_forever" }, tr("Deleted permanently"));
  }, [act]);

  // ---------------------------------------------------------------- reading pane size (per device)
  const mailviewRef = useRef<HTMLDivElement | null>(null);
  const [mailviewEl, setMailviewEl] = useState<HTMLDivElement | null>(null);
  const setMailviewRef = useCallback((el: HTMLDivElement | null) => { mailviewRef.current = el; setMailviewEl(el); }, []);
  /** The list's real share of the view (the default size has a minimum width), for the handle's value and keyboard steps. */
  const [actualFrac, setActualFrac] = useState<number | null>(null);
  useEffect(() => {
    if (!mailviewEl) return;
    const sync = () => {
      const list = mailviewEl.querySelector<HTMLElement>(":scope > .listpane");
      const vertical = mailviewEl.classList.contains("vertical");
      const total = vertical ? mailviewEl.clientWidth : mailviewEl.clientHeight;
      if (list && total) setActualFrac((vertical ? list.offsetWidth : list.offsetHeight) / total);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(mailviewEl);
    const list = mailviewEl.querySelector(":scope > .listpane");
    if (list) ro.observe(list);
    return () => ro.disconnect();
  }, [mailviewEl, prefs?.appearance.readingPane]);
  const [dragging, setDragging] = useState(false);
  const [paneFrac, setPaneFrac] = useState<{ vertical?: number; horizontal?: number }>({});
  // Loaded after mount so the server-rendered markup matches the first client render.
  useEffect(() => { try { setPaneFrac(JSON.parse(localStorage.getItem("rm.paneSize") ?? "{}") as { vertical?: number; horizontal?: number }); } catch { /* storage unavailable */ } }, []);
  const setPane = useCallback((o: "vertical" | "horizontal", frac: number | null) => {
    setPaneFrac((cur) => {
      const next = { ...cur };
      if (frac === null) delete next[o]; else next[o] = Math.min(0.8, Math.max(0.2, Math.round(frac * 1000) / 1000));
      try { localStorage.setItem("rm.paneSize", JSON.stringify(next)); } catch { /* storage unavailable */ }
      return next;
    });
  }, []);
  const startPaneDrag = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const box = mailviewRef.current?.getBoundingClientRect();
    const o = prefs?.appearance.readingPane;
    if (!box || (o !== "vertical" && o !== "horizontal")) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    setDragging(true);
    const move = (ev: PointerEvent) => setPane(o, o === "vertical" ? (ev.clientX - box.left) / box.width : (ev.clientY - box.top) / box.height);
    const up = () => { setDragging(false); handle.removeEventListener("pointermove", move); handle.removeEventListener("pointerup", up); handle.removeEventListener("pointercancel", up); };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  }, [prefs?.appearance.readingPane, setPane]);

  const snoozeItems = useCallback((ids: string[]): MenuItem[] => [
    ...(prefs?.snoozePresets ?? []).map((s) => ({ label: s.label, onClick: () => void act(ids, { op: "snooze", until: new Date(Date.now() + s.minutes * 60_000).toISOString() }, tr("Snoozed: {label}", { label: s.label })) })),
    { label: tr("Custom date & time…"), onClick: () => setPrompt({ title: tr("Snooze until"), label: tr("Date and time (YYYY-MM-DD HH:MM)"), initial: toInput(new Date(Date.now() + 86400_000)).replace("T", " "), onSubmit: async (v) => {
      const d = fromInput(v.trim().replace(" ", "T")); // read in the chosen time zone
      if (!d || d.getTime() <= Date.now()) throw new Error(tr("Enter a future date and time"));
      await act(ids, { op: "snooze", until: d.toISOString() }, tr("Snoozed until {date}", { date: fmtDate(d) }));
    } }) },
  ], [prefs, act]);

  // ---------------------------------------------------------------- open / read marking (openTimer, readOnLeave: above, with the actions)
  const flushReadOnLeave = (stayingOn?: string) => {
    const pending = readOnLeave.current;
    if (!pending || (stayingOn && pending.mailboxId === mailboxId && pending.ids.includes(stayingOn))) return;
    readOnLeave.current = null;
    if (pending.mailboxId === mailboxId) void act(pending.ids, { op: "mark_read" }, "");
    else void api(`mailboxes/${pending.mailboxId}/messages/actions`, { body: { ids: pending.ids, action: { op: "mark_read" } } }).catch(() => undefined);
  };
  // Closing the reader or switching mailbox also counts as moving on; closed before its delay, it isn't marked read.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { flushReadOnLeave(open?.id); if (!open) clearTimeout(openTimer.current); }, [open?.id, mailboxId]);
  const openItem = useCallback((item: ListItem) => {
    if (!prefs || !mailboxId) return;
    const folder = folders.find((f) => f.id === item.folderId);
    // A draft opens in the composer, unless it could never be saved or sent from here: then it is only shown.
    if (folder?.kind === "drafts" && canSend) { void editDraft(item.id); return; }
    if (prefs.appearance.readingPane === "off") {
      const id = `msg-${item.id}`;
      // Moving to the next / previous message from a message tab (j / k) shows it in that tab instead of opening one per message.
      const replace = activeTab.startsWith("msg-") ? activeTab : null;
      setTabs((t) => {
        if (t.some((x) => x.id === id)) return t;
        const tab: Tab = { id, kind: "message", messageId: item.id, conversationId: item.conversationId, title: item.subject || tr("(no subject)"), highlight: activeQuery ? searchHighlight : undefined };
        return replace && t.some((x) => x.id === replace) ? t.map((x) => (x.id === replace ? tab : x)) : [...t, tab];
      });
      setActiveTab(id);
    }
    flushReadOnLeave(item.id);
    setOpen(item);
    clearTimeout(openTimer.current);
    // Read-only access can't mark it read (the server would refuse, with an error on every message opened).
    if (canWrite && !item.isRead && prefs.reading.markRead !== "never") {
      const ids = conversationView(prefs, view, activeQuery, sort) ? items.filter((i) => i.conversationId && i.conversationId === item.conversationId).map((i) => i.id) : [];
      const mark = () => void act(ids.length ? ids : [item.id], { op: "mark_read" }, "");
      if (prefs.reading.markRead === "on_open") mark();
      else if (prefs.reading.markRead === "on_change") readOnLeave.current = { mailboxId, ids: ids.length ? ids : [item.id] };
      else { openTimerIds.current = ids.length ? ids : [item.id]; openTimer.current = setTimeout(mark, prefs.reading.markReadDelaySeconds * 1000); }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefs, mailboxId, folders, items, act, activeQuery, searchHighlight, activeTab, canWrite, canSend, view, sort]);

  // ---------------------------------------------------------------- compose
  const composeSeq = useRef(0);
  /** fromMailbox: another mailbox to write from (Contacts → Compose while viewing one I can't send from). */
  const openCompose = useCallback((init: Omit<ComposeInit, "key">, fromMailbox?: string) => {
    const mb = fromMailbox ?? mailboxId;
    if (!mb) return;
    const key = `compose-${Date.now()}-${++composeSeq.current}`; // two opened in the same millisecond must not share a tab
    // The draft stays with the mailbox it was started in, even if the person switches mailbox meanwhile.
    setTabs((t) => [...t, { id: key, kind: "compose", init: { ...init, key }, title: init.subject || tr("New message"), mailboxId: mb }]);
    setActiveTab(key);
  }, [mailboxId]);
  /**
   * A compose tab's title follows its subject. One function per tab, kept for the tab's life: the composer
   * calls it from an effect that depends on it, and the tab list only changes when a title really does.
   */
  const [titleSetters] = useState(() => new Map<string, (title: string) => void>());
  const composeTitleSetter = useCallback((id: string) => {
    let set = titleSetters.get(id);
    if (!set) {
      set = (title: string) => setTabs((list) => {
        if (!list.some((x) => x.id === id && x.kind === "compose" && x.title !== title)) return list;
        return list.map((x) => (x.id === id && x.kind === "compose" ? { ...x, title } : x));
      });
      titleSetters.set(id, set);
    }
    return set;
  }, [titleSetters]);
  /**
   * What each compose tab last saved as a draft (its id and contents). Should the composer be mounted again, it
   * starts from this instead of the tab's original contents, so it carries on with the same draft. Kept outside
   * React state: saving mustn't re-render the app.
   */
  const [composeSaved] = useState(() => new Map<string, ComposeInit>());
  const [composeSavers] = useState(() => new Map<string, (init: ComposeInit) => void>());
  const composeSavedSetter = useCallback((id: string) => {
    let set = composeSavers.get(id);
    if (!set) { set = (init: ComposeInit) => { composeSaved.set(id, init); }; composeSavers.set(id, set); }
    return set;
  }, [composeSaved, composeSavers]);
  const newMessage = useCallback(() => { if (mailbox && canSend) openCompose({ from: mailbox.address }); }, [mailbox, canSend, openCompose]);
  /** Replies being prepared (r pressed twice, a double click): one composer each, not two. */
  const preparing = useRef(new Set<string>());
  /** Resolves true once the composer is open with the reply (the quick reply forgets its text only then). */
  const reply = useCallback(async (messageId: string, mode: "reply" | "reply_all" | "forward", text?: string): Promise<boolean> => {
    if (!mailboxId || !canSend) return false; // a reply from a mailbox I can't send from could never be saved or sent
    const k = `${mailboxId}:${messageId}:${mode}`;
    if (preparing.current.has(k)) return false;
    preparing.current.add(k);
    try {
      const r = await api<Prefill & { inReplyToMessageId?: string }>(`mailboxes/${mailboxId}/prepare/${messageId}?mode=${mode}`);
      // A suggested reply (AI) goes in above the quoted message.
      const start = text ? `<div>${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>")}</div>` : "";
      openCompose({ ...r, html: start + (r.html ?? ""), replyMode: mode, attachments: r.forwardAttachments });
      return true;
    } catch (e) { toast({ text: errText(e), kind: "error" }); return false; }
    finally { preparing.current.delete(k); }
  }, [mailboxId, canSend, openCompose, toast]);
  /** Each message goes along as an .eml attachment, headers and attachments intact. */
  const forwardAsAttachment = useCallback(async (ids: string[]) => {
    if (!mailboxId || !ids.length || !canSend) return;
    try {
      const r = await api<Prefill>(`mailboxes/${mailboxId}/prepare/forward-as-attachment`, { body: { ids } });
      openCompose({ ...r, replyMode: "forward", attachments: r.forwardAttachments });
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  }, [mailboxId, canSend, openCompose, toast]);
  async function editDraft(id: string) {
    if (!mailboxId) return;
    try { openDraft(await api<MessageDetail>(`mailboxes/${mailboxId}/messages/${id}`)); }
    catch (e) { toast({ text: tr("Couldn't open the draft: {error}", { error: errText(e) }), kind: "error" }); }
  }
  function openDraft(m: MessageDetail) {
    const fmt = formatAddressList;
    const isTemplate = templateFolderIds(folders).has(m.folderId);
    if (isTemplate) { void startFromTemplate(m.id); return; }
    openCompose({
      draftId: isTemplate ? undefined : m.id, from: m.fromAddress ?? mailbox!.address, to: fmt(m.toList), cc: fmt(m.ccList), bcc: fmt(m.bccList), subject: m.subject,
      html: m.htmlBody ?? m.textBody ?? "", plainText: !m.htmlBody && Boolean(m.textBody),
      attachments: m.attachments.map((a) => ({ id: a.id, filename: a.filename, sizeBytes: a.sizeBytes, contentId: a.contentId, isInline: a.isInline })),
    });
  }
  /** A new message from a template, with its own copies of the template's attachments. */
  async function startFromTemplate(templateId: string) {
    try {
      const t = await api<{ subject: string; html: string | null; text: string | null; plainText: boolean; from: string | null; to: { name?: string; address: string }[]; cc: { name?: string; address: string }[]; bcc: { name?: string; address: string }[];
        attachments: { id: string; filename: string; sizeBytes: number; contentId: string | null; isInline: boolean }[] }>(`mailboxes/${mailboxId}/templates/${templateId}/use`, { method: "POST" });
      const fmt = formatAddressList;
      openCompose({ from: t.from ?? mailbox!.address, to: fmt(t.to), cc: fmt(t.cc), bcc: fmt(t.bcc), subject: t.subject, html: t.html ?? t.text ?? "", plainText: t.plainText, attachments: t.attachments });
    } catch (e) { toast({ text: e instanceof ApiError ? errText(e) : tr("Could not open the template"), kind: "error" }); }
  }
  /** "New mail from a template": list the templates (Templates folder and its categories) to pick one. */
  async function openTemplatePicker() {
    if (!mailboxId) return;
    setTplPicker("loading");
    try {
      const ids = templateFolderIds(folders);
      const list = folders.filter((f) => ids.has(f.id)).sort((a, b) => Number(a.kind !== "templates") - Number(b.kind !== "templates") || a.name.localeCompare(b.name));
      const out: { id: string; subject: string; snippet: string; category: string }[] = [];
      for (const f of list) {
        const r = await api<{ items: { id: string; subject: string; snippet: string }[] }>(`mailboxes/${mailboxId}/messages?folderId=${f.id}&conversation=false&limit=100`);
        out.push(...r.items.map((i) => ({ id: i.id, subject: i.subject, snippet: i.snippet, category: f.kind === "templates" ? "" : f.name })));
      }
      setTplPicker(out);
    } catch (e) { setTplPicker(null); toast({ text: tr("Couldn't load templates: {error}", { error: errText(e) }), kind: "error" }); }
  }
  const closeTab = (id: string) => {
    titleSetters.delete(id);
    composeSavers.delete(id);
    composeSaved.delete(id);
    setTabs((t) => t.filter((x) => x.id !== id));
    setActiveTab((cur) => (cur === id ? "mail" : cur));
  };
  const openItemRef = useRef(openItem);
  openItemRef.current = openItem;

  // ---------------------------------------------------------------- address bar (see readUrl / buildUrl)
  // A message named in the address: opened once its mailbox and view are showing.
  useEffect(() => {
    if (!pendingMsg || !mailboxId || !view || !prefs) return;
    let cancelled = false;
    api<MessageDetail>(`mailboxes/${mailboxId}/messages/${pendingMsg}`).then((m) => {
      if (cancelled) return;
      setPendingMsg(null);
      openItemRef.current({ ...m, threadCount: 1, tagIds: m.tagIds ?? [] } as ListItem);
    }, (e: unknown) => {
      if (cancelled) return;
      setPendingMsg(null);
      toast({ text: tr("Couldn't open the message: {error}", { error: errText(e) }), kind: "error" });
    });
    return () => { cancelled = true; };
  }, [pendingMsg, mailboxId, view, prefs, toast]);
  // Keep the address in step: a new history entry when the place changes (app, mailbox, view, search,
  // opening or closing a message), the current one replaced when moving between messages.
  const lastUrlState = useRef<UrlState | null>(null);
  useEffect(() => {
    if (!mailboxId || !view || pendingMsg) return;
    const settings = app === "mail" && activeTab === "settings" ? settingsSection : null;
    const share = app === "mail" && !activeQuery ? activeShare : null;
    const st: UrlState = { app, mb: mailboxId, view, q: activeQuery, msg: open?.id ?? null, settings, share };
    const url = buildUrl(st);
    const prev = lastUrlState.current;
    lastUrlState.current = st;
    if (url === window.location.pathname + window.location.search) return;
    // Opening or closing Settings and moving between its sections are places too (Back returns to them), and so are shared folders.
    const push = prev !== null && (prev.app !== st.app || prev.mb !== st.mb || encodeView(prev.view) !== encodeView(st.view) || prev.q !== st.q || Boolean(prev.msg) !== Boolean(st.msg) || prev.settings !== st.settings || prev.share !== st.share);
    if (push) pushPlace(url); else replacePlace(url);
  }, [app, mailboxId, view, activeQuery, open?.id, pendingMsg, activeTab, settingsSection, activeShare]);
  // Back / Forward: move within the app instead of leaving it.
  const live = useRef({ mailboxId, view, activeQuery, openId: open?.id ?? null, folders, mailboxes: me?.mailboxes ?? [], switchMailbox, share: activeShare });
  live.current = { mailboxId, view, activeQuery, openId: open?.id ?? null, folders, mailboxes: me?.mailboxes ?? [], switchMailbox, share: activeShare };
  useEffect(() => {
    // Set while the browser is being stepped back to the entry still shown (a move the person declined): that
    // step's own popstate is not a move.
    let swallow = false;
    const onPop = (e: PopStateEvent) => {
      if (swallow) { swallow = false; notePop(e.state); return; }
      // Which way the browser moved, and how far (an entry without a position counts as one step back).
      const to = historyIndexOf(e.state), from = currentHistoryIndex();
      const delta = to !== from ? to - from : -1;
      notePop(e.state);
      const u = readUrl();
      const cur = live.current;
      const before = lastUrlState.current;
      // Declined (unsaved edits kept): the browser goes back to the entry still shown, so the address and what is on
      // screen agree and no entry is lost (Back then Forward both still lead where they did).
      const keep = () => { if (before) lastUrlState.current = before; swallow = true; window.history.go(-delta); };
      // Back out of an app with unsaved edits: ask first.
      if (u.app !== appRef.current && appRef.current !== "mail" && hasUnsavedWork("mail")) {
        void askConfirm(tr("You have unsaved changes. Close without saving them?"), { title: "Discard changes?", ok: "Discard changes", danger: true }).then((yes) => { if (yes) route(u, cur, keep); else keep(); });
        return;
      }
      route(u, cur, keep);
    };
    const route = (u: UrlState, cur: typeof live.current, keep: () => void) => {
      if (u.mb && u.mb !== cur.mailboxId && cur.mailboxes.some((m) => m.id === u.mb)) {
        // Another mailbox: applied once switched. Should the person keep their unsaved Settings instead, the browser
        // goes back to what is shown, so the two never disagree.
        cur.switchMailbox(u.mb, () => { pendingView.current = u.view; applyPop(u, { ...cur, activeQuery: "", openId: null, share: null }); }, keep);
        return;
      }
      applyPop(u, cur);
    };
    const applyPop = (u: UrlState, cur: typeof live.current) => {
      lastUrlState.current = { app: u.app, mb: u.mb ?? cur.mailboxId, view: u.view ?? cur.view, q: u.q, msg: u.msg, settings: u.settings, share: u.share };
      setApp(u.app);
      if (u.mb && u.mb !== cur.mailboxId) {
        // Switched above (the view comes with the new mailbox's folders).
      } else if (u.view && encodeView(u.view) !== encodeView(cur.view) && (u.view.kind !== "folder" || cur.folders.some((f) => f.id === (u.view as { folderId: string }).folderId))) {
        setActiveShare(null);
        setView(u.view);
      }
      if (u.q !== cur.activeQuery) {
        setQuery(u.q);
        setActiveQuery(u.q);
        if (!u.q) { setTabs((t) => t.filter((x) => x.id !== "search")); setActiveTab("mail"); }
      }
      if (u.msg !== cur.openId) {
        if (u.msg) setPendingMsg(u.msg);
        else { setOpen(null); setActiveTab((t) => (t.startsWith("msg-") ? (u.q ? "search" : "mail") : t)); }
      }
      // A folder shared with me (after the view, which closes it).
      if (u.share) { if (u.share !== cur.share) setShareQuery(""); setActiveShare(u.share); setActiveTab((t) => (t === "settings" || t.startsWith("msg-") ? "mail" : t)); }
      else if (cur.share) setActiveShare(null);
      // Settings and its section (last, so it wins over the tab choices above).
      if (u.settings) {
        setSettingsSection(u.settings);
        setTabs((t) => (t.some((x) => x.kind === "settings") ? t : [...t, { id: "settings", kind: "settings" }]));
        setActiveTab("settings");
      } else setActiveTab((t) => (t === "settings" ? "mail" : t));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // ---------------------------------------------------------------- keyboard shortcuts
  // The handler is renewed after every render (it reads the current state); the listener is added once, not again on
  // every change of state. pendingG: "g" was pressed and the next key names a folder (kept across renders).
  const onKeyRef = useRef<(e: KeyboardEvent) => void>(() => undefined);
  const pendingGRef = useRef(false);
  useEffect(() => {
    if (!prefs?.general.keyboardShortcuts) return;
    const k = (e: KeyboardEvent) => onKeyRef.current(e);
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [prefs?.general.keyboardShortcuts]);
  useEffect(() => {
    onKeyRef.current = (e: KeyboardEvent) => {
      const pendingG = pendingGRef.current;
      const t = e.target as HTMLElement;
      // A message's tick box in the list keeps the focus after a click (Chrome): "tick, press Delete" still works.
      const listCheck = t instanceof HTMLInputElement && t.type === "checkbox" && t.closest(".list") !== null;
      if (t.isContentEditable || (["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) && !listCheck)) return;
      if (app !== "mail" || (activeTab !== "mail" && activeTab !== "search" && !activeTab.startsWith("msg-"))) return;
      // A dialog or a dropdown menu has the keyboard (and its own Esc).
      if (e.defaultPrevented || isModalOpen() || document.querySelector(".menu[role='menu']")) return;
      // The phone's folder drawer covers the list: nothing may act on messages behind it.
      if (isMobile && paneOpen) return;
      // A folder shared with me is shown instead of my list: the message shortcuts would act on my own, hidden,
      // messages. Only writing a new message, search, the shortcut list and "g" (going to a folder of mine) work there.
      if (activeShare && activeTab === "mail" && !pendingG && !["c", "n", "/", "?", "g"].includes(e.key)) return;
      const idx = open ? items.findIndex((i) => i.id === open.id) : -1;
      const target = selected.size ? [...selected] : open ? [open.id] : [];
      const box = me?.mailboxes.find((m) => m.id === mailboxId);
      const readOnly = !mailboxCan(box?.permission, "write");
      // In Trash and Spam, # / Delete delete permanently (as the reader's "Delete permanently (#)" says), after the same question.
      const hereKind = !activeQuery && view?.kind === "folder" ? folders.find((f) => f.id === view.folderId)?.kind : undefined;
      const deletesForever = hereKind === "trash" || hereKind === "spam";
      if (pendingG) {
        pendingGRef.current = false;
        const kind = { i: "inbox", s: "sent", d: "drafts", t: "trash" }[e.key];
        if (kind) { const f = folders.find((x) => x.kind === kind); if (f) goViewRef.current({ kind: "folder", folderId: f.id }); return; }
        if (e.key === "u") { goViewRef.current({ kind: "unread" }); return; }
        // Any other key after "g" in a shared folder is still not for my hidden messages.
        if (activeShare && activeTab === "mail" && !["c", "n", "/", "?", "g"].includes(e.key)) return;
      }
      if (readOnly && ["#", "Delete", "e", "!", "s", "U", "I"].includes(e.key)) return;
      if ((e.ctrlKey || e.metaKey) && e.key === "z") { e.preventDefault(); lastUndo.current?.(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key === "/") { e.preventDefault(); setScope("all"); document.getElementById("rm-search")?.focus(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      switch (e.key) {
        case "c": case "n": if (canSend) { e.preventDefault(); newMessage(); } break;
        case "/": e.preventDefault(); document.getElementById("rm-search")?.focus(); break;
        // Only j / k here: the arrow keys scroll the reader, and move within the message list when it has focus.
        case "j": if (items[idx + 1]) { setSelected(new Set([items[idx + 1]!.id])); openItem(items[idx + 1]!); } break;
        case "k": if (idx > 0) { setSelected(new Set([items[idx - 1]!.id])); openItem(items[idx - 1]!); } break;
        // With text in the reader's quick reply, that text goes to the composer (one reply, not a second, empty one).
        case "r": if (open && canSend && !handOffToQuickReply("reply")) void reply(open.id, "reply"); break;
        case "a": if (open && canSend && !handOffToQuickReply("reply_all")) void reply(open.id, "reply_all"); break;
        case "f": if (open && canSend) void reply(open.id, "forward"); break;
        case "#": case "Delete":
          // Only from the list, the reader or nowhere in particular: Delete on a tab, a folder's "…" or the
          // pane resizer means that control, not the open message.
          if (t !== document.body && !t.closest(".list, .listtools, .reader")) break;
          if (deletesForever) void deleteForever(target); else void act(target, { op: "trash" }, tr("Moved to Trash")); break;
        case "e": void act(target, { op: "archive" }, tr("Archived")); break;
        case "!": void act(target, { op: "spam" }, tr("Marked as spam; sender blocked")); break;
        case "U": void act(target, { op: "mark_unread" }, tr("Marked as unread")); break;
        case "I": void act(target, { op: "mark_read" }, tr("Marked as read")); break;
        case "s": void act(target, { op: "flag", flag: "followup" }, tr("Flagged for follow-up")); break;
        case "Escape":
          // Like the reader's Close: in a message tab the tab closes too.
          if (activeTab.startsWith("msg-")) { setTabs((ts) => ts.filter((x) => x.id !== activeTab)); setActiveTab(activeQuery ? "search" : "mail"); }
          setOpen(null); setSelected(new Set()); break;
        case "g": pendingGRef.current = true; break;
        case "?": setShortcutsHelp(true); break;
      }
    };
  });

  // Narrow screens: Esc closes the folder drawer (before anything else handles Esc), unless a dialog or a
  // menu (a folder's "…") is open: that closes first.
  useEffect(() => {
    if (!isMobile || !paneOpen || app !== "mail") return;
    const k = (e: KeyboardEvent) => { if (e.key === "Escape" && !isModalOpen() && !document.querySelector(".menu[role='menu']")) { e.stopPropagation(); setPaneOpen(false); } };
    window.addEventListener("keydown", k, true);
    return () => window.removeEventListener("keydown", k, true);
  }, [isMobile, paneOpen, app]);

  // ---------------------------------------------------------------- folder tree
  const templateIdsMemo = useMemo(() => templateFolderIds(folders), [folders]);
  const tree = useMemo(() => {
    const byParent = new Map<string | null, Folder[]>();
    for (const f of folders) byParent.set(f.parentId, [...(byParent.get(f.parentId) ?? []), f]);
    const out: { f: Folder; depth: number }[] = [];
    const walk = (parent: string | null, depth: number) => {
      // System folders first (their fixed order), then custom folders by manual order, then name.
      const children = (byParent.get(parent) ?? []).sort((a, b) => (Number(a.kind === "custom") - Number(b.kind === "custom")) || a.position - b.position || a.name.localeCompare(b.name));
      for (const f of children) { out.push({ f, depth }); walk(f.id, depth + 1); }
    };
    walk(null, 0);
    return out;
  }, [folders]);

  /* eslint-disable react-hooks/immutability -- these run the handlers declared further down, only from events after render */
  // Handlers for the message list and the reader that keep their identity across renders (both are memoized, so
  // typing in the search box or other shell changes don't redraw them). Each runs the latest version of the code
  // below; they're only called from events, after it has rendered.
  const listLoadMore = useStable(() => void loadList(true));
  const listSelect = useStable((s: Set<string>) => setSelected(s));
  const listOpen = useStable((item: ListItem) => openItem(item));
  const listContextMenu = useStable((e: React.MouseEvent, item: ListItem) => listMenu(e, item));
  const listQuickAction = useStable((item: ListItem, op: "trash" | "archive" | "delete_forever") => { if (op === "delete_forever") void deleteForever([item.id]); else void act([item.id], { op }, tr(op === "trash" ? "Moved to Trash" : "Archived")); });
  const listToggleFlag = useStable((item: ListItem, e: React.MouseEvent) => !canOrganize ? undefined : item.flag === "none" ? menu.open(e, [
    { label: tr("Important"), onClick: () => void act([item.id], { op: "flag", flag: "important" }, "") },
    { label: tr("Info"), onClick: () => void act([item.id], { op: "flag", flag: "info" }, "") },
    { label: tr("Follow-up"), onClick: () => void act([item.id], { op: "flag", flag: "followup" }, "") },
  ]) : void act([item.id], { op: "flag", flag: "none" }, ""));
  const readerAction = useStable((ids: string[], a: Action, l: string) => void act(ids, a, l));
  const readerReply = useStable((id: string, mode: "reply" | "reply_all" | "forward", text?: string) => reply(id, mode, text));
  const readerForwardAttached = useStable((ids: string[]) => void forwardAsAttachment(ids));
  const readerEditDraft = useStable((m: MessageDetail) => openDraft(m));
  const readerCloseOpen = useStable(() => setOpen(null));
  const readerCloseTab = useStable(() => { const tab = tabs.find((x) => x.id === activeTab && x.kind === "message"); if (tab?.kind === "message") closeMessageTab(tab); });
  const readerSearch = useStable((q: string) => runSearch(q));
  const readerComposeTo = useStable((to: string) => { if (mailbox) openCompose({ from: mailbox.address, to }); });
  /* eslint-enable react-hooks/immutability */
  const contactActions = useMemo(() => ({ compose: canSend ? readerComposeTo : undefined, search: readerSearch, chat: true }), [canSend, readerComposeTo, readerSearch]);
  const ownAddresses = useMemo(() => (mailbox ? [mailbox.address, ...(mailbox.aliases ?? []), ...(mailbox.domainAliasAddresses ?? [])] : []), [mailbox]);
  const tabHighlight = tabs.find((x) => x.id === activeTab && x.kind === "message") as Extract<Tab, { kind: "message" }> | undefined;
  const tabHl = useMemo(() => matchers(tabHighlight?.highlight), [tabHighlight?.highlight]);

  if (!me && bootError) return (
    <div className="auth-wrap">
      <div className="auth-card" role="alert">
        <h1>{tr("Couldn't open your mailbox")}</h1>
        <p className="muted" style={{ margin: 0 }}>{bootError}</p>
        <div className="row"><button className="btn btn-primary" onClick={() => setBootTick((n) => n + 1)}>{tr("Retry")}</button></div>
      </div>
    </div>
  );
  if (!me || !prefs || !mailbox) return me && !mailbox ? <div className="empty">{tr("No mailbox is assigned to your account.")}</div> : <div style={{ display: "grid", height: "100vh" }}><LoadingMail text={tr("Opening your mailbox…")} /></div>;

  const currentFolder = view?.kind === "folder" ? folders.find((f) => f.id === view.folderId) : undefined;
  const savedHere = activeQuery ? savedSearches.find((x) => x.query === activeQuery) : undefined;
  const title = savedHere ? savedHere.name : activeQuery ? tr("Search: {query}", { query: activeQuery }) : (currentFolder ? folderLabel(currentFolder) : undefined)
    ?? (view?.kind === "assigned" ? tr({ me: "Assigned to me", none: "Unassigned", open: "Not handled yet" }[view.who])
      : view?.kind === "tag" ? tr("Tag: {name}", { name: tags.find((t) => t.id === view.tagId)?.name ?? "" }) : tr({ unread: "Unread", flagged: "Flagged", archived: "Archived", attachments: "With attachments", all: "All messages", newsletters: "Newsletters", notifications: "Notifications", files: "Attachments", important: "Important mail" }[view?.kind as string] ?? ""));
  const shownViews = VIEWS.filter(([v]) => smartViewOn(prefs, v.kind));
  const browsingFiles = activeTab === "mail" && !activeShare && !activeQuery && view?.kind === "files";
  const goView = (v: View, nextSort: Sort = "date_desc") => { setActiveShare(null); setActiveQuery(""); setQuery(""); setSort(nextSort); setView(v); setActiveTab("mail"); if (isMobile) setPaneOpen(false); };
  goViewRef.current = goView;
  const isView =(v: View) => !activeShare && !activeQuery && JSON.stringify(v) === JSON.stringify(view);
  const runSearch = (q: string) => { setQuery(q); setActiveQuery(q); setActiveTab("mail"); if (isMobile) setPaneOpen(false); };
  // While typing, recent searches containing the text; an empty box shows them all.
  const typed = query.trim().toLowerCase();
  const shownHistory = history.filter((h) => !typed || (h.toLowerCase().includes(typed) && h !== query.trim()));
  const pickHistory = (h: string) => { setHistOpen(false); setHistIdx(-1); switchApp("mail", () => runSearch(h)); (document.getElementById("rm-search") as HTMLInputElement | null)?.blur(); };
  const suggestions = scope === "mail" ? mailSuggestions(query, typedAddress) : [];
  // One keyboard list for the dropdown: suggestions for what was typed, then recent searches.
  const dropItems: { key: string; run: () => void }[] = [
    ...suggestions.map((sg) => ({ key: `s:${sg.query}`, run: () => pickHistory(sg.query) })),
    ...(scope === "mail" ? shownHistory.map((h) => ({ key: `h:${h}`, run: () => pickHistory(h) })) : []),
  ];
  /** Runs a search where the scope says: the mail list, attachment names, or the results panel. */
  const submitSearch = (raw: string) => {
    const q = raw.trim();
    setHistOpen(false); setHistIdx(-1); setScopeOpen(false);
    // Mail and attachment searches show in Mail: from another app they go there (asking first about unsaved
    // edits), and nothing changes if the person stays.
    if (scope === "mail") { switchApp("mail", () => { setResults(null); setActiveQuery(q); setActiveTab("mail"); }); return; }
    if (!q) return;
    if (scope === "attachments") { switchApp("mail", () => { setResults(null); runSearch(/^-?[a-z]+:/i.test(q) ? q : `filename:${/\s/.test(q) ? `"${q.replace(/"/g, "")}"` : q}`); }); return; }
    setResults({ scope, query: q });
  };
  const resultActions: ResultActions = {
    mailboxId: mailbox.id,
    // The results stay open if the person chooses to keep their unsaved edits.
    openMail: (id) => { switchApp("mail", () => { setResults(null); setActiveTab("mail"); setPendingMsg(id); }); },
    openApp: (a, itemId) => { switchApp(a, () => { setResults(null); setAppItem(itemId ?? null); }); },
    openEvent: (id) => { switchApp("calendar", () => { setResults(null); setCalendarEvent(id); }); },
    openStream: (g) => { switchApp("streams", () => { setResults(null); setStreamFocus(g); }); },
  };
  const canOrganize = canWrite;
  const saveSearch = (q: string) => setPrompt({ title: tr("Save this search"), label: tr("Name for “{query}”", { query: q.length > 60 ? `${q.slice(0, 57)}…` : q }), initial: q.slice(0, 60), onSubmit: async (name) => {
    await api(`mailboxes/${mailbox.id}/saved-searches`, { body: { name, query: q } });
    await loadFolders();
    toast({ text: tr("Saved “{name}”", { name: name.trim() }) });
  } });
  const savedSearchMenu = (x: SavedSearch): MenuItem[] => [
    { label: tr("Run search"), onClick: () => runSearch(x.query) },
    ...(canOrganize ? [
      { label: tr("Rename…"), onClick: () => setPrompt({ title: tr("Rename saved search"), label: tr("Name"), initial: x.name, onSubmit: async (name: string) => { await api(`mailboxes/${mailbox.id}/saved-searches/${x.id}`, { method: "PATCH", body: { name } }); await loadFolders(); } }) },
      { label: tr("Edit search…"), onClick: () => setPrompt({ title: tr("Edit “{name}”", { name: x.name }), label: tr("Search (as in the search box, e.g. from:anna has:attachment)"), initial: x.query, onSubmit: async (query: string) => {
        await api(`mailboxes/${mailbox.id}/saved-searches/${x.id}`, { method: "PATCH", body: { query } });
        await loadFolders();
        if (activeQuery === x.query) runSearch(query.trim());
      } }) },
      { label: tr("Delete saved search"), danger: true, onClick: () => void askConfirm(tr("Delete the saved search \"{name}\"? No messages are deleted.", { name: x.name }), { title: "Delete saved search", ok: "Delete", danger: true }).then((yes) => { if (yes) return api(`mailboxes/${mailbox.id}/saved-searches/${x.id}`, { method: "DELETE" }).then(loadFolders); }).catch(toastError) },
    ] : []),
  ];
  const sel = [...selected];
  const totalUnread = folders.filter((f) => ["inbox", "custom", "snoozed"].includes(f.kind)).reduce((n, f) => n + f.unread, 0);

  /** Custom sibling folders in display order. */
  const siblingsOf = (f: Folder) => tree.filter((t) => t.f.kind === "custom" && t.f.parentId === f.parentId).map((t) => t.f);
  async function moveFolder(f: Folder, delta: number) {
    const list = siblingsOf(f);
    const i = list.indexOf(f), j = i + delta;
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j]!, list[i]!];
    try {
      await api(`mailboxes/${mailboxId}/folders/reorder`, { body: { ids: list.map((x) => x.id) } });
      await loadFolders();
    } catch (e) { toastError(e); }
  }
  /**
   * Mark a whole folder read. The server can't undo it yet, so a folder with many unread messages asks first;
   * if the server sends undo data (as the message actions do), the toast offers Undo.
   */
  const markAllRead = async (f: Folder) => {
    if (f.unread >= 10 && !(await askConfirm(tr("Mark all {n} unread messages in {name} as read?", { n: f.unread, name: folderLabel(f) }), { title: tr("Mark all as read"), ok: tr("Mark all as read") }))) return;
    try {
      const r = await api<{ undo?: Action & { ids: string[] } }>(`mailboxes/${mailboxId}/folders/${f.id}/mark-read`, { method: "POST" });
      refresh();
      const u = r?.undo;
      const undo = u?.ids.length ? () => {
        const { ids: uids, ...ua } = u;
        lastUndo.current = null;
        void api(`mailboxes/${mailboxId}/messages/actions`, { body: { ids: uids, action: ua } }).then(() => { toast({ text: tr("Action undone") }); refreshRef.current(); }, (e: unknown) => toast({ text: tr("Couldn't undo: {error}", { error: errText(e) }), kind: "error" }));
      } : null;
      if (undo) lastUndo.current = undo;
      toast({ text: tr("Marked as read"), action: undo ? { label: tr("Undo"), run: undo } : undefined });
    } catch (e) { toastError(e); }
  };
  const tagMenu = (t: Tag): MenuItem[] => [
    { label: tr("Rename…"), onClick: () => setPrompt({ title: tr("Rename tag"), label: tr("Tag name"), initial: t.name, onSubmit: async (name) => { await api(`mailboxes/${mailbox.id}/tags/${t.id}`, { method: "PATCH", body: { name } }); await loadFolders(); } }) },
    { label: tr("Change colour…"), onClick: () => setTagColour({ id: t.id, name: t.name, color: t.color, mailboxId: mailbox.id }) },
    { label: tr("Delete tag (messages are kept)"), danger: true, onClick: () => void askConfirm(tr("Delete tag \"{name}\"? Messages are kept.", { name: t.name }), { title: "Delete tag", ok: "Delete tag", danger: true }).then((yes) => { if (yes) return api(`mailboxes/${mailbox.id}/tags/${t.id}`, { method: "DELETE" }).then(refresh); }).catch(toastError) },
  ];
  const folderMenu = (f: Folder): MenuItem[] => [
    ...(canOrganize ? [{ label: tr("New subfolder…"), onClick: () => setPrompt({ title: tr("New subfolder"), label: tr("Inside \"{name}\"", { name: folderLabel(f) }), onSubmit: async (name) => { await api(`mailboxes/${mailboxId}/folders`, { body: { name, parentId: f.id } }); await loadFolders(); } }) }] : []),
    ...(canOrganize ? [{ label: tr("Mark all as read"), disabled: f.unread === 0, onClick: () => void markAllRead(f) }] : []),
    ...(f.kind === "custom" && canOrganize ? [
      { label: tr("Rename…"), onClick: () => setPrompt({ title: tr("Rename folder"), label: tr("Folder name"), initial: f.name, onSubmit: async (name: string) => { await api(`mailboxes/${mailboxId}/folders/${f.id}`, { method: "PATCH", body: { name } }); await loadFolders(); } }) },
      { label: tr("Move up"), disabled: siblingsOf(f).indexOf(f) <= 0, onClick: () => void moveFolder(f, -1) },
      { label: tr("Move down"), disabled: siblingsOf(f).indexOf(f) === siblingsOf(f).length - 1, onClick: () => void moveFolder(f, 1) },
      { label: tr("Colour…"), onClick: () => setFolderColor(f) },
      { label: tr("Move to top level"), disabled: !f.parentId, onClick: () => void api(`mailboxes/${mailboxId}/folders/${f.id}`, { method: "PATCH", body: { parentId: null } }).then(() => loadFolders()).catch(toastError) },
      { label: tr("Delete folder"), danger: true, onClick: () => void askConfirm(tr("Delete \"{name}\" and its subfolders? Messages will be moved to Trash.", { name: f.name }), { title: tr("Delete folder"), ok: tr("Delete folder"), danger: true }).then((yes) => {
        if (yes) return api(`mailboxes/${mailboxId}/folders/${f.id}`, { method: "DELETE" }).then(() => {
          // The folder shown is the one deleted or inside it: back to the Inbox.
          let shown = currentFolder;
          while (shown && shown.id !== f.id) shown = folders.find((x) => x.id === shown!.parentId);
          const inbox = folders.find((x) => x.kind === "inbox");
          if (shown && !activeShare && !activeQuery && inbox) goView({ kind: "folder", folderId: inbox.id });
          refresh();
        });
      }).catch(toastError) },
    ] : []),
    ...(mailbox?.permission === "owner" && ["inbox", "sent", "archive", "custom"].includes(f.kind) && !templateIdsMemo.has(f.id)
      ? [{ label: tr(mySharedIds.has(f.id) ? "Sharing…" : "Share folder…"), onClick: () => setShareDialog(f) }] : []),
    ...((f.kind === "trash" || f.kind === "spam") && canOrganize ? [{ label: tr("Empty {name}", { name: folderLabel(f) }), danger: true, onClick: () => void askConfirm(tr("Permanently delete all messages in {name}? This can't be undone.", { name: folderLabel(f) }), { title: tr("Empty {name}", { name: folderLabel(f) }), ok: tr("Empty {name}", { name: folderLabel(f) }), danger: true }).then((yes) => {
      if (yes) return api(`mailboxes/${mailboxId}/folders/${f.id}/empty`, { method: "POST" }).then(() => { toast({ text: tr("{name} emptied", { name: folderLabel(f) }) }); refresh(); });
    }).catch(toastError) }] : []),
  ];

  const dropProps = (key: string, onDrop: (ids: string[]) => void) => ({
    onDragOver: (e: React.DragEvent) => { if (e.dataTransfer.types.includes("application/x-relaymail-ids")) { e.preventDefault(); setDropTarget(key); } },
    onDragLeave: () => setDropTarget(null),
    onDrop: (e: React.DragEvent) => { e.preventDefault(); setDropTarget(null); const ids = JSON.parse(e.dataTransfer.getData("application/x-relaymail-ids") || "[]") as string[]; if (ids.length) onDrop(ids); },
  });

  // In Trash and Spam every Delete (keys, menus, buttons, the row's hover button) deletes forever, after asking.
  const deletesForeverHere = !activeQuery && (currentFolder?.kind === "trash" || currentFolder?.kind === "spam");
  const inTrashFolder = currentFolder?.kind === "trash", inSpamFolder = currentFolder?.kind === "spam";
  const listMenu = (e: React.MouseEvent, item: ListItem) => {
    const ids = selected.has(item.id) ? sel : [item.id];
    menu.open(e, [
      { label: tr("Open"), onClick: () => openItem(item) },
      ...(canSend ? [
        { label: tr("Reply"), onClick: () => void reply(item.id, "reply") },
        { label: tr("Reply all"), onClick: () => void reply(item.id, "reply_all") },
        { label: tr("Forward"), onClick: () => void reply(item.id, "forward") },
        { label: ids.length > 1 ? tr("Forward {n} as attachments", { n: ids.length }) : tr("Forward as attachment"), onClick: () => void forwardAsAttachment(ids) },
      ] : []),
      { divider: true, label: "" },
      ...(canOrganize ? [
        { label: tr(item.isRead ? "Mark as unread" : "Mark as read"), onClick: () => void act(ids, { op: item.isRead ? "mark_unread" : "mark_read" }, "") },
        // As in the bulk bar and the reader: Trash offers Restore, Spam offers Not spam (and no Mark as spam).
        ...(inTrashFolder ? [{ label: tr("Restore"), onClick: () => void act(ids, { op: "restore" }, tr("Restored")) }] : []),
        { label: tr("Archive"), onClick: () => void act(ids, { op: "archive" }, tr("Archived")) },
        deletesForeverHere ? { label: tr("Delete forever…"), danger: true, onClick: () => void deleteForever(ids) } : { label: tr("Delete"), onClick: () => void act(ids, { op: "trash" }, tr("Moved to Trash")) },
        inSpamFolder ? { label: tr("Not spam"), onClick: () => void act(ids, { op: "not_spam" }, tr("Moved to Inbox")) } : { label: tr("Mark as spam"), onClick: () => void act(ids, { op: "spam" }, tr("Marked as spam; sender blocked")) },
      ] : []),
      { divider: true, label: "" },
      { label: tr("List emails from this sender"), onClick: () => { if (item.fromAddress) { setQuery(`from:${item.fromAddress}`); setActiveQuery(`from:${item.fromAddress}`); } } },
      { label: tr("List emails with this subject"), onClick: () => { const s = `subject:"${item.subject.replace(/"/g, "")}"`; setQuery(s); setActiveQuery(s); } },
    ]);
  };

  const moveTargets = mailMoveTargets(folders);
  const bi = { size: 16, strokeWidth: 1.6 } as const;
  const selItems = items.filter((i) => selected.has(i.id));
  const allRead = selItems.length > 0 && selItems.every((i) => i.isRead);
  const allArchived = selItems.length > 0 && selItems.every((i) => i.isArchived);
  const bulkBar = sel.length > 0 && (
    <>
      {sel.length > 1 && <span className="sel-count">{tr("{n} selected", { n: sel.length })}</span>}
      {canOrganize && <>
        <button className="tb label" title={tr("Move to")} aria-label={tr("Move to")} onClick={(e) => menu.openAt(e.currentTarget, moveTargets.map((f) => ({ label: folderLabel(f), onClick: () => void act(sel, { op: "move", folderId: f.id }, tr("Moved to {name}", { name: folderLabel(f) })) })))}><FolderInput {...bi} />{tr("Move to")}</button>
        <button className="tb label" title={tr("Tag as")} aria-label={tr("Tag as")} onClick={(e) => menu.openAt(e.currentTarget, tags.length ? tags.map((t) => {
          const on = selItems.length > 0 && selItems.every((i) => i.tagIds.includes(t.id));
          return { label: t.name, checked: on, onClick: () => void act(sel, on ? { op: "tag_remove", tagId: t.id } : { op: "tag_add", tagId: t.id }, tr("Tags updated")) };
        }) : [{ label: tr("No tags yet — create one in the folder pane"), disabled: true }])}><TagIcon {...bi} />{tr("Tag as")}</button>
        <span className="tb-sep" />
        {deletesForeverHere
          ? <button className="tb label danger" onClick={() => void deleteForever(sel)} title={tr("Delete permanently (#)")} aria-label={tr("Delete forever")}><Trash2 {...bi} />{tr("Delete forever")}</button>
          : <button className="tb label" onClick={() => void act(sel, { op: "trash" }, tr("Moved to Trash"))} title={tr("Delete (#)")} aria-label={tr("Delete")}><Trash2 {...bi} />{tr("Delete")}</button>}
      </>}
      <button className="tb" title={tr("More actions")} aria-label={tr("More actions")} onClick={(e) => menu.openAt(e.currentTarget, [
        ...(canOrganize ? [
          inSpamFolder ? { label: tr("Not spam"), onClick: () => void act(sel, { op: "not_spam" }, tr("Moved to Inbox")) } : { label: tr("Mark as spam"), onClick: () => void act(sel, { op: "spam" }, tr("Marked as spam; sender blocked")) },
          allArchived ? { label: tr("Unarchive"), onClick: () => void act(sel, { op: "unarchive" }, tr("Unarchived")) } : { label: tr("Archive (e)"), onClick: () => void act(sel, { op: "archive" }, tr("Archived")) },
          ...(inTrashFolder ? [{ label: tr("Restore"), onClick: () => void act(sel, { op: "restore" }, tr("Restored")) }] : []),
          { label: tr("Snooze"), items: snoozeItems(sel) },
        ] as MenuItem[] : []),
        ...(canOrganize ? [allRead ? { label: tr("Mark as unread"), onClick: () => void act(sel, { op: "mark_unread" }, tr("Marked as unread")) } : { label: tr("Mark as read"), onClick: () => void act(sel, { op: "mark_read" }, tr("Marked as read")) }] : []),
        ...(canOrganize ? [{ label: tr("Flag as"), items: [
          { label: tr("Flag as important"), onClick: () => void act(sel, { op: "flag", flag: "important" }, tr("Flagged")) },
          { label: tr("Flag as info"), onClick: () => void act(sel, { op: "flag", flag: "info" }, tr("Flagged")) },
          { label: tr("Flag for follow-up"), onClick: () => void act(sel, { op: "flag", flag: "followup" }, tr("Flagged")) },
          { label: tr("Clear flag"), onClick: () => void act(sel, { op: "flag", flag: "none" }, tr("Flag cleared")) },
        ] }] : []),
        ...(canSend ? [{ label: sel.length > 1 ? tr("Forward {n} as attachments", { n: sel.length }) : tr("Forward as attachment"), onClick: () => void forwardAsAttachment(sel) }] : []),
        ...(currentFolder && canOrganize ? [{ divider: true, label: "" }, { label: tr("Mark all as read"), disabled: currentFolder.unread === 0, onClick: () => void markAllRead(currentFolder) }] : []),
      ])}><MoreVertical {...bi} /></button>
    </>
  );

  const messageTab = tabs.find((t) => t.id === activeTab && t.kind === "message") as Extract<Tab, { kind: "message" }> | undefined;
  const readerFor = (messageId: string, conversationId: string | null, onClose: () => void, highlight: ReturnType<typeof matchers> = null) => (
    // Keyed by message: a new message starts empty, so the toolbar can never act on the previous one while this one loads.
    <Reader key={messageId}
      mailboxId={mailbox.id} shared={mailbox.kind === "shared"} userId={userId ?? null} messageId={messageId} conversationId={conversationId} conversationMode={conversationView(prefs, view, activeQuery, sort)}
      folders={folders} tags={tags} prefs={prefs} reloadKey={reloadKey} onAction={readerAction}
      highlight={highlight} onReply={readerReply} ai={Boolean(me?.ai)} onForwardAsAttachment={readerForwardAttached} onEditDraft={readerEditDraft} openMenu={menu.openAt} onClose={onClose} snoozeItems={snoozeItems} readOnly={!canOrganize} noCompose={!canSend}
      contactActions={contactActions}
      ownAddresses={ownAddresses}
    />
  );
  /** A message tab closes the message too (the address loses ?msg=, shortcuts no longer act on it), back to the list it came from. */
  const closeMessageTab = (t: Extract<Tab, { kind: "message" }>) => {
    closeTab(t.id);
    if (activeTab === t.id) setActiveTab(activeQuery ? "search" : "mail");
    if (open?.id === t.messageId) setOpen(null);
  };
  // A draft closes like its Close button: saved first, and kept open if that fails.
  const closeTabOf = (t: Tab) => {
    if (t.kind === "compose") { setActiveTab(t.id); setCloseSignals((c) => ({ ...c, [t.id]: (c[t.id] ?? 0) + 1 })); return; }
    if (t.kind === "search") { closeSearch(); return; }
    if (t.kind === "message") { closeMessageTab(t); return; }
    if (t.kind === "settings" && settingsHaveUnsavedChanges()) {
      void askConfirm(tr("You have unsaved changes. Close without saving them?"), { title: "Discard changes?", ok: "Discard changes", danger: true }).then((yes) => { if (yes) closeTab(t.id); });
      return;
    }
    closeTab(t.id);
  };
  const openSettings = () => { if (!tabs.some((t) => t.kind === "settings")) setTabs((t) => [...t, { id: "settings", kind: "settings" }]); setActiveTab("settings"); };
  /** Settings at one section (the address follows: ?settings=folders). */
  const openSettingsAt = (section: string) => {
    if (isMobile) setPaneOpen(false); // like goView: the folder drawer closes on phones
    // An open Settings page moves through its own unsaved-changes question; otherwise it opens at that section.
    if (goToSettingsSection(section) === null) setSettingsSection(section);
    openSettings();
  };
  const initials = me.user.displayName.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "?";
  const paneCycle: Preferences["appearance"]["readingPane"][] = ["vertical", "horizontal", "off"];
  const densityCycle: Preferences["appearance"]["density"][] = ["classic", "compact", "super_compact"];
  const PaneIcon = prefs.appearance.readingPane === "vertical" ? PanelRight : prefs.appearance.readingPane === "horizontal" ? PanelBottom : Rows3;
  const unreadHere = currentFolder?.unread ?? 0;
  // Night mode toggle: works from what is actually shown (System follows the OS) and comes back to the
  // light theme the person had chosen (Light, White, Vintage or System) rather than plain Light.
  const theme = prefs.appearance.theme;
  const effectiveDark = theme === "dark" || (theme === "system" && osDark);
  const toggleNight = () => {
    if (!effectiveDark) {
      try { localStorage.setItem("rm.dayTheme", theme); } catch { /* storage unavailable */ }
      void updatePrefs({ appearance: { theme: "dark" } });
      return;
    }
    let back: string | null = null;
    try { back = localStorage.getItem("rm.dayTheme"); } catch { /* storage unavailable */ }
    const day = back === "light" || back === "white" || back === "vintage" || (back === "system" && !osDark) ? back : "light";
    void updatePrefs({ appearance: { theme: day } });
  };
  const ic = { size: 20, strokeWidth: 1.6 } as const;
  /** Before signing out or switching account: a message still being written or settings not saved yet would be lost, so ask first. */
  const leaveUnsaved = async () => {
    if (!hasUnsavedWork()) return true;
    const settings = settingsHaveUnsavedChanges();
    const go = await askConfirm(settings ? tr("You have unsaved changes (a message or settings). Leave anyway and lose them?") : tr("A message you're writing hasn't been saved yet. Leave anyway and lose it?"),
      { title: settings ? "Unsaved changes" : "Unsaved message", ok: "Leave anyway", danger: true });
    if (go) confirmLeave();
    return go;
  };

  return (
    <div className="ws">
      <div className={`ws-brand${paneOpen ? "" : " narrow"}`}>
        <button className="icon-btn" onClick={toggleDesktopPane} title={tr(paneOpen ? "Hide folder pane" : "Show folder pane")} aria-label={tr("Toggle folder pane")} aria-expanded={paneOpen}><Logo size={22} /></button>
        {/* "Bishnoi Mail", "Bishnoi Calendar"…; the collapsed header (as wide as the app rail) has room for the app's name only. */}
        {(paneOpen || app !== "mail") && <span className="ws-brand-title">{paneOpen && <span className="ws-brand-name">{BRAND_NAME}</span>}{tr(APPS.find((a) => a.key === app)!.label)}</span>}
        {paneOpen && !mini && me?.branding?.logoVersion && <img src={`/api/org/logo?v=${me.branding.logoVersion}`} alt={tr("Organization logo")} style={{ height: 24, maxWidth: 110, objectFit: "contain", marginLeft: "auto" }} />}
      </div>
      {/* Notices at the bottom: stacked in one place, above the phone's app bar; toasts sit above them (see globals.css). */}
      <div className="bottom-notices" ref={setNoticesEl}>
        {offline && !offlineHidden && (
          <div className="org-notice warning" role="status">
            <span style={{ flex: 1 }}>{tr("You're offline. You're seeing mail saved on this device; mail you send goes out when you're back online.")}</span>
            <button className="icon-btn sm" aria-label={tr("Dismiss")} title={tr("Dismiss")} onClick={() => setOfflineHidden(true)}><X size={15} /></button>
          </div>
        )}
        {me?.branding?.announcement && dismissedNotice !== me.branding.announcement.id && (
          <div className={`org-notice ${me.branding.announcement.level}`} role="status">
            <span style={{ flex: 1 }}>{me.branding.announcement.text}</span>
            <button className="icon-btn sm" aria-label={tr("Dismiss announcement")} onClick={() => { const id = me.branding!.announcement!.id; setDismissedNotice(id); try { localStorage.setItem("rm.announcement.dismissed", id); } catch { /* storage unavailable */ } }}><X size={15} /></button>
          </div>
        )}
      </div>
      <header className="ws-head">
        <button className="icon-btn ws-menu-btn" data-side-toggle aria-expanded={app === "mail" ? paneOpen : sideDrawerOpen}
          title={tr(app === "mail" ? (paneOpen ? "Hide folders" : "Show folders") : "Show navigation")} aria-label={tr(app === "mail" ? "Folders" : "Navigation")}
          onClick={() => { if (app === "mail") setPaneOpen((v) => !v); else toggleSideDrawer(document.querySelector<HTMLElement>(".main .app-layout")); }}>
          <MenuIcon size={20} strokeWidth={1.6} />
        </button>
        <div className={`tabs${app === "mail" && tabs.length > 1 ? "" : " single"}`} role="tablist" aria-label={tr("Open tabs")}
          onKeyDown={(e) => {
            // Arrow keys move between tabs (Enter or Space opens one); Home / End go to the first / last.
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
            const list = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')];
            const i = list.indexOf(document.activeElement as HTMLElement);
            if (i < 0) return;
            e.preventDefault();
            const n = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : (i + (e.key === "ArrowRight" ? 1 : -1) + list.length) % list.length;
            list[n]!.focus();
          }}>
          {app !== "mail" && (() => { const A = APPS.find((a) => a.key === app)!; return <div className="tab active" role="presentation"><button type="button" role="tab" aria-selected className="tab-btn"><span className="tab-ico"><A.Icon size={16} strokeWidth={1.6} /></span><span>{tr(A.label)}</span></button></div>; })()}
          {app === "mail" && tabs.map((t) => {
            const label = t.kind === "mail" ? tr("Mail") : t.kind === "settings" ? tr("Settings") : t.kind === "search" ? tr("Search: {query}", { query: t.query.length > 24 ? `${t.query.slice(0, 24)}…` : t.query }) : t.title;
            return (
              // The close button sits beside the tab (not inside it): one control can't hold another.
              <div key={t.id} className={`tab${activeTab === t.id ? " active" : ""}`} role="presentation">
                <button type="button" role="tab" aria-selected={activeTab === t.id} aria-controls="rm-main" className="tab-btn" tabIndex={activeTab === t.id ? 0 : -1}
                  {...(t.kind !== "mail" ? { "aria-keyshortcuts": "Delete" } : {})}
                  onKeyDown={(e) => { if (e.key === "Delete" && t.kind !== "mail") { e.preventDefault(); closeTabOf(t); } }} onClick={() => {
                  // Mail shows the folder (the Search tab keeps its query); Search brings the results back.
                  if (t.kind === "mail" && activeQuery) { setActiveQuery(""); setQuery(""); }
                  if (t.kind === "search" && activeQuery !== t.query) { setQuery(t.query); setActiveQuery(t.query); }
                  setActiveTab(t.id);
                }}>
                  <span className="tab-ico">{t.kind === "mail" ? <Inbox size={16} strokeWidth={1.6} /> : t.kind === "settings" ? <SettingsIcon size={16} strokeWidth={1.6} /> : t.kind === "compose" ? <PenLine size={16} strokeWidth={1.6} /> : t.kind === "search" ? <Search size={16} strokeWidth={1.6} /> : <Mail size={16} strokeWidth={1.6} />}</span>
                  <span>{label}</span>
                </button>
                {t.kind !== "mail" && <button type="button" className="x" tabIndex={-1} aria-label={tr("Close {name}", { name: label })} title={tr("Close tab (Delete)")}
                  onClick={() => closeTabOf(t)}><X size={15} /></button>}
              </div>
            );
          })}
        </div>
        <div className="head-tools">
          <form className="search" role="search" onSubmit={(e) => { e.preventDefault(); submitSearch(query); }}
            // The suggestions and the scope menu close when the keyboard leaves the whole search box (not when it moves into the scope menu).
            onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) { setHistOpen(false); setScopeOpen(false); } }}>
            <Search size={17} strokeWidth={1.6} />
            <button type="button" className={`scope${scope !== "mail" ? " set" : ""}`} aria-haspopup="menu" aria-expanded={scopeOpen} title={tr("Search in")}
              // From the keyboard (no pointer: detail 0) the menu takes focus for the arrow keys; a click keeps typing in the box.
              onClick={(e) => { setScopeKbd(e.detail === 0); setScopeOpen((v) => !v); setHistOpen(false); if (e.detail !== 0) document.getElementById("rm-search")?.focus(); }}><span className="scope-label">{scopeLabel(scope)}</span><ChevronDown size={15} /></button>
            <input id="rm-search" placeholder={tr("Search ( / )")} value={query} aria-label={scope === "mail" ? tr("Search mail") : tr("Search {scope}", { scope: scopeLabel(scope) })} autoComplete="off"
              role="combobox" aria-expanded={histOpen && dropItems.length > 0} aria-controls="rm-search-history" aria-autocomplete="list" aria-activedescendant={histOpen && histIdx >= 0 ? `rm-sh-${histIdx}` : undefined}
              onChange={(e) => {
                const to = scopeFromSlash(e.target.value);
                if (to) { setScope(to); setQuery(""); setScopeOpen(false); setHistOpen(true); setHistIdx(-1); return; }
                setQuery(e.target.value); setHistOpen(true); setHistIdx(-1); setScopeOpen(false);
              }}
              onFocus={() => { setHistOpen(true); setHistIdx(-1); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") { if (histOpen || scopeOpen || results) e.preventDefault(); setHistOpen(false); setScopeOpen(false); if (results) setResults(null); return; }
                if ((e.ctrlKey || e.metaKey) && e.key === "/") { e.preventDefault(); setScope("all"); return; }
                // The scope menu is open (over the suggestions): the arrows go into it.
                if (scopeOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                  e.preventDefault();
                  const items = [...document.querySelectorAll<HTMLElement>(".scope-menu [role^='menuitem']")];
                  (e.key === "ArrowDown" ? items.find((x) => x.getAttribute("aria-checked") === "true") ?? items[0] : items[items.length - 1])?.focus();
                  return;
                }
                if (!dropItems.length) return;
                if (e.key === "ArrowDown") { e.preventDefault(); setHistOpen(true); setHistIdx((i) => (i + 1) % dropItems.length); }
                else if (e.key === "ArrowUp") { e.preventDefault(); setHistOpen(true); setHistIdx((i) => (i <= 0 ? dropItems.length - 1 : i - 1)); }
                else if (e.key === "Enter" && histOpen && histIdx >= 0 && dropItems[histIdx]) { e.preventDefault(); dropItems[histIdx].run(); }
              }} />
            {scopeOpen && <ScopeMenu scope={scope} focusOnOpen={scopeKbd} onClose={() => { setScopeOpen(false); document.querySelector<HTMLElement>(".search .scope")?.focus(); }} onPick={(sc) => { setScope(sc); setScopeOpen(false); if (sc !== "mail" && sc !== "attachments" && query.trim()) setResults({ scope: sc, query: query.trim() }); else if (results) setResults(null); document.getElementById("rm-search")?.focus(); }}
              onAdvanced={() => { setScopeOpen(false); setAdvanced(true); }} />}
            {!scopeOpen && histOpen && dropItems.length > 0 && (
              // preventDefault on mousedown keeps focus in the box, so a click lands before the list closes.
              <div className="search-history" id="rm-search-history" role="listbox" aria-label={tr("Search suggestions")} onMouseDown={(e) => e.preventDefault()}>
                {suggestions.map((sg, i) => (
                  <div key={sg.query} id={`rm-sh-${i}`} role="option" aria-selected={i === histIdx} className={`sh-item sh-suggest${i === histIdx ? " active" : ""}`} onClick={() => pickHistory(sg.query)} title={sg.query}>
                    <span className="sh-text"><span className="sh-prefix">{sg.prefix}</span> {sg.value}</span>
                  </div>
                ))}
                {shownHistory.length > 0 && <>
                  <div className="sh-title">{tr("Recent searches")}</div>
                  {shownHistory.map((h, j) => { const i = suggestions.length + j; return (
                    // The option is the text; its Remove button sits beside it (an option can't hold a button).
                    <div key={h} role="presentation" className={`sh-item${i === histIdx ? " active" : ""}`} onClick={() => pickHistory(h)} title={h}>
                      <span id={`rm-sh-${i}`} role="option" aria-selected={i === histIdx} style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}><Clock size={15} strokeWidth={1.6} aria-hidden /><span className="sh-text">{h}</span></span>
                      <button type="button" className="icon-btn sm" title={tr("Remove from history")} aria-label={tr("Remove “{query}” from history", { query: h })}
                        onClick={(e) => { e.stopPropagation(); setHistIdx(-1); setHistory(removeFromHistory(me.user.id, mailbox.id, h)); }}><X size={14} /></button>
                    </div>
                  ); })}
                  <button type="button" className="sh-clear" onClick={() => { setHistory(clearHistory(me.user.id, mailbox.id)); setHistOpen(false); }}>{tr("Clear search history")}</button>
                </>}
              </div>
            )}
            {results && <SearchResults scope={results.scope} query={results.query} actions={resultActions} onClose={() => setResults(null)} />}
            {me.ai && (aiSearching || (query.trim() && query.trim() !== activeQuery)) && (
              <button type="button" className="icon-btn sm" disabled={aiSearching} aria-busy={aiSearching}
                title={aiSearching ? tr("Searching with AI…") : tr("Search with AI: describe what you're looking for in your own words")} aria-label={aiSearching ? tr("Searching with AI…") : tr("Search with AI")}
                onClick={() => {
                  if (aiSearching || !query.trim()) return;
                  setAiSearching(true);
                  void aiSearchQuery(query.trim()).then((q) => { setHistOpen(false); switchApp("mail", () => runSearch(q)); }, (e: unknown) => toast({ text: errText(e), kind: "error" })).finally(() => setAiSearching(false));
                }}>{aiSearching ? <Loader2 size={16} strokeWidth={1.6} className="spin" aria-hidden /> : <Sparkles size={16} strokeWidth={1.6} aria-hidden />}</button>
            )}
            {activeQuery && canOrganize && !savedHere && <button type="button" className="icon-btn sm" title={tr("Save this search")} aria-label={tr("Save this search")} onClick={() => saveSearch(activeQuery)}><BookmarkPlus size={16} strokeWidth={1.6} /></button>}
            {(activeQuery || results) && <button type="button" className="icon-btn sm" title={tr("Clear search")} aria-label={tr("Clear search")} onClick={() => { setResults(null); setQuery(""); if (activeQuery) closeSearch(); }}><X size={16} /></button>}
          </form>
          <button className="icon-btn" title={tr("Sync now")} onClick={refresh}><RefreshCw {...ic} /></button>
          <AppLauncher
            apps={APPS.filter((a) => !appOff(me.managed, a.key)).map(({ key, label, Icon }) => ({ key, label: tr(label), Icon, hint: tr(APP_HINTS[key]), active: app === key, onOpen: () => switchApp(key, () => { if (key === "mail" && activeTab === "settings") setActiveTab("mail"); }) }))}
            more={[
              { key: "settings", label: tr("Settings"), hint: tr("Signatures, filters, mail apps, security"), Icon: SettingsIcon, onOpen: () => switchApp("mail", openSettings) },
              ...(me.adminAccess || me.orgRole !== "user" ? [{ key: "admin", label: tr("Admin console"), hint: tr("Users, domains, policies and reports"), Icon: ShieldCheck, onOpen: () => { window.location.href = "/admin"; } }] : []),
              { key: "shortcuts", label: tr("Shortcuts"), hint: tr("Keyboard shortcuts"), Icon: Keyboard, onOpen: () => setShortcutsHelp(true) },
            ]} />
          <span style={{ position: "relative" }}>
            <button className="icon-btn" title={tr("Notifications")} aria-label={recent.length > 0 || notes.some((n) => !n.readAt) ? tr("Notifications (new)") : tr("Notifications")} data-notif-toggle aria-expanded={notifOpen} onClick={() => { if (notifOpen) setRecent([]); setNotifOpen((o) => !o); }}>
              <span style={{ position: "relative", display: "grid" }}><Bell {...ic} />{(recent.length > 0 || notes.some((n) => !n.readAt)) && <span aria-hidden style={{ position: "absolute", top: -2, right: -2, width: 8, height: 8, borderRadius: 4, background: "var(--danger)" }} />}</span>
            </button>
            {notifOpen && (
              <NotificationPanel notes={notes} recent={recent} onReload={() => void loadNotes()}
                onClose={() => { setNotifOpen(false); setRecent([]); }}
                onOpenNote={(n) => { if (n.link?.startsWith("message:")) { const [, mbId, msgId] = n.link.split(":"); window.open(`/mail/message?mb=${encodeURIComponent(mbId ?? "")}&id=${encodeURIComponent(msgId ?? "")}`, "_blank", "popup,width=960,height=820"); } else if (n.link?.startsWith("calendar:")) { const ev = n.link.slice(9) || null; switchApp("calendar", () => setCalendarEvent(ev)); } else if (n.link?.startsWith("todo:")) { const id = n.link.slice(5) || null; switchApp("todo", () => setAppItem(id)); } else if (n.link?.startsWith("notes:")) switchApp("notes"); else if (n.link?.startsWith("chat:")) openChat(n.link.slice(5)); else if (n.link?.startsWith("streams:")) { const g = n.link.slice(8); switchApp("streams", () => setStreamFocus(g)); } else if (n.link?.startsWith("folder-share:")) { const id = n.link.slice(13); switchApp("mail", () => { setActiveTab("mail"); setShareQuery(""); void loadSharedWithMe().then(() => setActiveShare(id)); }); } else if (n.link?.startsWith("mailbox:")) { const id = n.link.slice(8); if (me.mailboxes.some((m) => m.id === id)) switchApp("mail", () => switchMailbox(id)); } }}
                onOpenMail={(n) => switchApp("mail", () => { const f = folders.find((x) => x.id === n.folderId); if (f) goView({ kind: "folder", folderId: f.id }); if (n.messageId) setPendingMsg(n.messageId); })} />
            )}
          </span>
          <button className="avatar online" title={me.user.email} aria-label={tr("Account: {name}", { name: `${me.user.displayName} · ${me.user.email}` })} aria-haspopup="menu" onClick={(e) => menu.openAt(e.currentTarget, [
            { label: `${me.user.displayName} · ${me.user.email}`, disabled: true },
            { divider: true, label: "" },
            { label: tr("Settings"), onClick: () => switchApp("mail", openSettings) },
            ...(me.adminAccess || me.orgRole !== "user" ? [{ label: tr("Admin console"), onClick: () => { window.location.href = "/admin"; } }] : []),
            { label: tr("Keyboard shortcuts"), onClick: () => setShortcutsHelp(true) },
            // Narrow screens hide the right rail and the search scope button: the same things are here.
            ...(isMobile ? [
              { divider: true, label: "" },
              { label: tr("Search in: {scope}", { scope: scopeLabel(scope) }), items: [
                ...SCOPES.map((s) => ({ label: tr(s.label), checked: scope === s.key, radio: true, onClick: () => { setScope(s.key); setResults(null); } })),
                { label: tr("Search across apps"), checked: scope === "all", radio: true, onClick: () => { setScope("all"); setResults(null); } },
              ] },
              { label: tr("Advanced search"), onClick: () => setAdvanced(true) },
              { label: tr("Sticky notes"), checked: stickyOpen, onClick: () => setStickyOpen((v) => !v) },
              { label: tr("Chat"), onClick: toggleChat },
              { label: tr(effectiveDark ? "Switch to light mode" : "Switch to night mode"), onClick: toggleNight },
            ] as MenuItem[] : []),
            { divider: true, label: "" },
            ...accountList.filter((a) => !a.active).map((a) => ({ label: tr("Switch to {name}", { name: `${a.displayName} · ${a.email}` }), onClick: () => void leaveUnsaved().then((go) => {
              if (!go) return;
              return clearOfflineMail(null).then(() => api("auth/accounts/switch", { body: { userId: a.userId } })).then(() => { window.location.href = "/mail"; }, (e: unknown) => { cancelLeave(); toast({ text: errText(e), kind: "error" }); void api<typeof accountList>("auth/accounts").then(setAccountList, () => undefined); });
            }) })),
            { label: tr("Add another account"), onClick: () => void api("auth/accounts/add", { method: "POST" }).then(() => { window.location.href = "/login?add=1"; }, (e: unknown) => toast({ text: errText(e), kind: "error" })) },
            { label: accountList.length > 1 ? tr("Sign out of {email}", { email: me.user.email }) : tr("Sign out"), onClick: () => void leaveUnsaved().then((go) => {
              if (!go) return;
              clearAllHistory(me.user.id);
              // The saved mail is gone before the page leaves (but a stuck cache never holds up signing out).
              void clearedSoon(clearOfflineMail(me.user.id)).then(() => api<{ next: { email: string } | null; redirect?: string | null }>("auth/logout", { method: "POST" })).then((r) => { window.location.href = r.redirect ?? (r.next ? "/mail" : "/login"); }, (e: unknown) => { cancelLeave(); toast({ text: tr("Couldn't sign out: {error}", { error: errText(e) }), kind: "error" }); });
            }) },
            ...(accountList.length > 1 ? [{ label: tr("Sign out of all accounts"), onClick: () => void leaveUnsaved().then((go) => {
              if (!go) return;
              clearAllHistory();
              void clearedSoon(clearOfflineMail("all")).then(() => api("auth/logout-all", { method: "POST" })).then(() => { window.location.href = "/login"; }, (e: unknown) => { cancelLeave(); toast({ text: tr("Couldn't sign out: {error}", { error: errText(e) }), kind: "error" }); });
            }) }] : []),
          ])}>{initials}</button>
        </div>
      </header>

      <nav className="appbar" aria-label={tr("Applications")}>
        {APPS.filter((a) => !appOff(me.managed, a.key)).map(({ key, label, Icon }) => (
          <button key={key} data-app={key} className={app === key ? "active" : ""} title={tr(label)} aria-current={app === key ? "page" : undefined} onClick={() => switchApp(key, () => { if (key === "mail" && activeTab === "settings") setActiveTab("mail"); })}>
            <span className="ico"><Icon size={17} strokeWidth={1.7} /></span>{tr(label)}
          </button>
        ))}
      </nav>

      {app !== "mail" && (
        <main className="main" style={{ gridColumn: "2 / 4" }}>
          {app === "calendar" && <CalendarApp openEventId={calendarEvent} onOpenedEvent={() => setCalendarEvent(null)} />}
          {app === "todo" && <TodoApp openItemId={appItem} onOpenedItem={() => setAppItem(null)} />}
          {app === "notes" && <NotesApp openItemId={appItem} onOpenedItem={() => setAppItem(null)} />}
          {app === "contacts" && <ContactsApp openItemId={appItem} onOpenedItem={() => setAppItem(null)} onCompose={(to) => {
            // From the mailbox shown if I can send from it, else from my own.
            const box = canSend ? mailbox : me.mailboxes.find((m) => m.permission === "owner" || m.permission === "delegate");
            if (!box) { toast({ text: tr("You can't send from any of your mailboxes."), kind: "error" }); return; }
            switchApp("mail", () => openCompose({ from: box.address, to }, box.id));
          }} />}
          {app === "bookmarks" && <BookmarksApp />}
          {app === "streams" && <StreamsApp tick={streamTick} focusGroupId={streamFocus} />}
        </main>
      )}

      {app === "mail" && isMobile && paneOpen && <div className="pane-backdrop" aria-hidden="true" onClick={() => setPaneOpen(false)} />}
      {app === "mail" && isMobile && paneOpen && <DrawerFocus target={paneRef} onClose={() => setPaneOpen(false)} />}
      {/* Hidden (width 0) it is inert, so Tab doesn't walk through folders nobody can see. */}
      {app === "mail" && <aside ref={paneRef} className={`folderpane${paneOpen ? "" : " collapsed"}${mini ? " mini" : ""}`} aria-label={tr("Folders")} {...(!paneOpen ? { inert: true } : {})}>
        {canSend ? <div className="split">
          <button className="main-part" onClick={() => { if (isMobile) setPaneOpen(false); newMessage(); }} {...(mini ? { title: tr("New Mail"), "aria-label": tr("New Mail") } : {})}>{mini ? <SquarePen size={18} strokeWidth={1.8} /> : tr("New Mail")}</button>
          <button className="drop-part" title={tr("More compose options")} onClick={(e) => menu.openAt(e.currentTarget, [
            { label: tr("New mail"), onClick: newMessage },
            { label: tr("New mail from a template…"), onClick: () => { if (isMobile) setPaneOpen(false); void openTemplatePicker(); } },
          ])}><ChevronDown size={16} /></button>
        </div> : <div className="muted" style={{ padding: "12px 22px 4px", fontSize: 12 }}>{tr(mailbox.permission === "read" ? "You can read this mailbox, but not send from it." : "You can read and organize this mailbox, but not send from it.")}</div>}
        <nav>
          {/* The rail: which mailbox this is (and a switch to the others). */}
          {mini && me.mailboxes.length > 1 && (
            <button type="button" className="navitem folder-item rail-btn" title={tr("Mailbox: {name}", { name: mailbox.permission === "owner" ? tr("My mailbox") : mailbox.displayName })}
              aria-label={tr("Mailbox: {name}", { name: mailbox.permission === "owner" ? tr("My mailbox") : mailbox.displayName })} aria-haspopup="menu"
              onClick={(e) => menu.openAt(e.currentTarget, me.mailboxes.map((m) => ({ label: `${m.permission === "owner" ? tr("My mailbox") : m.displayName}${m.id !== mailbox.id && (m.unread ?? 0) > 0 ? ` (${m.unread})` : ""}`, checked: m.id === mailbox.id, radio: true, onClick: () => switchMailbox(m.id) })))}>
              <span className="nav-ico rail-mb" aria-hidden>{(mailbox.permission === "owner" ? me.user.displayName : mailbox.displayName).split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase() || "?"}</span>
              {me.mailboxes.some((m) => m.id !== mailbox.id && (m.unread ?? 0) > 0) && <span className="count" aria-hidden>•</span>}
            </button>
          )}
          {me.mailboxes.length > 1 && (
            <>
              <div className="section-title">{tr("Mailboxes")}</div>
              {me.mailboxes.map((m) => (
                <button key={m.id} className={`navitem${m.id === mailbox.id ? " active" : ""}${(m.unread ?? 0) > 0 ? " unread" : ""}`} title={m.kind === "group" ? tr("{name}: mail sent to the group (read only)", { name: m.displayName }) : m.address} onClick={() => switchMailbox(m.id)}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{m.permission === "owner" ? tr("My mailbox") : m.displayName}</span>
                  {m.id !== mailbox.id && (m.unread ?? 0) > 0 && <span className="count-badge">{m.unread}</span>}
                </button>
              ))}
            </>
          )}
          <div className="section-title">{tr("Folders")}<span className="tb-spacer" /><button className="icon-btn sm" title={tr("Manage folders")} aria-label={tr("Manage folders")} onClick={() => openSettingsAt("folders")}><FolderCog size={16} strokeWidth={1.6} /></button>{canOrganize && <button className="icon-btn sm" title={tr("New folder")} onClick={() => setPrompt({ title: tr("New folder"), label: tr("Folder name"), onSubmit: async (name) => { await api(`mailboxes/${mailbox.id}/folders`, { body: { name, parentId: null } }); await loadFolders(); } })}><SquarePlus size={16} strokeWidth={1.6} /></button>}</div>
          {tree.map(({ f, depth }) => {
            const n = f.kind === "drafts" || f.kind === "outbox" ? f.total : f.unread;
            return (
              <div key={f.id} className="navrow folder-row">
              <button className={`navitem folder-item${depth > 0 ? " sub-folder" : ""}${isView({ kind: "folder", folderId: f.id }) ? " active" : ""}${f.unread > 0 && f.kind !== "drafts" ? " unread" : ""}${dropTarget === f.id ? " drop" : ""}`} style={{ paddingLeft: 14 + depth * 16 }}
                onClick={() => goView({ kind: "folder", folderId: f.id })} onMouseEnter={() => prefetchView({ kind: "folder", folderId: f.id })} onContextMenu={(e) => menu.open(e, folderMenu(f))}
                {...(mini ? { title: n > 0 ? `${folderLabel(f)} (${n})` : folderLabel(f), "aria-label": n > 0 ? `${folderLabel(f)} (${n})` : folderLabel(f) } : {})}
                {...(!canOrganize || ["drafts", "outbox", "templates", "snoozed"].includes(f.kind) || templateIdsMemo.has(f.id) ? {} : dropProps(f.id, (ids) => void act(ids, { op: "move", folderId: f.id }, tr("Moved to {name}", { name: folderLabel(f) }))))}>
                {mini && <span className="nav-ico" aria-hidden style={f.color ? { color: f.color } : undefined}>{folderIcon(f.kind)}</span>}
                <span className="row nav-label" style={{ gap: 6, minWidth: 0 }}>{f.color && <span aria-hidden style={{ width: 8, height: 8, borderRadius: "50%", background: f.color, flex: "none" }} />}<span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{folderLabel(f)}</span>{mySharedIds.has(f.id) && <Users size={13} strokeWidth={1.7} aria-label={tr("Shared")} style={{ flex: "none", opacity: .6 }} />}</span>
                {n > 0 && <span className="count">{n}</span>}
              </button>
              {/* The folder's menu without a right-click (touch screens, keyboard). */}
              {!mini && <button type="button" className="icon-btn sm nav-more" title={tr("Options for {name}", { name: folderLabel(f) })} aria-label={tr("Options for {name}", { name: folderLabel(f) })} aria-haspopup="menu"
                onClick={(e) => menu.openAt(e.currentTarget, folderMenu(f))}><MoreHorizontal size={16} strokeWidth={1.6} /></button>}
              </div>
            );
          })}
          {/* The rail has no room for these sections: one button lists them. */}
          {mini && (
            <button type="button" className="navitem folder-item rail-btn" title={tr("Tags, views and more")} aria-label={tr("Tags, views and more")} aria-haspopup="menu"
              onClick={(e) => menu.openAt(e.currentTarget, [
                ...(tags.length ? [{ label: tr("Tags"), items: tags.map((t) => ({ label: t.name, checked: isView({ kind: "tag", tagId: t.id }), radio: true, onClick: () => goView({ kind: "tag", tagId: t.id }) })) }] : []),
                { label: tr("Views"), items: [
                  ...(mailbox.kind === "shared" ? ([[{ kind: "assigned", who: "me" }, "Assigned to me"], [{ kind: "assigned", who: "none" }, "Unassigned"], [{ kind: "assigned", who: "open" }, "Not handled yet"]] as [View, string][]) : []).map(([v, l]) => ({ label: tr(l), checked: isView(v), radio: true, onClick: () => goView(v) })),
                  ...shownViews.map(([v, l]) => ({ label: tr(l.trim()), checked: isView(v), radio: true, onClick: () => goView(v) })),
                ] },
                ...(sharedWithMe.length ? [{ label: tr("Shared with me"), items: sharedWithMe.map((x) => ({ label: `${x.folderName} · ${x.ownerName}${x.unread > 0 ? ` (${x.unread})` : ""}`, checked: activeShare === x.id, radio: true, onClick: () => { setShareQuery(""); setActiveShare(x.id); setActiveTab("mail"); setOpen(null); } })) }] : []),
                ...(savedSearches.length ? [{ label: tr("Saved searches"), items: savedSearches.map((x) => ({ label: x.name, checked: activeQuery === x.query, radio: true, onClick: () => runSearch(x.query) })) }] : []),
              ])}>
              <span className="nav-ico" aria-hidden><TagIcon size={18} strokeWidth={1.7} /></span>
            </button>
          )}
          {sharedWithMe.length > 0 && <div className="section-title">{tr("Shared with me")}</div>}
          {sharedWithMe.map((s) => (
            <button key={s.id} className={`navitem${activeShare === s.id ? " active" : ""}${s.unread > 0 ? " unread" : ""}`} title={tr("{folder} · shared by {name} ({address})", { folder: s.folderName, name: s.ownerName, address: s.ownerAddress })}
              onClick={() => { setShareQuery(""); setActiveShare(s.id); setActiveTab("mail"); setOpen(null); if (isMobile) setPaneOpen(false); }}>
              <span style={{ minWidth: 0, display: "grid" }}>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.folderName}</span>
                <span className="sub" style={{ fontSize: 11, fontWeight: 400, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.ownerName}</span>
              </span>
              {s.unread > 0 && <span className="count">{s.unread}</span>}
            </button>
          ))}
          <div className="section-title">{tr("Tags")}{canOrganize && <button className="icon-btn sm" title={tr("New tag")} onClick={() => setPrompt({ title: tr("New tag"), label: tr("Tag name (max 25 characters)"), onSubmit: async (name) => {
            const palette = ["#d92d20", "#e8710a", "#d4a106", "#16a34a", "#2563eb", "#9334e6", "#0891b2", "#4b5563"];
            await api(`mailboxes/${mailbox.id}/tags`, { body: { name, color: palette[tags.length % palette.length] } });
            await loadFolders();
          } })}><SquarePlus size={16} strokeWidth={1.6} /></button>}</div>
          {tags.map((t) => (
            <div key={t.id} className="navrow">
              <button className={`navitem${isView({ kind: "tag", tagId: t.id }) ? " active" : ""}${dropTarget === t.id ? " drop" : ""}`} onClick={() => goView({ kind: "tag", tagId: t.id })} onMouseEnter={() => prefetchView({ kind: "tag", tagId: t.id })}
                onContextMenu={(e) => canOrganize && menu.open(e, tagMenu(t))}
                {...(!canOrganize ? {} : dropProps(t.id, (ids) => void act(ids, { op: "tag_add", tagId: t.id }, tr("Tagged {name}", { name: t.name }))))}>
                <span className="dot" style={{ background: t.color }} />{t.name}
              </button>
              {canOrganize && <button type="button" className="icon-btn sm nav-more" title={tr("Options for {name}", { name: t.name })} aria-label={tr("Options for {name}", { name: t.name })} aria-haspopup="menu"
                onClick={(e) => menu.openAt(e.currentTarget, tagMenu(t))}><MoreHorizontal size={16} strokeWidth={1.6} /></button>}
            </div>
          ))}
          {tags.length === 0 && <div className="muted" style={{ padding: "2px 22px", fontSize: 11.5 }}>{tr("No tags yet")}</div>}
          {savedSearches.length > 0 && <div className="section-title">{tr("Saved searches")}</div>}
          {savedSearches.map((x) => (
            <button key={x.id} className={`navitem${activeQuery === x.query ? " active" : ""}`} title={x.query} onClick={() => runSearch(x.query)} onContextMenu={(e) => menu.open(e, savedSearchMenu(x))}>
              <span style={{ display: "flex", alignItems: "center", gap: 6, overflow: "hidden" }}><Search size={14} strokeWidth={1.6} style={{ flexShrink: 0 }} /><span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{x.name}</span></span>
            </button>
          ))}
          <div className="section-title">{tr("Views")}</div>
          {mailbox.kind === "shared" && ([[{ kind: "assigned", who: "me" }, "Assigned to me"], [{ kind: "assigned", who: "none" }, "Unassigned"], [{ kind: "assigned", who: "open" }, "Not handled yet"]] as [View, string][]).map(([v, l]) => (
            <button key={l} className={`navitem${isView(v) ? " active" : ""}`} onClick={() => goView(v)}><span>{tr(l)}</span></button>
          ))}
          {mailbox.kind === "shared" && <button className="navitem" onClick={() => setTeamStatsOpen(true)}><span>{tr("Team figures")}</span></button>}
          {shownViews.map(([v, l, unreadCount]) => (
            <button key={l} className={`navitem${isView(v) ? " active" : ""}`} onClick={() => goView(v)} onMouseEnter={() => prefetchView(v)}>
              <span className={l.startsWith("  ") ? "sub" : undefined} style={l.startsWith("  ") ? { paddingLeft: 14 } : undefined}>{tr(l.trim())}</span>
              {unreadCount && totalUnread > 0 && <span className="count">{totalUnread}</span>}
            </button>
          ))}
        </nav>
        {!isMobile && <button type="button" className="pane-mini-toggle" onClick={togglePaneMini} aria-expanded={!mini}
          title={tr(mini ? "Expand the folder pane" : "Collapse the folder pane")} aria-label={tr(mini ? "Expand the folder pane" : "Collapse the folder pane")}>
          {mini ? <ChevronsRight size={18} /> : <><ChevronsLeft size={18} /><span>{tr("Collapse")}</span></>}
        </button>}
        <div className="quota">
          {mailbox.quotaBytes > 0 ? tr("{used} of {total} used", { used: formatSize(mailbox.usedBytes), total: formatSize(mailbox.quotaBytes) }) : tr("{used} used", { used: formatSize(mailbox.usedBytes) })}
          {mailbox.quotaBytes > 0 && <div className="bar"><span style={{ width: `${Math.min(100, (mailbox.usedBytes / mailbox.quotaBytes) * 100)}%` }} /></div>}
        </div>
      </aside>}

      {/* Kept mounted (hidden and inert) while another app is shown, so messages being written and unsaved
          settings survive a visit to Calendar or Contacts; the list and the reader are only there in Mail. */}
      <main id="rm-main" className="main" style={app !== "mail" ? { display: "none" } : undefined} {...(app !== "mail" ? { inert: true } : {})}>
        {tabs.map((t) => { if (t.kind !== "compose") return null;
          // A mailbox no longer open to us: the composer stays on it (read-only), never moved to the mailbox shown.
          const own = me.mailboxes.find((m) => m.id === t.mailboxId);
          const box = own ?? { id: t.mailboxId, address: (composeSaved.get(t.id) ?? t.init).from, aliases: [] as string[], domainAliasAddresses: [] as string[], sendAs: [] as string[] };
          return (
          <div key={t.id} style={{ display: activeTab === t.id ? "flex" : "none", flex: 1, minHeight: 0, flexDirection: "column" }}>
            <Composer lost={!own} init={composeSaved.get(t.id) ?? t.init} mailboxId={box.id} ai={Boolean(me?.ai)} fromAddresses={[box.address, ...(box.aliases ?? []), ...(box.domainAliasAddresses ?? []), ...(box.sendAs ?? [])]} prefs={prefs} closeSignal={closeSignals[t.id] ?? 0} onClose={() => { closeTab(t.id); refresh(); }}
              onTitle={composeTitleSetter(t.id)} onSaved={composeSavedSetter(t.id)} />
          </div>
        ); })}
        {/* Mounted while its tab is open (hidden on other tabs), so switching tab, folder or app keeps unsaved edits. */}
        {tabs.some((t) => t.kind === "settings") && <div style={{ flex: 1, minHeight: 0, display: activeTab === "settings" ? undefined : "none" }}><Settings key={mailbox.id} visible={activeTab === "settings" && app === "mail"} section={settingsSection} onSection={setSettingsSection} onShowFolder={(folderId) => goView({ kind: "folder", folderId }, "size_desc")} onOpenFolder={(folderId) => goView({ kind: "folder", folderId })} canWrite={canWrite} mailboxId={mailbox.id} mailboxAddress={mailbox.address} mailboxName={mailbox.displayName} mailboxKind={mailbox.kind} mailboxPermission={mailbox.permission} sharedMailbox={mailbox.permission === "owner" ? undefined : { displayName: mailbox.displayName, canChange: canSend }} prefs={prefs} folders={folders} tags={tags} onPrefs={setPrefs} /></div>}
        {app === "mail" && messageTab && readerFor(messageTab.messageId, messageTab.conversationId, readerCloseTab, tabHl)}

        {app === "mail" && activeTab === "mail" && activeShare && (() => {
          const s = sharedWithMe.find((x) => x.id === activeShare);
          return s ? <SharedFolderView key={`${s.id}:${shareQuery}`} share={s} prefs={prefs} liveTick={sharedTick} initialQuery={shareQuery} onChanged={() => void loadSharedWithMe()} onLeave={() => { setActiveShare(null); void loadSharedWithMe(); }} />
            : !sharesLoaded ? <div className="reader"><LoadingMail compact /></div>
            : <div className="reader"><EmptyState kind="reader" text={tr("This folder is no longer shared with you.")} /></div>;
        })()}
        {app === "mail" && browsingFiles && <AttachmentBrowser key={mailbox.id} mailboxId={mailbox.id} onShowMessages={() => goView({ kind: "attachments" })}
          onOpenMessage={(id) => { goView({ kind: "attachments" }); setPendingMsg(id); }} />}
        {app === "mail" && !browsingFiles && (activeTab === "search" || (activeTab === "mail" && !activeShare)) && (
          <div ref={setMailviewRef} className={`mailview ${prefs.appearance.readingPane}${open ? " has-open" : ""}`}
            style={paneFrac[prefs.appearance.readingPane as "vertical" | "horizontal"] ? { ["--list-frac" as string]: paneFrac[prefs.appearance.readingPane as "vertical" | "horizontal"], ["--list-size" as string]: `${(paneFrac[prefs.appearance.readingPane as "vertical" | "horizontal"]! * 100).toFixed(2)}%` } : undefined}>
            {prefs.appearance.readingPane !== "off" && (
              <div className={`pane-resizer${dragging ? " dragging" : ""}`} role="separator" tabIndex={0} aria-orientation={prefs.appearance.readingPane === "vertical" ? "vertical" : "horizontal"}
                aria-label={tr("Resize the reading pane")} aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round((paneFrac[prefs.appearance.readingPane as "vertical" | "horizontal"] ?? actualFrac ?? (prefs.appearance.readingPane === "vertical" ? 0.44 : 0.45)) * 100)}
                onPointerDown={startPaneDrag} onDoubleClick={() => setPane(prefs.appearance.readingPane as "vertical" | "horizontal", null)}
                onKeyDown={(e) => {
                  const o = prefs.appearance.readingPane as "vertical" | "horizontal";
                  const step = (o === "vertical" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"]).indexOf(e.key);
                  if (step < 0) return;
                  e.preventDefault();
                  setPane(o, (paneFrac[o] ?? actualFrac ?? (o === "vertical" ? 0.44 : 0.45)) + (step ? 0.03 : -0.03));
                }} />
            )}
            <div className="listpane">
              <div className="list-head">
                <button className="title btn-ghost" style={{ border: 0, background: "none", padding: 0 }}
                  onClick={(e) => { if (savedHere) menu.openAt(e.currentTarget, savedSearchMenu(savedHere)); else if (currentFolder) menu.openAt(e.currentTarget, folderMenu(currentFolder)); }} disabled={!currentFolder && !savedHere}>
                  {title}{(currentFolder || savedHere) && <ChevronDown size={16} />}
                </button>
                {currentFolder && unreadHere > 0 && (
                  <button className="unread-link" onClick={() => { const s = `in:${currentFolder.kind === "custom" ? `"${currentFolder.name}"` : currentFolder.kind} is:unread`; setQuery(s); setActiveQuery(s); }}>
                    {tr(unreadHere === 1 ? "{n} unread email" : "{n} unread emails", { n: unreadHere })}
                  </button>
                )}
                <div className="tools">
                  <button className="icon-btn" title={tr("Sort")} style={sort !== "date_desc" ? { color: "var(--accent)" } : undefined} onClick={(e) => menu.openAt(e.currentTarget, ([
                    ["date_desc", "Newest first"], ["date_asc", "Oldest first"], ["size_desc", "Largest first"], ["size_asc", "Smallest first"],
                  ] as [Sort, string][]).map(([v, l]) => ({ label: tr(l), checked: sort === v, radio: true, onClick: () => setSort(v) })))}><ArrowDownUp {...ic} /></button>
                  {(() => {
                    // In a folder the button turns conversation view on or off for that folder only (Settings → Folders);
                    // elsewhere (Unread, All mail, a search) it is the general setting.
                    const here = view?.kind === "folder" && !activeQuery ? view.folderId : null;
                    const on = conversationIn(prefs, here);
                    const toggle = () => {
                      // One change at a time: a quick second click would send its change on top of the first one's.
                      if (convBusy.current) return;
                      convBusy.current = true;
                      const done = () => { convBusy.current = false; };
                      // Turned on in one folder while conversation view is off everywhere: on in general, with every other
                      // folder kept as it was (single messages), so only this folder changes.
                      if (!prefs.conversation.enabled && here) {
                        const others = folders.map((f) => f.id).filter((id) => id !== here);
                        return void updatePrefs({ conversation: { enabled: true }, folders: { add: { flat: others }, remove: { flat: [here] } } }).finally(done);
                      }
                      if (!prefs.conversation.enabled) return void updatePrefs({ conversation: { enabled: true } }).finally(done);
                      if (here) return void updatePrefs({ folders: on ? { add: { flat: [here] } } : { remove: { flat: [here] } } }).finally(done);
                      void updatePrefs({ conversation: { enabled: false } }).finally(done);
                    };
                    return <button className="icon-btn" title={tr(on ? "Conversation view on" : "Conversation view off")} aria-label={tr("Conversation view")} aria-pressed={on} onClick={toggle}
                      style={on ? { color: "var(--accent)" } : undefined}><MessagesSquare {...ic} /></button>;
                  })()}
                  <button className="icon-btn" title={tr("Density: {value}", { value: tr({ classic: "Classic", compact: "Compact", super_compact: "Super compact" }[prefs.appearance.density]) })} onClick={() => void updatePrefs({ appearance: { density: densityCycle[(densityCycle.indexOf(prefs.appearance.density) + 1) % 3] } })}><LayoutList {...ic} /></button>
                  <button className="icon-btn" title={tr("Reading pane: {value}", { value: tr({ vertical: "Right", horizontal: "Bottom", off: "Off" }[prefs.appearance.readingPane]) })} onClick={() => void updatePrefs({ appearance: { readingPane: paneCycle[(paneCycle.indexOf(prefs.appearance.readingPane) + 1) % 3] } })}><PaneIcon {...ic} /></button>
                </div>
              </div>
              <div className="listtools">
                <input className="check" type="checkbox" aria-label={tr("Select all")} checked={items.length > 0 && selected.size === items.length}
                  ref={(el) => { if (el) el.indeterminate = selected.size > 0 && selected.size < items.length; }} onChange={(e) => setSelected(e.target.checked ? new Set(items.map((i) => i.id)) : new Set())} />
                <button className="icon-btn sm" title={tr("Select")} onClick={(e) => menu.openAt(e.currentTarget, [
                  { label: tr("All"), onClick: () => setSelected(new Set(items.map((i) => i.id))) },
                  { label: tr("None"), onClick: () => setSelected(new Set()) },
                  { label: tr("Read"), onClick: () => setSelected(new Set(items.filter((i) => i.isRead).map((i) => i.id))) },
                  { label: tr("Unread"), onClick: () => setSelected(new Set(items.filter((i) => !i.isRead).map((i) => i.id))) },
                  { label: tr("Flagged"), onClick: () => setSelected(new Set(items.filter((i) => i.flag !== "none").map((i) => i.id))) },
                  { label: tr("Has attachments"), onClick: () => setSelected(new Set(items.filter((i) => i.hasAttachments).map((i) => i.id))) },
                ])}><ChevronDown size={16} /></button>
                {bulkBar || (
                  <>
                    <button className="tool" title={tr("Views")} aria-label={tr("Views")} onClick={(e) => menu.openAt(e.currentTarget, shownViews.map(([v, l]) => ({ label: tr(l.trim()), checked: isView(v), radio: true, onClick: () => goView(v) })))}><Filter size={16} strokeWidth={1.6} />{tr("Views")}</button>
                    <button className="tool" title={tr("Attachment options")} aria-label={tr("Attachment options")} onClick={(e) => menu.openAt(e.currentTarget, [
                      { label: tr("Emails with attachments"), onClick: () => goView({ kind: "attachments" }) },
                      { label: tr("Browse attachment files"), onClick: () => goView({ kind: "files" }) },
                      ...(currentFolder ? [{ label: tr("Attachments in this folder"), onClick: () => { const s = `in:${currentFolder.kind === "custom" ? `"${currentFolder.name}"` : currentFolder.kind} has:attachment`; setQuery(s); setActiveQuery(s); } }] : []),
                    ])}><Paperclip size={16} strokeWidth={1.6} />{tr("Attachment options")}</button>
                    {currentFolder && <button className="icon-btn" title={tr("More")} onClick={(e) => menu.openAt(e.currentTarget, folderMenu(currentFolder))}><MoreVertical size={17} strokeWidth={1.6} /></button>}
                  </>
                )}
              </div>
              {searchErrors.length > 0 && <div className="banner error" style={{ margin: "8px 24px" }}>{searchErrors.join("; ")}</div>}
              {activeQuery && sharedHits.length > 0 && (
                <div className="banner" style={{ margin: "8px 24px", display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                  <span className="muted">{tr("Also in folders shared with you:")}</span>
                  {sharedHits.map((h) => (
                    <button key={h.shareId} className="btn" onClick={() => openShareSearch(h.shareId, activeQuery)}>
                      {h.folderName} · {h.ownerName} ({h.items.length}{h.more ? "+" : ""})
                    </button>
                  ))}
                </div>
              )}
              {(currentFolder?.kind === "outbox" || currentFolder?.kind === "sent") && <OutboxNotice />}
              {view?.kind === "important" && !activeQuery && !activeShare && <ImportantBanner mailboxId={mailbox.id} items={items} ai={Boolean(me?.ai)} onOrder={setItems} />}
              <LoadingBar active={loading && items.length > 0} />
              {listError !== null && !loading && items.length === 0 ? <div className="list" style={{ padding: "0 24px" }}><LoadError error={listError} what="the messages" onRetry={() => void loadList(false)} /></div> : <MessageList grouped={sort.startsWith("date") && !(view?.kind === "important" && !activeQuery)} items={items} loading={loading} hasMore={Boolean(cursor)} loadMore={listLoadMore} selected={selected} openId={open?.id ?? null} tags={tags} prefs={prefs}
                highlight={activeQuery ? hl : null}
                emptyText={activeQuery ? tr("No messages match your search.") : tr("No messages in {name}.", { name: title })} emptyKind={activeQuery ? "search" : "inbox"}
                resetKey={`${mailbox.id}:${JSON.stringify(view)}:${activeQuery}:${sort}`}
                onSelect={listSelect} onOpen={listOpen} onContextMenu={listContextMenu}
                inTrash={deletesForeverHere} readOnly={!canOrganize}
                onQuickAction={listQuickAction} onToggleFlag={listToggleFlag} />}
            </div>
            {prefs.appearance.readingPane !== "off" && (open ? readerFor(open.id, open.conversationId, readerCloseOpen, activeQuery ? hl : null)
              : <div className="reader"><EmptyState kind="reader" text={tr("Select a message to read it.")} /></div>)}
          </div>
        )}
      </main>

      <aside className="rrail" aria-label={tr("Utilities")}>
        <button className="icon-btn" title={tr("Settings")} onClick={() => switchApp("mail", openSettings)}><SettingsIcon {...ic} /></button>
        <button className="icon-btn" title={tr(effectiveDark ? "Switch to light mode" : "Switch to night mode")} onClick={toggleNight}>
          {effectiveDark ? <Sun {...ic} /> : <Moon {...ic} />}
        </button>
        <button className="icon-btn" title={tr("Keyboard shortcuts")} onClick={() => setShortcutsHelp(true)}><Keyboard {...ic} /></button>
        <button className="icon-btn" title={tr("Advanced search")} onClick={() => setAdvanced(true)}><SearchCheck {...ic} /></button>
        {!appOff(me.managed, "notes") && <button className={`icon-btn${stickyOpen ? " active" : ""}`} title={tr("Sticky notes")} aria-pressed={stickyOpen} onClick={() => setStickyOpen((v) => !v)}><StickyNote {...ic} /></button>}
        {!appOff(me.managed, "chat") && <ChatButton onOpen={() => setStickyOpen(false)} />}
      </aside>
      {!appOff(me.managed, "notes") && <StickyNotes key={`sticky-${me.user.id}`} userId={me.user.id} open={stickyOpen} onClose={() => setStickyOpen(false)} />}
      {!appOff(me.managed, "chat") && <ChatPanel key={`chat-${me.user.id}`} />}

      {menu.node}
      {tagColour && <TagColourModal name={tagColour.name} initial={tagColour.color} onClose={() => setTagColour(null)}
        onSave={async (color) => { await api(`mailboxes/${tagColour.mailboxId}/tags/${tagColour.id}`, { method: "PATCH", body: { color } }); await loadFolders(); }} />}
      {folderColor && (
        <Modal title={tr("Colour for {name}", { name: folderLabel(folderColor) })} onClose={() => setFolderColor(null)}>
          <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
            {[null, "#d92d20", "#e8710a", "#d4a106", "#16a34a", "#2563eb", "#9334e6", "#0891b2", "#4b5563"].map((c) => (
              <button key={c ?? "none"} className="btn" aria-label={c ? tr("Colour {colour}", { colour: c }) : tr("No colour")} aria-pressed={folderColor.color === c}
                style={{ width: 36, height: 36, padding: 0, borderRadius: "50%", background: c ?? "transparent", outline: folderColor.color === c ? "2px solid var(--fg)" : undefined }}
                onClick={async () => {
                  try { await api(`mailboxes/${mailboxId}/folders/${folderColor.id}`, { method: "PATCH", body: { color: c } }); setFolderColor(null); await loadFolders(); }
                  catch (e) { toastError(e); }
                }}>
                {c ? "" : "∅"}
              </button>
            ))}
          </div>
        </Modal>
      )}
      {teamStatsOpen && mailbox && <TeamStats mailboxId={mailbox.id} name={mailbox.displayName} onClose={() => setTeamStatsOpen(false)} />}
      {shareDialog && mailbox && <ShareFolderDialog mailboxId={mailbox.id} folder={shareDialog} onClose={() => setShareDialog(null)}
        onChanged={() => void api<string[]>(`mailboxes/${mailbox.id}/folder-shares`).then((ids) => setMySharedIds(new Set(ids)), () => undefined)} />}
      {tplPicker !== null && (
        <Modal title={tr("New mail from a template")} onClose={() => setTplPicker(null)}>
          {tplPicker === "loading" ? <LoadingMail compact text={tr("Loading templates…")} />
            : tplPicker.length === 0 ? <div className="muted">{tr("No templates yet. In a message you're writing, use Save as template to make one.")}</div>
            : <div style={{ display: "grid", gap: 2, maxHeight: "60vh", overflowY: "auto" }}>
                {tplPicker.map((t, i) => (
                  <div key={t.id}>
                    {t.category && t.category !== (tplPicker[i - 1]?.category ?? "") && <div className="muted" style={{ padding: "8px 10px 2px", fontSize: 11, textTransform: "uppercase", letterSpacing: ".04em" }}>{t.category}</div>}
                    <button className="navitem" style={{ width: "100%", margin: 0, display: "grid", gap: 2 }} onClick={() => { setTplPicker(null); void startFromTemplate(t.id); }}>
                      <span style={{ display: "flex", gap: 8, alignItems: "center" }}><FileText size={15} strokeWidth={1.6} />{t.subject || tr("(no subject)")}</span>
                      {t.snippet && <span className="muted" style={{ fontSize: 11.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: 400 }}>{t.snippet}</span>}
                    </button>
                  </div>
                ))}
              </div>}
          <div className="row" style={{ justifyContent: "flex-end" }}><button className="btn" onClick={() => setTplPicker(null)}>{tr("Cancel")}</button></div>
        </Modal>
      )}
      {prompt && <PromptModal title={prompt.title} label={prompt.label} initial={prompt.initial} onSubmit={prompt.onSubmit} onClose={() => setPrompt(null)} />}
      {advanced && <AdvancedSearch folders={folders} tags={tags} onClose={() => setAdvanced(false)} onSearch={(q) => { setQuery(q); setActiveQuery(q); setAdvanced(false); setActiveTab("mail"); }} />}
      {shortcutsHelp && (
        <Modal title={tr("Keyboard shortcuts")} onClose={() => setShortcutsHelp(false)}>
          <table className="table"><tbody>
            {[["c / n", "New mail"], ["/", "Search"], ["j / k", "Next / previous message"], ["r / a / f", "Reply / reply all / forward"], ["# or Delete", "Move to Trash (in Trash or Spam: delete forever)"], ["e", "Archive"], ["!", "Mark as spam"],
              ["Shift+U / Shift+I", "Mark unread / read"], ["s", "Flag for follow-up"], ["g then i/s/d/t/u", "Go to Inbox / Sent / Drafts / Trash / Unread"], ["Ctrl+Enter", "Send (in composer)"], ["Ctrl+S", "Save draft"], ["Ctrl+Z", "Undo last action"], ["Esc", "Close message"], ["↑ / ↓, Enter, Space", "In the message list: move, open, select"], ["?", "This help"]]
              .map(([k, d]) => <tr key={k}><td><code>{k}</code></td><td>{tr(d!)}</td></tr>)}
          </tbody></table>
        </Modal>
      )}
    </div>
  );
}

function AdvancedSearch({ folders, tags, onClose, onSearch }: { folders: Folder[]; tags: Tag[]; onClose: () => void; onSearch: (q: string) => void }) {
  const [f, setF] = useState({ words: "", from: "", to: "", cc: "", bcc: "", content: "", subject: "", folder: "", tag: "", after: "", before: "", status: "", attachment: false, filename: "" });
  const q = (v: string) => (/\s/.test(v) ? `"${v.replace(/"/g, "")}"` : v);
  const build = () => [
    f.from && `from:${q(f.from)}`, f.to && `to:${q(f.to)}`, f.cc && `cc:${q(f.cc)}`, f.bcc && `bcc:${q(f.bcc)}`, f.content && `attachment:${q(f.content)}`, f.subject && `subject:${q(f.subject)}`, f.folder && `in:${q(f.folder)}`, f.tag && `tag:${q(f.tag)}`,
    f.after && `after:${f.after}`, f.before && `before:${f.before}`, f.status && `is:${f.status}`, f.attachment && "has:attachment", f.filename && `filename:${q(f.filename)}`, f.words,
  ].filter(Boolean).join(" ");
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.type === "checkbox" ? (e.target as HTMLInputElement).checked : e.target.value });
  return (
    <Modal title={tr("Advanced search")} onClose={onClose} dirty={Boolean(build())}>
      <form style={{ display: "grid", gap: 8 }} onSubmit={(e) => { e.preventDefault(); onSearch(build()); }}>
        <label className="muted">{tr("Has the words")}<input className="input" value={f.words} onChange={set("words")} autoFocus /></label>
        <div className="row"><label className="muted" style={{ flex: 1 }}>{tr("From")}<input className="input" value={f.from} onChange={set("from")} /></label><label className="muted" style={{ flex: 1 }}>{tr("To")}<input className="input" value={f.to} onChange={set("to")} /></label></div>
        <div className="row"><label className="muted" style={{ flex: 1 }}>{tr("Cc")}<input className="input" value={f.cc} onChange={set("cc")} /></label><label className="muted" style={{ flex: 1 }} title={tr("Only known for mail you sent")}>{tr("Bcc")}<input className="input" value={f.bcc} onChange={set("bcc")} /></label></div>
        <label className="muted">{tr("Subject")}<input className="input" value={f.subject} onChange={set("subject")} /></label>
        <div className="row">
          <label className="muted" style={{ flex: 1 }}>{tr("Folder")}<select className="input" value={f.folder} onChange={set("folder")}><option value="">{tr("Any (excl. Spam/Trash)")}</option>{folders.map((x) => <option key={x.id} value={x.kind === "custom" ? x.name : x.kind}>{folderLabel(x)}</option>)}</select></label>
          <label className="muted" style={{ flex: 1 }}>{tr("Tag")}<select className="input" value={f.tag} onChange={set("tag")}><option value="">{tr("Any")}</option>{tags.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}</select></label>
        </div>
        <div className="row"><label className="muted" style={{ flex: 1 }}>{tr("After")}<input className="input" type="date" value={f.after} onChange={set("after")} /></label><label className="muted" style={{ flex: 1 }}>{tr("Before")}<input className="input" type="date" value={f.before} onChange={set("before")} /></label></div>
        <div className="row">
          <label className="muted" style={{ flex: 1 }}>{tr("Status")}<select className="input" value={f.status} onChange={set("status")}><option value="">{tr("Any")}</option><option value="unread">{tr("Unread")}</option><option value="read">{tr("Read")}</option><option value="flagged">{tr("Flagged")}</option><option value="answered">{tr("Replied")}</option><option value="archived">{tr("Archived")}</option></select></label>
          <label className="muted" style={{ flex: 1 }}>{tr("Attachment name")}<input className="input" value={f.filename} onChange={set("filename")} /></label>
        </div>
        <label className="muted" title={tr("PDF, Word, Excel, PowerPoint and OpenDocument files, and text, CSV, JSON, XML and HTML attachments (not scanned images)")}>{tr("Words inside attachments")}<input className="input" value={f.content} onChange={set("content")} /></label>
        <label className="row"><input type="checkbox" checked={f.attachment} onChange={set("attachment")} /> {tr("Has attachment")}</label>
        <div className="muted" style={{ fontSize: 10 }}>{tr("Query:")} <code>{build() || "—"}</code></div>
        <div className="row" style={{ justifyContent: "flex-end" }}><button type="button" className="btn" onClick={onClose}>{tr("Cancel")}</button><button className="btn btn-primary" disabled={!build()}>{tr("Search")}</button></div>
      </form>
    </Modal>
  );
}

/**
 * The folder drawer on phones behaves like a dialog while it is open: focus moves into it, Tab stays inside,
 * Esc closes it, and focus goes back to the menu button that opened it.
 */
function DrawerFocus({ target, onClose }: { target: React.RefObject<HTMLElement | null>; onClose: () => void }) {
  const trap = useDialogFocus(target, onClose);
  const trapRef = useRef(trap);
  useEffect(() => { trapRef.current = trap; });
  useEffect(() => {
    const el = target.current;
    if (!el) return;
    const k = (e: KeyboardEvent) => trapRef.current(e as unknown as React.KeyboardEvent);
    el.addEventListener("keydown", k);
    return () => el.removeEventListener("keydown", k);
  }, [target]);
  return null;
}
