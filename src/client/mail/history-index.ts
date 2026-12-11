"use client";
/**
 * Each history entry the mail app adds carries its position (history.state.__mailIdx), so a popstate handler can
 * tell which way the browser moved and how far: Settings undoes a cancelled Back by stepping forward again, and a
 * cancelled Forward by stepping back (as the admin console does, admin/dirty.ts).
 */
const IDX = "__mailIdx";
export const historyIndexOf = (state: unknown): number => {
  const v = (state as Record<string, unknown> | null)?.[IDX];
  return typeof v === "number" ? v : 0;
};
let currentIdx = typeof window === "undefined" ? 0 : historyIndexOf(window.history.state);

/** The position of the entry the app last showed (updated by pushPlace / replacePlace / notePop). */
export const currentHistoryIndex = () => currentIdx;

/** A new place: a new history entry, one position further on. */
export function pushPlace(url: string) {
  currentIdx = historyIndexOf(window.history.state) + 1;
  window.history.pushState({ [IDX]: currentIdx }, "", url);
}
/** The same place, a different address: the current entry keeps its position. */
export function replacePlace(url: string) {
  currentIdx = historyIndexOf(window.history.state);
  window.history.replaceState({ [IDX]: currentIdx }, "", url);
}
/** Back / Forward landed on this entry (call from the app's own popstate handler). */
export function notePop(state: unknown) { currentIdx = historyIndexOf(state); }
