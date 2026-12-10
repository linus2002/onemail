"use client";
import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { LayoutGrid } from "lucide-react";
import { t as tr } from "../i18n";

export interface LauncherItem {
  key: string;
  label: string;
  hint: string;
  Icon: ComponentType<{ size?: number; strokeWidth?: number }>;
  active?: boolean;
  onOpen: () => void;
}

/**
 * The app launcher: a grid of every app and the places outside them (Settings, Admin console…).
 * Type to filter, arrow keys move between tiles, Enter opens, Escape or a click outside closes.
 */
export function AppLauncher({ apps, more }: { apps: LauncherItem[]; more: LauncherItem[] }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const box = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    const match = (i: LauncherItem) => !t || i.label.toLowerCase().includes(t) || i.hint.toLowerCase().includes(t);
    return { apps: apps.filter(match), more: more.filter(match) };
  }, [apps, more, q]);
  const flat = [...shown.apps, ...shown.more];

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", away);
    input.current?.focus();
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const go = (i: LauncherItem | undefined) => { if (!i) return; setOpen(false); setQ(""); i.onOpen(); };
  const tile = (i: LauncherItem, n: number) => (
    <button key={i.key} type="button" role="menuitem" data-app={i.key} className={`launcher-tile${n === sel ? " sel" : ""}${i.active ? " current" : ""}`}
      title={i.hint} onMouseEnter={() => setSel(n)} onClick={() => go(i)}>
      <span className="ico"><i.Icon size={20} strokeWidth={1.7} /></span>
      <span className="name">{i.label}</span>
    </button>
  );

  return (
    <span ref={box} style={{ position: "relative" }}>
      <button className="icon-btn" title={tr("All apps")} aria-label={tr("All apps")} aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen((o) => !o); setQ(""); setSel(0); }}>
        <LayoutGrid size={19} strokeWidth={1.6} />
      </button>
      {open && (
        <div className="launcher" role="menu" aria-label={tr("All apps")}
          onKeyDown={(e) => {
            if (e.key === "Escape") { e.preventDefault(); setOpen(false); }
            else if (e.key === "Enter") { e.preventDefault(); go(flat[sel]); }
            else if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); setSel((s) => (flat.length ? (s + (e.key === "ArrowDown" ? 3 : 1)) % flat.length : 0)); }
            else if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); setSel((s) => (flat.length ? (s - (e.key === "ArrowUp" ? 3 : 1) + flat.length * 3) % flat.length : 0)); }
          }}>
          <input ref={input} className="input" placeholder={tr("Find an app")} aria-label={tr("Find an app")} value={q} onChange={(e) => { setQ(e.target.value); setSel(0); }} />
          {shown.apps.length > 0 && <div className="launcher-grid">{shown.apps.map((i, n) => tile(i, n))}</div>}
          {shown.more.length > 0 && <>
            <div className="launcher-title">{tr("More")}</div>
            <div className="launcher-grid">{shown.more.map((i, n) => tile(i, shown.apps.length + n))}</div>
          </>}
          {flat.length === 0 && <div className="muted" style={{ padding: "14px 4px", fontSize: 13 }}>{tr("Nothing matches “{query}”.", { query: q })}</div>}
        </div>
      )}
    </span>
  );
}
