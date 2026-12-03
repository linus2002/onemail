"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Bold, Share2, UserMinus, Italic, Link2, List, ListOrdered, NotebookPen, Pin, PinOff, Plus, Search, Trash2, Underline, X } from "lucide-react";
import { api } from "../api";
import { AppFiles } from "./AppFiles";
import { useToast } from "../mail/ui";
import { fmt as fmtDate, fromInput, toInput } from "../time";

interface Note { id: string; title: string; html: string; text: string; color: string; pinned: boolean; notebook: string; remindAt?: string | null; sourceMessageId: string | null; updatedAt: string; role?: "owner" | "editor" | "viewer"; owner?: { name: string; email: string } }
const COLORS: [string, string][] = [["default", "var(--bg)"], ["yellow", "#fff8d6"], ["green", "#e6f6ea"], ["blue", "#e7f0ff"], ["pink", "#fde8ef"], ["purple", "#f1e9fe"]];
const I = { size: 18, strokeWidth: 1.6 } as const;

export function NotesApp() {
  const toast = useToast();
  const [notes, setNotes] = useState<Note[]>([]);
  const [q, setQ] = useState("");
  const [only, setOnly] = useState<"all" | "pinned" | "email" | "shared">("all");
  const [book, setBook] = useState<string | null>(null);
  const [extraBooks, setExtraBooks] = useState<string[]>([]);
  const [open, setOpen] = useState<Note | null>(null);
  const load = useCallback(() => api<Note[]>(`notes${q ? `?q=${encodeURIComponent(q)}` : ""}`).then(setNotes, (e: Error) => toast({ text: e.message })), [q, toast]);
  useEffect(() => { const t = setTimeout(() => void load(), 200); return () => clearTimeout(t); }, [load]);

  const create = async () => {
    const n = await api<Note>("notes", { body: { title: "", html: "", notebook: book ?? "Notes" } });
    setOpen(n);
    void load();
  };
  const isMine = (n: Note) => (n.role ?? "owner") === "owner";
  const books = [...new Set(["Notes", ...notes.filter(isMine).map((n) => n.notebook), ...extraBooks])].sort((a, b) => a.localeCompare(b));
  const inView = (n: Note, k: typeof only) => k === "all" || (k === "pinned" ? n.pinned : k === "shared" ? !isMine(n) : Boolean(n.sourceMessageId));
  const shown = notes.filter((n) => (book ? isMine(n) && n.notebook === book : inView(n, only)));
  const renameBook = async (from: string) => {
    const to = prompt(`Rename notebook "${from}"`, from)?.trim().slice(0, 60);
    if (!to || to === from) return;
    await api("notes/notebooks/rename", { body: { from, to } });
    setExtraBooks((x) => x.map((b) => (b === from ? to : b)));
    setBook(to);
    await load();
  };

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" onClick={() => void create()}><Plus size={17} strokeWidth={1.6} />New Note</button>
        <div className="section-title">Notes</div>
        {([["all", "All notes"], ["pinned", "Pinned"], ["email", "From emails"], ["shared", "Shared with me"]] as const).map(([k, l]) => (
          <button key={k} className={`navitem${!book && only === k ? " active" : ""}`} onClick={() => { setOnly(k); setBook(null); }}><span>{l}</span><span className="count">{notes.filter((n) => inView(n, k)).length || ""}</span></button>
        ))}
        <div className="section-title">Notebooks<button className="icon-btn sm" title="New notebook" onClick={() => { const n = prompt("Notebook name")?.trim().slice(0, 60); if (n) { setExtraBooks((x) => [...x, n]); setBook(n); } }}><Plus size={16} strokeWidth={1.6} /></button></div>
        {books.map((b) => (
          <button key={b} className={`navitem${book === b ? " active" : ""}`} onClick={() => setBook(b)} onDoubleClick={() => void renameBook(b)} title="Double-click to rename">
            <span>{b}</span><span className="count">{notes.filter((n) => n.notebook === b).length || ""}</span>
          </button>
        ))}
      </aside>
      <div className="app-main">
        <div className="app-toolbar">
          <h2>{book ?? (only === "all" ? "All notes" : only === "pinned" ? "Pinned" : only === "shared" ? "Shared with me" : "From emails")}</h2>
          {book && <button className="btn btn-ghost" onClick={() => void renameBook(book)}>Rename</button>}
          <div className="search" style={{ marginLeft: "auto", width: 320 }}><Search size={16} strokeWidth={1.6} /><input placeholder="Search notes" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        </div>
        <div className="app-body">
          <div className="card-grid">
            {shown.map((n) => (
              <div key={n.id} className={`card${n.color !== "default" ? ` note-${n.color}` : ""}`} onClick={() => setOpen(n)}>
                {n.pinned && <Pin size={16} strokeWidth={1.6} className="pin" />}
                <h4>{n.title || "Untitled note"}</h4>
                <p>{n.text || "Empty note"}</p>
                <span className="muted" style={{ fontSize: 10.5, marginTop: "auto" }}>{!isMine(n) && n.owner ? `Shared by ${n.owner.name || n.owner.email} · ` : ""}{fmtDate(n.updatedAt, "dateTimeLong")}</span>
              </div>
            ))}
          </div>
          {shown.length === 0 && <div className="empty"><NotebookPen size={34} strokeWidth={1.4} /><div>{q ? "No notes match your search." : "No notes yet."}</div></div>}
        </div>
      </div>
      {open && <NoteEditor note={open} allBooks={books} onClose={() => { setOpen(null); void load(); }} onDeleted={() => { setOpen(null); void load(); toast({ text: "Note deleted" }); }} />}
    </div>
  );
}

function NoteEditor({ note, allBooks, onClose, onDeleted }: { note: Note; allBooks: string[]; onClose: () => void; onDeleted: () => void }) {
  const [title, setTitle] = useState(note.title);
  const [color, setColor] = useState(note.color);
  const [pinned, setPinned] = useState(note.pinned);
  const [notebook, setNotebook] = useState(note.notebook ?? "Notes");
  const [remindAt, setRemindAt] = useState<string | null>(note.remindAt ?? null);
  const [status, setStatus] = useState("");
  const [sharing, setSharing] = useState(false);
  const role = note.role ?? "owner";
  const owner = role === "owner", ro = role === "viewer";
  const ed = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => { if (ed.current) ed.current.innerHTML = note.html; }, [note.html]);

  const save = useCallback(async (extra: Record<string, unknown> = {}) => {
    setStatus("Saving…");
    try {
      if (ro) return;
      await api(`notes/${note.id}`, { method: "PATCH", body: owner ? { title, html: ed.current?.innerHTML ?? "", color, pinned, ...extra } : { title, html: ed.current?.innerHTML ?? "" } });
      setStatus("Saved");
    } catch (e) { setStatus((e as Error).message); }
  }, [note.id, title, color, pinned, owner, ro]);
  const schedule = () => { clearTimeout(timer.current); timer.current = setTimeout(() => void save(), 800); };
  const exec = (c: string, v?: string) => { ed.current?.focus(); document.execCommand(c, false, v); schedule(); };
  const close = async () => { clearTimeout(timer.current); await save(); onClose(); };
  const bg = COLORS.find(([k]) => k === color)?.[1];

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && void close()}>
      <div className="modal" style={{ maxWidth: 760, background: bg, color: color === "default" ? undefined : "#1f2329" }} role="dialog" aria-label="Edit note">
        <div className="row">
          <input className="input" style={{ fontSize: 15, border: 0, background: "transparent", padding: 0 }} placeholder="Title" value={title} readOnly={ro} onChange={(e) => { setTitle(e.target.value); schedule(); }} autoFocus={!note.title} />
          {owner && <button className="icon-btn" title="Share" onClick={() => setSharing(!sharing)}><Share2 {...I} /></button>}
          {owner && <button className="icon-btn" title={pinned ? "Unpin" : "Pin"} onClick={() => { setPinned(!pinned); void save({ pinned: !pinned }); }}>{pinned ? <PinOff {...I} /> : <Pin {...I} />}</button>}
          <button className="icon-btn" title="Close" onClick={() => void close()}><X {...I} /></button>
        </div>
        {!owner && note.owner && <div className="muted" style={{ fontSize: 12 }}>{note.owner.name || note.owner.email} shared this note with you{ro ? " to view" : " to edit"}.</div>}
        {sharing && <NoteSharing noteId={note.id} />}
        {!ro && <div className="fmtbar" style={{ padding: 0, border: 0 }}>
          <button title="Bold" onClick={() => exec("bold")}><Bold {...I} /></button>
          <button title="Italic" onClick={() => exec("italic")}><Italic {...I} /></button>
          <button title="Underline" onClick={() => exec("underline")}><Underline {...I} /></button>
          <button title="Bulleted list" onClick={() => exec("insertUnorderedList")}><List {...I} /></button>
          <button title="Numbered list" onClick={() => exec("insertOrderedList")}><ListOrdered {...I} /></button>
          <button title="Link" onClick={() => { const u = prompt("Link URL (https://…)"); if (u && /^https?:/i.test(u)) exec("createLink", u); }}><Link2 {...I} /></button>
        </div>}
        <div ref={ed} className="editor input" contentEditable={!ro} suppressContentEditableWarning style={{ minHeight: 260, background: "transparent" }} onInput={schedule} role="textbox" aria-multiline="true" aria-label="Note" />
        <AppFiles kind="notes" id={note.id} readOnly={ro} />
        {!owner && <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="muted" style={{ fontSize: 11 }}>{status}</span>
          <button className="btn" onClick={async () => { if (confirm("Remove this shared note from your list?")) { clearTimeout(timer.current); await api(`notes/${note.id}/shares/me`, { method: "DELETE" }); onDeleted(); } }}><UserMinus {...I} />Remove from my notes</button>
        </div>}
        {owner && <div className="row" style={{ justifyContent: "space-between" }}>
          <label className="row muted" title="Remind me (notification and email)" style={{ gap: 4 }}>
            <Bell size={16} strokeWidth={1.6} />
            <input className="input" style={{ width: "auto" }} type="datetime-local" value={remindAt ? toInput(remindAt) : ""} min={toInput(new Date())}
              onChange={(e) => { const d = e.target.value ? fromInput(e.target.value) : null; setRemindAt(d ? d.toISOString() : null); void save({ remindAt: d ? d.toISOString() : null }); }} />
          </label>
          <select className="input" style={{ width: "auto" }} title="Notebook" value={notebook} onChange={(e) => { const v = e.target.value === "__new" ? (prompt("New notebook name")?.trim().slice(0, 60) ?? "") : e.target.value; if (v) { setNotebook(v); void save({ notebook: v }); } }}>
            {[...new Set([notebook, ...allBooks])].map((b) => <option key={b} value={b}>{b}</option>)}
            <option value="__new">New notebook…</option>
          </select>
          <div className="swatches">{COLORS.map(([k, c]) => <span key={k} title={k} className={`swatch${color === k ? " on" : ""}`} style={{ background: c }} onClick={() => { setColor(k); void save({ color: k }); }} />)}</div>
          <span className="muted" style={{ fontSize: 11 }}>{status}</span>
          <button className="btn btn-danger" onClick={async () => { if (confirm("Delete this note?")) { clearTimeout(timer.current); await api(`notes/${note.id}`, { method: "DELETE" }); onDeleted(); } }}><Trash2 {...I} />Delete</button>
        </div>}
      </div>
    </div>
  );
}

type Share = { userId: string; canEdit: boolean; name: string; email: string };
/** Owner's panel: who the note is shared with, add someone in the organization, change or remove access. */
function NoteSharing({ noteId }: { noteId: string }) {
  const toast = useToast();
  const [shares, setShares] = useState<Share[]>([]);
  const [email, setEmail] = useState("");
  const [canEdit, setCanEdit] = useState(false);
  const load = useCallback(() => { void api<Share[]>(`notes/${noteId}/shares`).then(setShares, (e: Error) => toast({ text: e.message })); }, [noteId, toast]);
  useEffect(load, [load]);
  const add = async (addr: string, edit: boolean) => { try { await api(`notes/${noteId}/shares`, { body: { email: addr, canEdit: edit } }); setEmail(""); load(); } catch (e) { toast({ text: (e as Error).message }); } };
  return (
    <div style={{ display: "grid", gap: 6, border: "1px solid var(--border)", borderRadius: 8, padding: 10 }}>
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (email.trim()) void add(email.trim(), canEdit); }}>
        <input className="input" type="email" placeholder="Colleague's email address" value={email} onChange={(e) => setEmail(e.target.value)} />
        <select className="input" style={{ width: "auto" }} value={canEdit ? "edit" : "view"} onChange={(e) => setCanEdit(e.target.value === "edit")}><option value="view">Can view</option><option value="edit">Can edit</option></select>
        <button className="btn btn-primary">Share</button>
      </form>
      {shares.length === 0 && <div className="muted" style={{ fontSize: 12 }}>Only you can see this note.</div>}
      {shares.map((s) => (
        <div key={s.userId} className="row" style={{ justifyContent: "space-between" }}>
          <span>{s.name || s.email} <span className="muted">{s.email}</span></span>
          <span className="row">
            <select className="input" style={{ width: "auto" }} value={s.canEdit ? "edit" : "view"} onChange={(e) => void add(s.email, e.target.value === "edit")}><option value="view">Can view</option><option value="edit">Can edit</option></select>
            <button className="icon-btn sm" title={`Stop sharing with ${s.name || s.email}`} onClick={async () => { await api(`notes/${noteId}/shares/${s.userId}`, { method: "DELETE" }); load(); }}><X size={14} /></button>
          </span>
        </div>
      ))}
    </div>
  );
}
