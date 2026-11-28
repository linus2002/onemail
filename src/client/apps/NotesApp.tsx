"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bold, Italic, Link2, List, ListOrdered, NotebookPen, Pin, PinOff, Plus, Search, Trash2, Underline, X } from "lucide-react";
import { api } from "../api";
import { useToast } from "../mail/ui";
import { fmt as fmtDate } from "../time";

interface Note { id: string; title: string; html: string; text: string; color: string; pinned: boolean; sourceMessageId: string | null; updatedAt: string }
const COLORS: [string, string][] = [["default", "var(--bg)"], ["yellow", "#fff8d6"], ["green", "#e6f6ea"], ["blue", "#e7f0ff"], ["pink", "#fde8ef"], ["purple", "#f1e9fe"]];
const I = { size: 18, strokeWidth: 1.6 } as const;

export function NotesApp() {
  const toast = useToast();
  const [notes, setNotes] = useState<Note[]>([]);
  const [q, setQ] = useState("");
  const [only, setOnly] = useState<"all" | "pinned" | "email">("all");
  const [open, setOpen] = useState<Note | null>(null);
  const load = useCallback(() => api<Note[]>(`notes${q ? `?q=${encodeURIComponent(q)}` : ""}`).then(setNotes, (e: Error) => toast({ text: e.message })), [q, toast]);
  useEffect(() => { const t = setTimeout(() => void load(), 200); return () => clearTimeout(t); }, [load]);

  const create = async () => {
    const n = await api<Note>("notes", { body: { title: "", html: "" } });
    setOpen(n);
    void load();
  };
  const shown = notes.filter((n) => only === "all" || (only === "pinned" ? n.pinned : Boolean(n.sourceMessageId)));

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => void create()}><Plus size={17} strokeWidth={1.6} />New Note</button>
        <div className="section-title">Notes</div>
        {([["all", "All notes"], ["pinned", "Pinned"], ["email", "From emails"]] as const).map(([k, l]) => (
          <button key={k} className={`navitem${only === k ? " active" : ""}`} onClick={() => setOnly(k)}><span>{l}</span><span className="count">{notes.filter((n) => k === "all" || (k === "pinned" ? n.pinned : n.sourceMessageId)).length || ""}</span></button>
        ))}
      </aside>
      <div className="app-main">
        <div className="app-toolbar">
          <h2>{only === "all" ? "All notes" : only === "pinned" ? "Pinned" : "From emails"}</h2>
          <div className="search" style={{ marginLeft: "auto", width: 320 }}><Search size={16} strokeWidth={1.6} /><input placeholder="Search notes" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        </div>
        <div className="app-body">
          <div className="card-grid">
            {shown.map((n) => (
              <div key={n.id} className={`card${n.color !== "default" ? ` note-${n.color}` : ""}`} onClick={() => setOpen(n)}>
                {n.pinned && <Pin size={16} strokeWidth={1.6} className="pin" />}
                <h4>{n.title || "Untitled note"}</h4>
                <p>{n.text || "Empty note"}</p>
                <span className="muted" style={{ fontSize: 10.5, marginTop: "auto" }}>{fmtDate(n.updatedAt, "dateTimeLong")}</span>
              </div>
            ))}
          </div>
          {shown.length === 0 && <div className="empty"><NotebookPen size={34} strokeWidth={1.4} /><div>{q ? "No notes match your search." : "No notes yet."}</div></div>}
        </div>
      </div>
      {open && <NoteEditor note={open} onClose={() => { setOpen(null); void load(); }} onDeleted={() => { setOpen(null); void load(); toast({ text: "Note deleted" }); }} />}
    </div>
  );
}

function NoteEditor({ note, onClose, onDeleted }: { note: Note; onClose: () => void; onDeleted: () => void }) {
  const [title, setTitle] = useState(note.title);
  const [color, setColor] = useState(note.color);
  const [pinned, setPinned] = useState(note.pinned);
  const [status, setStatus] = useState("");
  const ed = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => { if (ed.current) ed.current.innerHTML = note.html; }, [note.html]);

  const save = useCallback(async (extra: Record<string, unknown> = {}) => {
    setStatus("Saving…");
    try {
      await api(`notes/${note.id}`, { method: "PATCH", body: { title, html: ed.current?.innerHTML ?? "", color, pinned, ...extra } });
      setStatus("Saved");
    } catch (e) { setStatus((e as Error).message); }
  }, [note.id, title, color, pinned]);
  const schedule = () => { clearTimeout(timer.current); timer.current = setTimeout(() => void save(), 800); };
  const exec = (c: string, v?: string) => { ed.current?.focus(); document.execCommand(c, false, v); schedule(); };
  const close = async () => { clearTimeout(timer.current); await save(); onClose(); };
  const bg = COLORS.find(([k]) => k === color)?.[1];

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && void close()}>
      <div className="modal" style={{ maxWidth: 760, background: bg, color: color === "default" ? undefined : "#1f2329" }} role="dialog" aria-label="Edit note">
        <div className="row">
          <input className="input" style={{ fontSize: 15, border: 0, background: "transparent", padding: 0 }} placeholder="Title" value={title} onChange={(e) => { setTitle(e.target.value); schedule(); }} autoFocus={!note.title} />
          <button className="icon-btn" title={pinned ? "Unpin" : "Pin"} onClick={() => { setPinned(!pinned); void save({ pinned: !pinned }); }}>{pinned ? <PinOff {...I} /> : <Pin {...I} />}</button>
          <button className="icon-btn" title="Close" onClick={() => void close()}><X {...I} /></button>
        </div>
        <div className="fmtbar" style={{ padding: 0, border: 0 }}>
          <button title="Bold" onClick={() => exec("bold")}><Bold {...I} /></button>
          <button title="Italic" onClick={() => exec("italic")}><Italic {...I} /></button>
          <button title="Underline" onClick={() => exec("underline")}><Underline {...I} /></button>
          <button title="Bulleted list" onClick={() => exec("insertUnorderedList")}><List {...I} /></button>
          <button title="Numbered list" onClick={() => exec("insertOrderedList")}><ListOrdered {...I} /></button>
          <button title="Link" onClick={() => { const u = prompt("Link URL (https://…)"); if (u && /^https?:/i.test(u)) exec("createLink", u); }}><Link2 {...I} /></button>
        </div>
        <div ref={ed} className="editor input" contentEditable suppressContentEditableWarning style={{ minHeight: 260, background: "transparent" }} onInput={schedule} role="textbox" aria-multiline="true" aria-label="Note" />
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div className="swatches">{COLORS.map(([k, c]) => <span key={k} title={k} className={`swatch${color === k ? " on" : ""}`} style={{ background: c }} onClick={() => { setColor(k); void save({ color: k }); }} />)}</div>
          <span className="muted" style={{ fontSize: 11 }}>{status}</span>
          <button className="btn btn-danger" onClick={async () => { if (confirm("Delete this note?")) { clearTimeout(timer.current); await api(`notes/${note.id}`, { method: "DELETE" }); onDeleted(); } }}><Trash2 {...I} />Delete</button>
        </div>
      </div>
    </div>
  );
}
