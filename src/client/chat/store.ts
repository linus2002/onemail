"use client";
/**
 * Shared state of the chat panel: whether it is open, which conversation to show, unread counts for the rail
 * badge, and a counter bumped on chat changes (what is on screen refetches when it moves).
 *
 * Live changes arrive through the app's one events stream (MailApp): it re-sends "chat.changed" events to the
 * window as CHAT_EVENT, so chat doesn't open a second connection. In a busy organization these come often, so they
 * are gathered: one refetch for a burst of changes, none while the page is hidden (one when it shows again), and
 * the badge's counts at most every few seconds (every half minute while the page is hidden, so the badge and the
 * tab's unread count keep up without much traffic).
 */
import { useSyncExternalStore } from "react";
import { api } from "../api";

export const CHAT_EVENT = "bishnoi:chat-changed";
/** "chat.typing" events, re-sent the same way: detail { conversationId, parentId, userId, name }. */
export const CHAT_TYPING_EVENT = "bishnoi:chat-typing";

export type ChatSummary = { unread: number; chats: number; channels: number; threads: number };
/** A conversation (and thread) to show; seq tells a second request for the same one from the first. */
export type ChatTarget = { id: string; thread: string | null; seq: number };
type State = { open: boolean; target: ChatTarget | null; summary: ChatSummary; tick: number; changed: string | null };

const EMPTY: ChatSummary = { unread: 0, chats: 0, channels: 0, threads: 0 };
let state: State = { open: false, target: null, summary: EMPTY, tick: 0, changed: null };
const SERVER_STATE = state;
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => { state = { ...state, ...patch }; listeners.forEach((l) => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function useChat(): State {
  return useSyncExternalStore(subscribe, () => state, () => SERVER_STATE);
}

export function setChatOpen(open: boolean) { set({ open, ...(open ? {} : { target: null }) }); }
export function toggleChat() { setChatOpen(!state.open); }
let targetSeq = 0;
/**
 * Opens the panel on a conversation: its id, or a notification's link after "chat:" ("<conversation>:<message>"
 * or "<conversation>:<message>:<thread>" for a reply in a thread).
 */
export function openChat(link: string) {
  const [id, , thread] = link.split(":");
  if (id) set({ open: true, target: { id, thread: thread || null, seq: ++targetSeq } });
}
export function clearTarget() { set({ target: null }); }

/** The badge's counts are fetched at most this often (while the page is hidden: HIDDEN_SUMMARY_EVERY_MS). */
const SUMMARY_EVERY_MS = 3000;
const HIDDEN_SUMMARY_EVERY_MS = 30_000;
let loading: Promise<void> | null = null;
let lastSummary = 0;
let summaryTimer: ReturnType<typeof setTimeout> | undefined;
export function refreshSummary(): Promise<void> {
  lastSummary = Date.now();
  loading ??= api<ChatSummary>("chat/summary").then((s) => set({ summary: s }), () => undefined).finally(() => { loading = null; });
  return loading;
}
/** Recounts the badge soon: right away when it hasn't been for a while, else once the few seconds are up. */
let summaryDue = 0;
function summarySoon(every = SUMMARY_EVERY_MS) {
  const wait = Math.max(300, every - (Date.now() - lastSummary));
  // One already planned as soon (or sooner) stays; a slow one planned while hidden gives way to a sooner one.
  if (summaryTimer && summaryDue <= Date.now() + wait) return;
  clearTimeout(summaryTimer);
  summaryDue = Date.now() + wait;
  summaryTimer = setTimeout(() => { summaryTimer = undefined; void refreshSummary(); }, wait);
}

/** A conversation changed through this tab's own action: what is on screen refetches now, the badge is recounted. */
export function chatChanged(conversationId: string | null) {
  set({ tick: state.tick + 1, changed: conversationId });
  summarySoon();
}

const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
let pending: Set<string | null> | null = null;
let pendingTimer: ReturnType<typeof setTimeout> | undefined;
let waitingForVisible = false;
function flush() {
  pendingTimer = undefined;
  if (!pending) return;
  if (hidden()) {
    // Nothing on screen to refresh: once, when the page shows again. The badge keeps counting, slowly.
    summarySoon(HIDDEN_SUMMARY_EVERY_MS);
    if (!waitingForVisible) {
      waitingForVisible = true;
      const onVisible = () => {
        if (hidden()) return;
        document.removeEventListener("visibilitychange", onVisible);
        waitingForVisible = false;
        flush();
      };
      document.addEventListener("visibilitychange", onVisible);
    }
    return;
  }
  const ids = [...pending];
  pending = null;
  chatChanged(ids.length === 1 ? ids[0]! : null);
}
/** A live change from the events stream: changes within a short time are refetched together. */
export function liveChatChanged(conversationId: string | null) {
  (pending ??= new Set()).add(conversationId);
  if (waitingForVisible) summarySoon(HIDDEN_SUMMARY_EVERY_MS);
  else if (!pendingTimer) pendingTimer = setTimeout(flush, 400);
}
