"use client";
/**
 * Unsaved changes in the admin console. A section (or a form inside it) calls useAdminDirty(isDirty);
 * switching sections, going back from a detail view, the browser's Back/Forward or leaving the page
 * first asks before those edits are lost.
 */
import { useEffect, useId } from "react";
import { askConfirm } from "../apps/dialogs";
import { t } from "../i18n";

const dirty = new Set<string>();

/** Registers this component's unsaved state for as long as it is mounted. */
export function useAdminDirty(isDirty: boolean) {
  const id = useId();
  useEffect(() => {
    if (isDirty) dirty.add(id); else dirty.delete(id);
    return () => { dirty.delete(id); };
  }, [id, isDirty]);
}

export const hasUnsavedAdminChanges = () => dirty.size > 0;

/**
 * Resolves true when it's fine to move on: nothing unsaved, or the admin chose to discard it. The registrations
 * stay: the forms they belong to go away with the move and remove their own, and one that stays on screen
 * (the move didn't reach it) still holds its edits, so it keeps being guarded.
 */
export async function confirmLeave(): Promise<boolean> {
  if (!dirty.size) return true;
  return askConfirm(t("You have unsaved changes on this page. Leave without saving them?"), { title: t("Discard changes?"), ok: "Discard changes", danger: true });
}

/** A form's values as text, for telling whether they changed since it opened (Sets compare by their items). */
export const snapshot = (v: unknown) => JSON.stringify(v, (_k, x: unknown) => (x instanceof Set ? [...x].sort() : x));

// ---------------------------------------------------------------- Back/Forward
// Each history entry the console adds carries its position (history.state.__adminIdx), so a popstate tells
// which way the browser moved and how far: cancelling a Back steps forward again, cancelling a Forward steps back.
const IDX = "__adminIdx";
const hasIdx = (state: unknown) => typeof (state as Record<string, unknown> | null)?.[IDX] === "number";
const idxOf = (state: unknown): number => (hasIdx(state) ? (state as Record<string, number>)[IDX]! : 0);
let currentIdx = typeof window === "undefined" ? 0 : idxOf(window.history.state);

/** Moves the console to `url` (same page, new query), as a new history entry or in place of the current one. */
export function navigateAdmin(url: string, opts: { replace?: boolean } = {}) {
  if (opts.replace) { window.history.replaceState({ [IDX]: currentIdx }, "", url); return; }
  currentIdx += 1;
  window.history.pushState({ [IDX]: currentIdx }, "", url);
}

/**
 * Installed once by the console: with unsaved changes, the browser's Back/Forward first asks. This capture
 * listener runs before the Next.js router's own (which would show the other view and lose the edits), then
 * either hands the move on or undoes it.
 */
export function useAdminHistoryGuard() {
  useEffect(() => {
    currentIdx = idxOf(window.history.state);
    // The entry the console opened on has no position yet: give it one (keeping the router's own state), so
    // coming back to it is recognised like any other.
    if (!hasIdx(window.history.state)) window.history.replaceState({ ...(window.history.state as Record<string, unknown> | null), [IDX]: currentIdx }, "");
    let passThrough = false, asking = false;
    let undoTo: number | null = null; // while stepping back to the entry with the edits: its position
    let undoTimer: ReturnType<typeof setTimeout> | undefined;
    const onPop = (e: PopStateEvent) => {
      const idx = idxOf(e.state);
      if (passThrough) { passThrough = false; currentIdx = idx; return; }
      // Our own step back to where the edits are (an entry without a position can only be that step's end).
      if (undoTo !== null && (idx === undoTo || !hasIdx(e.state))) { currentIdx = undoTo; undoTo = null; clearTimeout(undoTimer); e.stopImmediatePropagation(); return; }
      if (!dirty.size && !asking) { currentIdx = idx; return; }
      e.stopImmediatePropagation();
      if (asking) return; // further Back/Forward while asking: the answer below looks at where the browser ended up
      asking = true;
      void confirmLeave().then((ok) => {
        asking = false;
        // Where the browser is now, which may be several entries away if Back/Forward was pressed again meanwhile.
        const state = window.history.state as unknown;
        if (ok) { passThrough = true; window.dispatchEvent(new PopStateEvent("popstate", { state })); return; }
        // How far to step to get back; an entry without a position (not added by the console) counts as one step back.
        const delta = hasIdx(state) ? currentIdx - idxOf(state) : 1;
        if (!delta) return; // already back where the edits are
        undoTo = currentIdx;
        window.history.go(delta);
        // Normally the popstate arriving at undoTo ends the step. Only if it goes nowhere (no such entry, so no
        // popstate comes) does this let go, so the flag can't swallow a later Back.
        clearTimeout(undoTimer);
        undoTimer = setTimeout(() => { undoTo = null; }, 5000);
      });
    };
    window.addEventListener("popstate", onPop, { capture: true });
    return () => { clearTimeout(undoTimer); window.removeEventListener("popstate", onPop, { capture: true }); };
  }, []);
}
