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
import { Menu as MenuIcon } from "lucide-react";

let cleanup: (() => void) | null = null;

function findLayout(from: Element | null, selector?: string): HTMLElement | null {
  if (selector) return document.querySelector<HTMLElement>(selector);
  return (from?.closest(".app-layout") as HTMLElement | null) ?? document.querySelector<HTMLElement>(".main .app-layout, .app-layout");
}

export function closeSideDrawer() {
  document.querySelectorAll(".app-layout.side-open").forEach((el) => el.classList.remove("side-open"));
  cleanup?.();
  cleanup = null;
}

/** Opens or closes the drawer of `layout` (default: the first `.app-layout` on the page). Returns whether it is now open. */
export function toggleSideDrawer(layout?: HTMLElement | null): boolean {
  const el = layout ?? findLayout(null);
  if (!el) return false;
  if (el.classList.contains("side-open")) { closeSideDrawer(); return false; }
  closeSideDrawer();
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
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); closeSideDrawer(); } };
  document.addEventListener("pointerdown", onDown, true);
  side?.addEventListener("click", onClick);
  window.addEventListener("keydown", onKey, true);
  cleanup = () => {
    document.removeEventListener("pointerdown", onDown, true);
    side?.removeEventListener("click", onClick);
    window.removeEventListener("keydown", onKey, true);
  };
  side?.querySelector<HTMLElement>("button, a, input")?.focus({ preventScroll: true });
  return true;
}

/** Hamburger button that opens the side navigation on narrow screens (hidden on wide ones). */
export function SideToggle({ layout, label = "Show navigation", className }: { layout?: string; label?: string; className?: string }) {
  return (
    <button type="button" className={`icon-btn side-toggle${className ? ` ${className}` : ""}`} data-side-toggle title={label} aria-label={label}
      onClick={(e) => toggleSideDrawer(findLayout(e.currentTarget, layout))}>
      <MenuIcon size={20} strokeWidth={1.6} />
    </button>
  );
}
