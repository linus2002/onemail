"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Plus, Trash2, X } from "lucide-react";
import { api } from "../api";
import { useToast } from "./ui";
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

export function StickyNotes({ onClose }: { onClose: () => void }) {
  const toast = useToast();
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [busy, setBusy] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const all = await api<Note[]>("notes");
      setNotes(all.filter((n) => n.notebook === BOOK && (n.role ?? "owner") === "owner"));
    } catch (e) { toast({ text: errText(e), kind: "error" }); setNotes([]); }
  }, [toast]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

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
        {notes === null ? <p className="muted sticky-empty">{t("Loading…")}</p>
          : notes.length === 0 ? (
            <div className="sticky-empty">
              <p className="muted">{t("Jot down quick reminders here. They're saved to your Notes.")}</p>
              <button className="btn" onClick={() => void add()} disabled={busy}><Plus size={15} />{t("New sticky note")}</button>
            </div>
          ) : notes.map((n) => (
            <Sticky key={n.id} note={n}
              onDeleted={() => setNotes((x) => (x ?? []).filter((o) => o.id !== n.id))}
              onError={(e) => toast({ text: errText(e), kind: "error" })} />
          ))}
      </div>
    </div>
  );
}

function Sticky({ note, onDeleted, onError }: { note: Note; onDeleted: () => void; onError: (e: unknown) => void }) {
  const [text, setText] = useState(note.text);
  const [color, setColor] = useState<Color>(colorOf(note.color));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pending = useRef<string | null>(null);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const v = pending.current;
    if (v === null) return;
    pending.current = null;
    api(`notes/${note.id}`, { method: "PATCH", body: { title: v.split("\n")[0]!.slice(0, 120), html: toHtml(v) } }).catch(onError);
  }, [note.id, onError]);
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
  const remove = async () => {
    clearTimeout(timer.current);
    pending.current = null;
    try { await api(`notes/${note.id}`, { method: "DELETE" }); onDeleted(); } catch (e) { onError(e); }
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
        <button type="button" className="tb" title={t("Delete")} onClick={() => void remove()}><Trash2 size={15} /></button>
      </div>
    </div>
  );
}
