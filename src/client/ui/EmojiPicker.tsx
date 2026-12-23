"use client";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Search, X } from "lucide-react";
import { useT } from "@/client/i18n";
import { EMOJI, EMOJI_CATEGORIES, moveInGrid, readRecent, rememberRecent, searchEmoji, type Emoji, type EmojiCategory } from "./emoji-data";

const COLS = 9;
const WIDTH = 332;
const HEIGHT = 360;

/** Where a popover of `w`×`h` goes next to `anchor`: below it, flipped above when there is no room, kept on screen. */
export function popoverPosition(anchor: DOMRect | null, w: number, h: number, vw: number, vh: number): { left: number; top: number } {
  if (!anchor) return { left: Math.max(8, (vw - w) / 2), top: Math.max(8, (vh - h) / 2) };
  let top = anchor.bottom + 6;
  if (top + h > vh - 8) top = anchor.top - h - 6 >= 8 ? anchor.top - h - 6 : Math.max(8, vh - h - 8);
  const left = Math.min(Math.max(8, anchor.left), Math.max(8, vw - w - 8));
  return { left, top };
}

/** Re-renders the caller when the window is resized or anything scrolls (a popover's anchor may have moved). */
export function usePopoverRelayout() {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const again = () => setTick((n) => n + 1);
    window.addEventListener("resize", again);
    window.addEventListener("scroll", again, true);
    return () => { window.removeEventListener("resize", again); window.removeEventListener("scroll", again, true); };
  }, []);
  return tick;
}

/** A floating emoji picker: category tabs, search by English name, recently used, arrow-key navigation. */
export function EmojiPicker({ onPick, onClose, anchor }: { onPick: (emoji: string) => void; onClose: () => void; anchor?: HTMLElement | null }) {
  const tr = useT();
  const box = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [cat, setCat] = useState<EmojiCategory | "recent">(() => (readRecent().length ? "recent" : "smileys"));
  const [recent, setRecent] = useState<string[]>(readRecent);
  const [active, setActive] = useState(0);

  const labels: Record<EmojiCategory | "recent", string> = {
    recent: tr("Recently used"), smileys: tr("Smileys"), people: tr("People"), nature: tr("Nature"), food: tr("Food"),
    activities: tr("Activities"), travel: tr("Travel"), objects: tr("Objects"), symbols: tr("Symbols"),
  };
  const icons: Record<EmojiCategory | "recent", string> = {
    recent: "🕘", smileys: "😀", people: "👋", nature: "🌿", food: "🍔", activities: "⚽", travel: "✈️", objects: "💡", symbols: "❤️",
  };

  const shown: Emoji[] = useMemo(() => {
    if (query.trim()) return searchEmoji(query);
    if (cat === "recent") return recent.map((c) => EMOJI.find((e) => e.char === c) ?? { char: c, name: c, cat: "symbols" as const });
    return EMOJI.filter((e) => e.cat === cat);
  }, [query, cat, recent]);

  // Re-placed when the window is resized or scrolled (the anchor may move); narrower on a small screen.
  usePopoverRelayout();
  const size = typeof window === "undefined" ? { w: WIDTH, h: HEIGHT } : { w: Math.min(WIDTH, window.innerWidth - 16), h: Math.min(HEIGHT, window.innerHeight - 16) };
  const pos = typeof window === "undefined" ? null
    : popoverPosition(anchor?.getBoundingClientRect() ?? null, size.w, size.h, window.innerWidth, window.innerHeight);
  const uid = useId();
  const cellId = (i: number) => `${uid}-e${i}`;
  const tabId = (c: string) => `${uid}-t-${c}`;
  const panelId = `${uid}-panel`;

  useEffect(() => { search.current?.focus(); }, []);

  /** The latest onClose: the page listener below is added once, not again on every render (scrolling re-renders the picker). */
  const closeRef = useRef(onClose);
  useLayoutEffect(() => { closeRef.current = onClose; });
  useEffect(() => {
    const down = (e: MouseEvent) => {
      const target = e.target as Node;
      if (box.current?.contains(target) || anchor?.contains(target)) return;
      const hadFocus = box.current?.contains(document.activeElement);
      closeRef.current();
      // Clicked somewhere that takes no focus: back to the button that opened the picker, not to the page (where keys are shortcuts).
      if (hadFocus) requestAnimationFrame(() => { if (document.activeElement === document.body || !document.activeElement) anchor?.focus({ preventScroll: true }); });
    };
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [anchor]);

  useEffect(() => {
    grid.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const pick = (e: string) => {
    setRecent(rememberRecent(e));
    onPick(e);
  };

  const tabs: (EmojiCategory | "recent")[] = recent.length ? ["recent", ...EMOJI_CATEGORIES] : EMOJI_CATEGORIES;
  const onKey = (e: React.KeyboardEvent) => {
    // React events bubble through the portal to the opener's handlers (toolbars, the composer's shortcuts): not these keys.
    e.stopPropagation();
    if (e.key === "Escape") { e.preventDefault(); anchor?.focus({ preventScroll: true }); onClose(); return; }
    // On a category tab, left and right move between the tabs.
    const tab = (e.target as HTMLElement).closest?.("[role='tab']");
    if (tab && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      const i = tabs.indexOf(cat), next = tabs[(i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length]!;
      setCat(next); setActive(0);
      document.getElementById(tabId(next))?.focus();
      return;
    }
    if (e.key === "Enter") {
      const em = shown[active];
      if (em) { e.preventDefault(); pick(em.char); }
      return;
    }
    if (["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) {
      // In the search box, left/right still move the caret.
      if (e.target === search.current && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
      e.preventDefault();
      setActive((i) => moveInGrid(i, e.key, COLS, shown.length));
    }
  };

  if (typeof document === "undefined") return <></>;
  return createPortal(
    <div ref={box} className="emoji-pop" role="dialog" aria-label={tr("Emoji")} onKeyDown={onKey}
      style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, width: size.w, height: size.h }}>
      <div className="emoji-search">
        <Search size={14} aria-hidden />
        <input ref={search} value={query} placeholder={tr("Search emoji")} aria-label={tr("Search emoji")}
          role="combobox" aria-expanded aria-controls={`${uid}-grid`} aria-autocomplete="list" aria-activedescendant={shown[active] ? cellId(active) : undefined}
          onChange={(e) => { setQuery(e.target.value); setActive(0); }} />
        {query && <button type="button" className="icon-btn sm" aria-label={tr("Clear search")} onClick={() => { setQuery(""); setActive(0); search.current?.focus(); }}><X size={14} /></button>}
      </div>
      {!query.trim() && (
        <div className="emoji-tabs" role="tablist">
          {tabs.map((c) => (
            <button key={c} id={tabId(c)} type="button" role="tab" aria-selected={cat === c} aria-controls={panelId} tabIndex={cat === c ? 0 : -1} title={labels[c]} aria-label={labels[c]}
              className={cat === c ? "on" : undefined} onClick={() => { setCat(c); setActive(0); }}>{icons[c]}</button>
          ))}
        </div>
      )}
      <div className="emoji-panel" id={panelId} {...(query.trim() ? {} : { role: "tabpanel", "aria-labelledby": tabId(cat) })}>
        <div className="emoji-head">{query.trim() ? tr("Search results") : labels[cat]}</div>
        {/* The emoji themselves name each option, so assistive technology reads them in the person's language (the English names are only for search). */}
        <div ref={grid} id={`${uid}-grid`} className="emoji-grid" role="listbox" aria-label={query.trim() ? tr("Search results") : labels[cat]}
          style={{ gridTemplateColumns: `repeat(${COLS}, 1fr)` }}>
          {shown.map((e, i) => (
            <button key={`${e.char}-${i}`} id={cellId(i)} type="button" role="option" aria-selected={i === active} data-i={i} tabIndex={-1}
              className={i === active ? "on" : undefined} onMouseEnter={() => setActive(i)} onClick={() => pick(e.char)}>{e.char}</button>
          ))}
          {shown.length === 0 && <div className="emoji-empty">{tr("No emoji found")}</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
