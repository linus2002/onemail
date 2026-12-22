"use client";
/**
 * Shared state of the chat panel: whether it is open, which conversation to show, unread counts for the rail
 * badge, and a counter bumped on every live chat change (lists refetch when it moves).
 *
 * Live changes arrive through the app's one events stream (MailApp): it re-sends "chat.changed" events to the
 * window as CHAT_EVENT, so chat doesn't open a second connection.
 */
import { useSyncExternalStore } from "react";
import { api } from "../api";

export const CHAT_EVENT = "bishnoi:chat-changed";
/** "chat.typing" events, re-sent the same way: detail { conversationId, userId, name }. */
export const CHAT_TYPING_EVENT = "bishnoi:chat-typing";

export type ChatSummary = { unread: number; chats: number; channels: number; threads: number };
type State = { open: boolean; target: string | null; summary: ChatSummary; tick: number; changed: string | null };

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
/** Opens the panel on a conversation (a notification's "chat:<id>" link). */
export function openChat(conversationId: string) { set({ open: true, target: conversationId }); }
export function clearTarget() { set({ target: null }); }

let loading: Promise<void> | null = null;
export function refreshSummary(): Promise<void> {
  loading ??= api<ChatSummary>("chat/summary").then((s) => set({ summary: s }), () => undefined).finally(() => { loading = null; });
  return loading;
}

let timer: ReturnType<typeof setTimeout> | undefined;
/** A conversation changed (live event or this tab's own action): lists refetch, the badge is recounted. */
export function chatChanged(conversationId: string | null) {
  set({ tick: state.tick + 1, changed: conversationId });
  clearTimeout(timer);
  timer = setTimeout(() => void refreshSummary(), 300);
}
