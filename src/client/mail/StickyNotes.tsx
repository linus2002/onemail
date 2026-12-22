"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { GripVertical, PanelRightOpen, Plus, Trash2, X } from "lucide-react";
import { api } from "../api";
import { isModalOpen, useToast } from "./ui";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";
import { clampAll, clampPos, FLOAT_W, prunePositions, readPositions, writePositions, type Pos, type Positions } from "./sticky-positions";

/** Sticky notes live in the user's Notes, in their own notebook, so the Notes app shows them too. */
const BOOK = "Sticky notes";
const COLORS = ["yellow", "green", "blue", "pink", "purple"] as const;
type Color = (typeof COLORS)[number];
const BG: Record<Color, string> = { yellow: "#fff8d6", green: "#e6f6ea", blue: "#e7f0ff", pink: "#fde8ef", purple: "#f1e9fe" };
const COLOR_NAME: Record<Color, string> = { yellow: "Yellow", green: "Green", blue: "Blue", pink: "Pink", purple: "Purple" };

/** dirty: typed here and not saved yet (a refresh then keeps what is typed). */
interface Note { id: string; text: string; color: string; notebook: string; updatedAt: string; role?: string; dirty?: boolean }

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const toHtml = (text: string) => text.split("\n").map((l) => `<p>${escape(l) || "<br>"}</p>`).join("");
const colorOf = (c: string): Color => ((COLORS as readonly string[]).includes(c) ? (c as Color) : "yellow");

/** How long a deleted sticky note can be brought back before it is deleted for good. */
const UNDO_MS = 6000;

// ---------------------------------------------------------------- notes placed on the screen
/**
 * Notes dragged out of the panel stay where they were dropped, on top of the page, until they are put back.
 * Positions are kept in this browser, per person (sticky-positions.ts).
 */
const clamp = (p: Pos): Pos => clampPos(p, window.innerWidth, window.innerHeight);
/** How long a fetched copy of the notes counts as fresh before a save checks the note wasn't changed elsewhere. */
const FRESH_MS = 30_000;
/** Puts the keyboard back on a note's handle after it moved (it is drawn somewhere else, as a new element). */
const focusGrip = (id: string) => requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-sticky-grip="${CSS.escape(id)}"]`)?.focus());

/** A drag in progress: the note, where the pointer grabbed it (offset inside the note), and where it is now. */
type Drag = { id: string; dx: number; dy: number; x: number; y: number; moved: boolean; startX: number; startY: number };

export function StickyNotes({ open, onClose, userId }: { open: boolean; onClose: () => void; userId: string }) {
  const toast = useToast();
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Read once, on the first render in the browser (the server render has no storage and no notes to place).
  // Clamped to the window as read (it may be smaller than when the notes were placed).
  const [positions, setPositions] = useState<Positions>(() => (typeof window === "undefined" ? {} : readPositions(userId, window.innerWidth, window.innerHeight)));
  const [drag, setDrag] = useState<Drag | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const placedCount = Object.keys(positions).length;

  const savePositions = useCallback((next: Positions) => { setPositions(next); writePositions(userId, next); }, [userId]);

  /** Notes deleted here whose deletion waits for the Undo toast: a refresh doesn't bring them back meanwhile. */
  const deleting = useRef(new Set<string>());
  const lastLoad = useRef(0);
  const fetchMine = useCallback(async () => (await api<Note[]>("notes")).filter((n) => n.notebook === BOOK && (n.role ?? "owner") === "owner" && !deleting.current.has(n.id)), []);
  /**
   * (Re)loads the notes. What the server has wins (changed or deleted in the Notes app or on another device, new ones
   * appear), except a note with typing not saved yet, which keeps what is typed. Notes on the screen stay meanwhile.
   */
  const load = useCallback(async () => {
    try {
      const fresh = await fetchMine();
      lastLoad.current = Date.now();
      setLoadError(null);
      setNotes((cur) => {
        const mine = new Map((cur ?? []).map((n) => [n.id, n]));
        // A copy saved here after this list was read (a save racing the refresh) is newer than it: kept too.
        return fresh.map((n) => { const local = mine.get(n.id); return local && (local.dirty || Date.parse(local.updatedAt) > Date.parse(n.updatedAt)) ? local : n; });
      });
    } catch (e) { setLoadError(errText(e)); }
  }, [fetchMine]);
  // Loaded whenever the panel opens, and straight away when notes are placed on the screen (they show without it).
  const wanted = open || placedCount > 0;
  useEffect(() => {
    if (!wanted) return;
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [open, wanted, load]);
  // Coming back to the window (from the Notes app in another tab, another device…) brings the notes up to date.
  useEffect(() => {
    if (!wanted) return;
    const onFocus = () => { if (Date.now() - lastLoad.current > 5000) void load(); };
    const onVisible = () => { if (!document.hidden) onFocus(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onVisible); };
  }, [wanted, load]);

  // A smaller window keeps every placed note reachable.
  useEffect(() => {
    const onResize = () => setPositions((p) => {
      const next = clampAll(p, window.innerWidth, window.innerHeight);
      writePositions(userId, next);
      return next;
    });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [userId]);

  useEffect(() => {
    if (!open) return;
    // Esc closes the panel only when it is what Esc is meant for: not handled already, no dialog open,
    // and focus inside the panel (or nowhere in particular). Notes on the screen stay.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isModalOpen()) return;
      const active = document.activeElement;
      if (active && active !== document.body && !panel.current?.contains(active)) return;
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  /** What was typed or chosen in a note, kept here too, so moving it (a new note component) shows it as it is. */
  const keep = useCallback((id: string, patch: Partial<Pick<Note, "text" | "color">>) => {
    setNotes((x) => x && x.map((n) => (n.id === id ? { ...n, ...patch, ...(patch.text !== undefined ? { dirty: true } : {}) } : n)));
  }, []);

  const notesRef = useRef(notes);
  useEffect(() => { notesRef.current = notes; }, [notes]);
  /**
   * Saves what was typed. When the copy shown may be old, the note is checked first: changed elsewhere since it was
   * loaded, it isn't overwritten (the newer text is shown instead); deleted elsewhere, it goes away here too.
   */
  const saveText = useCallback(async (id: string, text: string) => {
    const base = notesRef.current?.find((n) => n.id === id)?.updatedAt;
    if (Date.now() - lastLoad.current > FRESH_MS) {
      const fresh = await fetchMine();
      lastLoad.current = Date.now();
      const server = fresh.find((n) => n.id === id);
      if (!server) {
        setNotes((x) => x && x.filter((n) => n.id !== id));
        toast({ text: t("This sticky note was deleted somewhere else.") });
        return;
      }
      if (base && Date.parse(server.updatedAt) > Date.parse(base)) {
        setNotes((x) => x && x.map((n) => (n.id === id ? server : n)));
        toast({ text: t("This sticky note was changed somewhere else, so it now shows the latest version.") });
        return;
      }
    }
    let row: Note;
    try {
      row = await api<Note>(`notes/${id}`, { method: "PATCH", body: { title: text.split("\n")[0]!.slice(0, 120), html: toHtml(text), ...(base ? { baseUpdatedAt: base } : {}) } });
    } catch (e) {
      // Changed somewhere else since this copy was loaded: show the newer text instead of overwriting it.
      if ((e as { code?: string }).code !== "conflict") throw e;
      const server = (await fetchMine()).find((n) => n.id === id);
      lastLoad.current = Date.now();
      if (server) setNotes((x) => x && x.map((n) => (n.id === id ? server : n)));
      toast({ text: t("This sticky note was changed somewhere else, so it now shows the latest version.") });
      return;
    }
    // Still dirty if more was typed while this was saving.
    setNotes((x) => x && x.map((n) => (n.id === id ? { ...n, updatedAt: row.updatedAt, dirty: n.text !== text } : n)));
  }, [toast, fetchMine]);
  const saveColor = useCallback(async (id: string, color: Color) => {
    const row = await api<Note>(`notes/${id}`, { method: "PATCH", body: { color } });
    setNotes((x) => x && x.map((n) => (n.id === id ? { ...n, updatedAt: row.updatedAt } : n)));
  }, []);

  /**
   * Takes the note out of the list at once but deletes it (also from the Notes app) only after the Undo
   * toast has gone, so Undo brings it back as it was (in the same place). Closing the panel doesn't cancel the deletion.
   */
  const remove = (gone: Note) => {
    // What was typed is saved before this (Sticky's remove), so the copy Undo brings back isn't waiting for a save.
    const n = { ...gone, dirty: false };
    let undone = false;
    const pos = positions[n.id];
    deleting.current.add(n.id);
    setNotes((x) => (x ?? []).filter((o) => o.id !== n.id));
    const timer = setTimeout(() => {
      if (undone) return;
      api(`notes/${n.id}`, { method: "DELETE" }).then(() => deleting.current.delete(n.id), (e: unknown) => {
        deleting.current.delete(n.id);
        toast({ text: errText(e), kind: "error" });
        setNotes((x) => (x && !x.some((o) => o.id === n.id) ? [n, ...x] : x));
      });
    }, UNDO_MS);
    toast({ text: t("Sticky note deleted"), ttl: UNDO_MS, action: { label: t("Undo"), run: () => {
      undone = true;
      clearTimeout(timer);
      deleting.current.delete(n.id);
      setNotes((x) => (x && !x.some((o) => o.id === n.id) ? [n, ...x] : x));
      if (pos) savePositions({ ...readPositions(userId, window.innerWidth, window.innerHeight), [n.id]: pos });
    } } });
  };

  const add = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const n = await api<Note>("notes", { body: { title: "", html: "", color: "yellow", notebook: BOOK } });
      setNotes((x) => [{ ...n, text: "" }, ...(x ?? [])]);
      requestAnimationFrame(() => panel.current?.querySelector<HTMLTextAreaElement>(".sticky textarea")?.focus());
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); }
  };

  // ---------------------------------------------------------------- dragging
  /** Where a note without a position goes when placed from the keyboard: left of the panel, a little lower each time. */
  const defaultSpot = (): Pos => {
    const r = panel.current?.getBoundingClientRect();
    const n = placedCount % 8;
    return clamp({ x: (r ? r.left : window.innerWidth - 360) - FLOAT_W - 24 - n * 16, y: (r ? r.top : 80) + 16 + n * 28 });
  };
  /** Positions of notes that no longer exist (deleted here, in the Notes app or on another device) are dropped on the next save. */
  const known = (p: Positions) => (notes ? prunePositions(p, notes.map((n) => n.id)) : p);
  const place = (id: string, pos: Pos) => savePositions(known({ ...positions, [id]: clamp(pos) }));
  const putBack = (id: string) => {
    const next = { ...positions };
    delete next[id];
    savePositions(known(next));
  };
  const overPanel = (x: number, y: number) => {
    const r = open ? panel.current?.getBoundingClientRect() : undefined;
    return !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  };

  // The pointer is followed on the window: a note dragged out of the panel is drawn somewhere else (a new element),
  // so the handle that was pressed doesn't exist any more to receive the moves.
  const dragRef = useRef<Drag | null>(null);
  const dropRef = useRef<(d: Drag, x: number, y: number) => void>(() => undefined);
  useEffect(() => {
    dropRef.current = (d, x, y) => {
      if (!d.moved) return;
      // Dropped on the open panel: back into the list. Anywhere else: stays there.
      if (overPanel(x, y)) putBack(d.id);
      else place(d.id, { x: d.x, y: d.y });
    };
  });
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const move = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      // The button was released where the page couldn't tell (over a frame, outside the window): the drag ends there.
      if (e.buttons === 0) { up(e); return; }
      const moved = d.moved || Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) > 4;
      dragRef.current = { ...d, moved, x: e.clientX - d.dx, y: e.clientY - d.dy };
      setDrag(dragRef.current);
    };
    function up(e: PointerEvent) {
      const d = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (d) dropRef.current(d, e.clientX, e.clientY);
    }
    const cancel = () => { dragRef.current = null; setDrag(null); };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cancel); };
  }, [dragging]);
  const startDrag = (e: React.PointerEvent, id: string, noteEl: HTMLElement | null) => {
    if (e.button !== 0 || !noteEl) return;
    e.preventDefault();
    // Moves keep coming to this page even over the message frame or outside the window (while the handle exists).
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not capturable: the window listeners still follow */ }
    const r = noteEl.getBoundingClientRect();
    dragRef.current = { id, dx: e.clientX - r.left, dy: e.clientY - r.top, x: r.left, y: r.top, moved: false, startX: e.clientX, startY: e.clientY };
    setDrag(dragRef.current);
  };
  /** Keyboard: Enter or Space places a note from the panel on the screen; arrows move a placed note (Shift: further). */
  const keyMove = (e: React.KeyboardEvent, id: string) => {
    const pos = positions[id];
    if (!pos && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); place(id, defaultSpot()); focusGrip(id); return; }
    if (!pos) return;
    const step = e.shiftKey ? 40 : 10;
    const delta: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const d = delta[e.key];
    if (!d) return;
    e.preventDefault();
    place(id, { x: pos.x + d[0], y: pos.y + d[1] });
  };

  const noteProps = (n: Note) => ({
    note: n,
    placed: !!positions[n.id],
    dragging: drag?.id === n.id && drag.moved,
    onKeep: (patch: Partial<Pick<Note, "text" | "color">>) => keep(n.id, patch),
    onDelete: (text: string, color: Color) => remove({ ...n, text, color }),
    onSave: (text: string) => saveText(n.id, text),
    onRecolor: (c: Color) => saveColor(n.id, c),
    onError: (e: unknown) => toast({ text: errText(e), kind: "error" }),
    onGrip: (e: React.PointerEvent, el: HTMLElement | null) => startDrag(e, n.id, el),
    onGripKey: (e: React.KeyboardEvent) => keyMove(e, n.id),
    onPutBack: () => { putBack(n.id); focusGrip(n.id); },
  });

  const inPanel = notes?.filter((n) => !positions[n.id] && !(drag?.id === n.id && drag.moved)) ?? null;
  const onScreen = notes?.filter((n) => positions[n.id] || (drag?.id === n.id && drag.moved)) ?? [];

  return (
    <>
      {/* While a note is dragged, nothing under it (the message frame above all) takes the pointer away. */}
      {drag?.moved && <div aria-hidden style={{ position: "fixed", inset: 0, zIndex: 45, cursor: "grabbing" }} />}
      {open && (
        <div ref={panel} className={`sticky-panel${drag?.moved ? " drop-target" : ""}`} role="dialog" aria-label={t("Sticky notes")}>
          <div className="sticky-head">
            <strong>{t("Sticky notes")}</strong>
            <span className="tb-spacer" />
            <button className="tb" title={t("New sticky note")} onClick={() => void add()} disabled={busy}><Plus size={17} /></button>
            <button className="tb" title={t("Close")} onClick={onClose}><X size={17} /></button>
          </div>
          <div className="sticky-list">
            {loadError ? (
                <div className="sticky-empty" role="alert">
                  <p className="error">{t("Couldn't load your sticky notes: {error}", { error: loadError })}</p>
                  <button className="btn" onClick={() => { setLoadError(null); void load(); }}>{t("Retry")}</button>
                </div>
              ) : inPanel === null ? <p className="muted sticky-empty">{t("Loading…")}</p>
              : inPanel.length === 0 ? (
                <div className="sticky-empty">
                  <p className="muted">{notes?.length ? t("All your sticky notes are on the screen. Drag one here to put it back.") : t("Jot down quick reminders here. They're saved to your Notes.")}</p>
                  <button className="btn" onClick={() => void add()} disabled={busy}><Plus size={15} />{t("New sticky note")}</button>
                </div>
              ) : <>
                {inPanel.map((n) => <Sticky key={n.id} {...noteProps(n)} />)}
                <p className="muted sticky-hint">{t("Drag a note by its handle to keep it anywhere on the screen.")}</p>
              </>}
          </div>
        </div>
      )}
      {onScreen.map((n) => {
        const live = drag?.id === n.id && drag.moved ? { x: drag.x, y: drag.y } : positions[n.id]!;
        return (
          <div key={n.id} className={`sticky-float${drag?.id === n.id && drag.moved ? " dragging" : ""}`} style={{ left: live.x, top: live.y, width: FLOAT_W }}>
            <Sticky {...noteProps(n)} />
          </div>
        );
      })}
    </>
  );
}

function Sticky({ note, placed, dragging, onKeep, onDelete, onSave, onRecolor, onError, onGrip, onGripKey, onPutBack }: {
  note: Note; placed: boolean; dragging: boolean;
  onKeep: (patch: Partial<Pick<Note, "text" | "color">>) => void;
  onDelete: (text: string, color: Color) => void; onSave: (text: string) => Promise<void>; onRecolor: (c: Color) => Promise<void>; onError: (e: unknown) => void;
  onGrip: (e: React.PointerEvent, el: HTMLElement | null) => void;
  onGripKey: (e: React.KeyboardEvent) => void; onPutBack: () => void;
}) {
  const [text, setText] = useState(note.text);
  const [color, setColor] = useState<Color>(colorOf(note.color));
  // A newer copy from the server (changed in the Notes app or on another device) replaces what is shown.
  const [shown, setShown] = useState({ text: note.text, color: note.color });
  if (shown.text !== note.text || shown.color !== note.color) {
    setShown({ text: note.text, color: note.color });
    if (note.text !== text) setText(note.text);
    if (colorOf(note.color) !== color) setColor(colorOf(note.color));
  }
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pending = useRef<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  // The parent passes new callbacks on every render: read them through refs, so flush (and the unmount save below)
  // stays the same function instead of saving early on every re-render.
  const onErrorRef = useRef(onError);
  const onKeepRef = useRef(onKeep);
  const onSaveRef = useRef(onSave);
  useEffect(() => { onErrorRef.current = onError; onKeepRef.current = onKeep; onSaveRef.current = onSave; }, [onError, onKeep, onSave]);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const v = pending.current;
    if (v === null) return;
    pending.current = null;
    onSaveRef.current(v).catch((e) => onErrorRef.current(e));
  }, []);
  // Save what was typed when the note goes away (panel closed, or moved between the panel and the screen).
  useEffect(() => () => flush(), [flush]);

  const change = (v: string) => {
    setText(v);
    onKeepRef.current({ text: v });
    pending.current = v;
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 600);
  };
  const recolor = (c: Color) => {
    setColor(c);
    onKeepRef.current({ color: c });
    onRecolor(c).catch(onError);
  };
  /** Saves what was typed first, so Undo brings the note back with it. */
  const remove = () => {
    flush();
    onDelete(text, color);
  };

  return (
    <div ref={box} className={`sticky${placed ? " placed" : ""}${dragging ? " dragging" : ""}`} style={{ background: BG[color] }}>
      <div className="sticky-grip-row">
        <button type="button" className="sticky-grip" data-sticky-grip={note.id}
          title={t(placed ? "Drag to move. Arrow keys move it too." : "Drag onto the screen to keep it there. Enter places it.")}
          aria-label={t(placed ? "Move note (arrow keys)" : "Place note on the screen")}
          onPointerDown={(e) => onGrip(e, box.current)} onKeyDown={onGripKey}>
          <GripVertical size={14} />
        </button>
        <span className="tb-spacer" />
        {placed && <button type="button" className="tb" title={t("Back to the panel")} aria-label={t("Back to the panel")} onClick={() => { flush(); onPutBack(); }}><PanelRightOpen size={14} /></button>}
      </div>
      <textarea value={text} onChange={(e) => change(e.target.value)} onBlur={flush} placeholder={t("Write a note…")} aria-label={t("Sticky note")} rows={4} />
      <div className="sticky-foot">
        {COLORS.map((c) => (
          <button key={c} type="button" className={`sticky-dot${c === color ? " on" : ""}`} style={{ background: BG[c] }}
            title={t(COLOR_NAME[c])} aria-label={t(COLOR_NAME[c])} aria-pressed={c === color} onClick={() => recolor(c)} />
        ))}
        <span className="tb-spacer" />
        <button type="button" className="tb" title={t("Delete")} aria-label={t("Delete")} onClick={remove}><Trash2 size={15} /></button>
      </div>
    </div>
  );
}
