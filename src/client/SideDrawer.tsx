"use client";
/**
 * Mobile side navigation for the `.app-layout` / `.app-side` pages (Calendar, Contacts, Notes, ToDo,
 * Bookmarks, Streams, Admin). Under 900px wide `.app-side` is hidden; adding the class `side-open` to its
 * `.app-layout` shows it as an off-canvas drawer with a backdrop (globals.css). While it is open, a tap
 * outside it, Esc, or choosing a button/link inside it closes it again.
 *
 * Usage: put <SideToggle /> in the page's toolbar (it only shows on narrow screens). It finds the
 * `.app-layout` it sits in; pass `layout` (a CSS selector) when the button lives outside it.
 */
import { useSyncExternalStore } from "react";
import { Menu as MenuIcon } from "lucide-react";
import { useT } from "./i18n";

let cleanup: (() => void) | null = null;
/** Whether a drawer is open, for the toggles' aria-expanded (useSideDrawerOpen). */
let drawerOpen = false;
const listeners = new Set<() => void>();
const setDrawerOpen = (open: boolean) => { if (open === drawerOpen) return; drawerOpen = open; listeners.forEach((l) => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
/** True while a side drawer is open (narrow screens). */
export function useSideDrawerOpen(): boolean {
  return useSyncExternalStore(subscribe, () => drawerOpen, () => false);
}
/** The control that opened the drawer (focus returns to it when the drawer closes). */
let opener: HTMLElement | null = null;

function findLayout(from: Element | null, selector?: string): HTMLElement | null {
  if (selector) return document.querySelector<HTMLElement>(selector);
  return (from?.closest(".app-layout") as HTMLElement | null) ?? document.querySelector<HTMLElement>(".main .app-layout, .app-layout");
}

export function closeSideDrawer() {
  const wasOpen = document.querySelector(".app-layout.side-open") !== null;
  document.querySelectorAll(".app-layout.side-open").forEach((el) => el.classList.remove("side-open"));
  cleanup?.();
  cleanup = null;
  setDrawerOpen(false);
  // Focus goes back to the button that opened the drawer, if it was still inside the drawer (now hidden).
  if (wasOpen && opener && (!document.activeElement || document.activeElement === document.body || document.activeElement.closest(".app-side"))) opener.focus({ preventScroll: true });
  opener = null;
}

/** Opens or closes the drawer of `layout` (default: the first `.app-layout` on the page). Returns whether it is now open. */
export function toggleSideDrawer(layout?: HTMLElement | null): boolean {
  const el = layout ?? findLayout(null);
  if (!el) return false;
  if (el.classList.contains("side-open")) { closeSideDrawer(); return false; }
  closeSideDrawer();
  opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : document.querySelector<HTMLElement>("[data-side-toggle]");
  el.classList.add("side-open");
  const side = el.querySelector<HTMLElement>(".app-side");
  const onDown = (e: PointerEvent) => {
    const t = e.target as Element | null;
    if (t?.closest("[data-side-toggle]")) return; // the toggle handles itself
    if (side && t && side.contains(t)) return;
    closeSideDrawer();
  };
  const onClick = (e: MouseEvent) => {
    // Picking something in the drawer (a nav item, "New event"…) closes it; form fields inside it don't.
    const t = e.target as Element | null;
    const hit = t?.closest("button, a, [role='option'], [role='menuitem'], [role='tab']");
    if (hit && side?.contains(hit) && !hit.closest("[data-keep-drawer]")) setTimeout(closeSideDrawer, 0);
  };
  const onKey = (e: KeyboardEvent) => {
    // A dialog on top has the keyboard (its own Esc and Tab), not the drawer under it.
    if (document.querySelector('[aria-modal="true"]')) return;
    if (e.key === "Escape") { e.stopPropagation(); closeSideDrawer(); return; }
    // Like a dialog while it is open: Tab goes round the drawer's controls instead of into the page behind it.
    if (e.key !== "Tab" || !side) return;
    const f = [...side.querySelectorAll<HTMLElement>("button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])")].filter((x) => x.offsetParent !== null);
    if (!f.length) return;
    const first = f[0]!, last = f[f.length - 1]!;
    if (!side.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  document.addEventListener("pointerdown", onDown, true);
  side?.addEventListener("click", onClick);
  window.addEventListener("keydown", onKey, true);
  cleanup = () => {
    document.removeEventListener("pointerdown", onDown, true);
    side?.removeEventListener("click", onClick);
    window.removeEventListener("keydown", onKey, true);
  };
  setDrawerOpen(true);
  side?.querySelector<HTMLElement>("button, a, input")?.focus({ preventScroll: true });
  return true;
}

/** Hamburger button that opens the side navigation on narrow screens (hidden on wide ones). */
export function SideToggle({ layout, label: given, className }: { layout?: string; label?: string; className?: string }) {
  const tt = useT(); // rendered on the server too: English until hydrated
  const label = given ?? tt("Show navigation");
  const open = useSideDrawerOpen();
  return (
    <button type="button" className={`icon-btn side-toggle${className ? ` ${className}` : ""}`} data-side-toggle title={label} aria-label={label} aria-expanded={open}
      onClick={(e) => toggleSideDrawer(findLayout(e.currentTarget, layout))}>
      <MenuIcon size={20} strokeWidth={1.6} />
    </button>
  );
}
