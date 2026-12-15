"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, Trash2, X } from "lucide-react";
import { api } from "../api";
import { isModalOpen, useToast } from "./ui";
import { errText } from "../apps/dialogs";
import { t } from "../i18n";

/** Sticky notes live in the user's Notes, in their own notebook, so the Notes app shows them too. */
const BOOK = "Sticky notes";
const COLORS = ["yellow", "green", "blue", "pink", "purple"] as const;
type Color = (typeof COLORS)[number];
const BG: Record<Color, string> = { yellow: "#fff8d6", green: "#e6f6ea", blue: "#e7f0ff", pink: "#fde8ef", purple: "#f1e9fe" };
const COLOR_NAME: Record<Color, string> = { yellow: "Yellow", green: "Green", blue: "Blue", pink: "Pink", purple: "Purple" };

interface Note { id: string; text: string; color: string; notebook: string; updatedAt: string; role?: string }

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const toHtml = (text: string) => text.split("\n").map((l) => `<p>${escape(l) || "<br>"}</p>`).join("");
const colorOf = (c: string): Color => ((COLORS as readonly string[]).includes(c) ? (c as Color) : "yellow");

/** How long a deleted sticky note can be brought back before it is deleted for good. */
const UNDO_MS = 6000;

export function StickyNotes({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const all = await api<Note[]>("notes");
      setLoadError(null);
      setNotes(all.filter((n) => n.notebook === BOOK && (n.role ?? "owner") === "owner"));
    } catch (e) { setLoadError(errText(e)); setNotes(null); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    // Esc closes the panel only when it is what Esc is meant for: not handled already, no dialog open,
    // and focus inside the panel (or nowhere in particular).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isModalOpen()) return;
      const active = document.activeElement;
      if (active && active !== document.body && !panel.current?.contains(active)) return;
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  /**
   * Takes the note out of the list at once but deletes it (also from the Notes app) only after the Undo
   * toast has gone, so Undo brings it back as it was. Closing the panel doesn't cancel the deletion.
   */
  const remove = (n: Note) => {
    let undone = false;
    setNotes((x) => (x ?? []).filter((o) => o.id !== n.id));
    const timer = setTimeout(() => {
      if (undone) return;
      api(`notes/${n.id}`, { method: "DELETE" }).catch((e: unknown) => {
        toast({ text: errText(e), kind: "error" });
        setNotes((x) => (x && !x.some((o) => o.id === n.id) ? [n, ...x] : x));
      });
    }, UNDO_MS);
    toast({ text: t("Sticky note deleted"), ttl: UNDO_MS, action: { label: t("Undo"), run: () => {
      undone = true;
      clearTimeout(timer);
      setNotes((x) => (x && !x.some((o) => o.id === n.id) ? [n, ...x] : x));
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

  return (
    <div ref={panel} className="sticky-panel" role="dialog" aria-label={t("Sticky notes")}>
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
          ) : notes === null ? <p className="muted sticky-empty">{t("Loading…")}</p>
          : notes.length === 0 ? (
            <div className="sticky-empty">
              <p className="muted">{t("Jot down quick reminders here. They're saved to your Notes.")}</p>
              <button className="btn" onClick={() => void add()} disabled={busy}><Plus size={15} />{t("New sticky note")}</button>
            </div>
          ) : notes.map((n) => (
            <Sticky key={n.id} note={n}
              onDelete={(text, color) => remove({ ...n, text, color })}
              onError={(e) => toast({ text: errText(e), kind: "error" })} />
          ))}
      </div>
    </div>
  );
}

function Sticky({ note, onDelete, onError }: { note: Note; onDelete: (text: string, color: Color) => void; onError: (e: unknown) => void }) {
  const [text, setText] = useState(note.text);
  const [color, setColor] = useState<Color>(colorOf(note.color));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pending = useRef<string | null>(null);

  // The parent passes a new onError on every render: read it through a ref, so flush (and the unmount save below)
  // stays the same function instead of saving early on every re-render.
  const onErrorRef = useRef(onError);
  useEffect(() => { onErrorRef.current = onError; }, [onError]);
  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const v = pending.current;
    if (v === null) return;
    pending.current = null;
    api(`notes/${note.id}`, { method: "PATCH", body: { title: v.split("\n")[0]!.slice(0, 120), html: toHtml(v) } }).catch((e) => onErrorRef.current(e));
  }, [note.id]);
  // Save what was typed when the panel closes.
  useEffect(() => () => flush(), [flush]);

  const change = (v: string) => {
    setText(v);
    pending.current = v;
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 600);
  };
  const recolor = (c: Color) => {
    setColor(c);
    api(`notes/${note.id}`, { method: "PATCH", body: { color: c } }).catch(onError);
  };
  /** Saves what was typed first, so Undo brings the note back with it. */
  const remove = () => {
    flush();
    onDelete(text, color);
  };

  return (
    <div className="sticky" style={{ background: BG[color] }}>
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
