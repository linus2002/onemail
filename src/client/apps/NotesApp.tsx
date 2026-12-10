"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Bold, Pencil, Share2, UserMinus, Italic, Link2, List, ListOrdered, NotebookPen, Pin, PinOff, Plus, Search, Trash2, Underline, X } from "lucide-react";
import { api } from "../api";
import { AppFiles } from "./AppFiles";
import { useDialogFocus, useToast, pressable } from "../mail/ui";
import { fmt as fmtDate, fromInput, toInput } from "../time";
import { askConfirm, askPrompt, errText } from "./dialogs";
import { useEmptyNames } from "./emptyNames";
import { t } from "../i18n";

interface Note { id: string; title: string; html: string; text: string; color: string; pinned: boolean; notebook: string; remindAt?: string | null; sourceMessageId: string | null; updatedAt: string; role?: "owner" | "editor" | "viewer"; owner?: { name: string; email: string } }
const COLORS: [string, string][] = [["default", "var(--bg)"], ["yellow", "#fff8d6"], ["green", "#e6f6ea"], ["blue", "#e7f0ff"], ["pink", "#fde8ef"], ["purple", "#f1e9fe"]];
const COLOR_NAME: Record<string, string> = { default: "Default", yellow: "Yellow", green: "Green", blue: "Blue", pink: "Pink", purple: "Purple" };
const I = { size: 18, strokeWidth: 1.6 } as const;
/** The default notebook is named "Notes" on the server; show it in the interface language. */
const bookName = (b: string) => (b === "Notes" ? t("Notes") : b);

/**
 * `openItemId` opens that note once the list is loaded (e.g. from a search result); `onOpenedItem` is
 * called once handled, so the parent can clear the prop.
 */
export function NotesApp({ openItemId, onOpenedItem }: { openItemId?: string | null; onOpenedItem?: () => void } = {}) {
  const toast = useToast();
  const [notes, setNotes] = useState<Note[]>([]);
  const [q, setQ] = useState("");
  const [only, setOnly] = useState<"all" | "pinned" | "email" | "shared">("all");
  const [book, setBook] = useState<string | null>(null);
  const [extraBooks, setExtraBooks] = useEmptyNames("notebooks");
  const [creating, setCreating] = useState(false);
  const [open, setOpen] = useState<Note | null>(null);
  /** The search the list was last loaded for (null until the first load succeeds). */
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const version = useRef(0); // a slow answer for an earlier search is dropped
  const load = useCallback(() => {
    const v = ++version.current;
    return api<Note[]>(`notes${q ? `?q=${encodeURIComponent(q)}` : ""}`).then((r) => { if (v === version.current) { setNotes(r); setLoadedFor(q); } }, (e: Error) => { if (v === version.current) toast({ text: e.message, kind: "error" }); });
  }, [q, toast]);
  useEffect(() => { const t = setTimeout(() => void load(), 200); return () => clearTimeout(t); }, [load]);
  // Open a given note (e.g. a search result) once the unsearched list is in.
  const handled = useRef<string | null>(null);
  useEffect(() => {
    if (!openItemId || handled.current === openItemId) return;
    if (q) { setQ(""); return; }
    if (loadedFor !== "") return;
    handled.current = openItemId;
    const n = notes.find((x) => x.id === openItemId);
    if (n) { setOpen(n); setBook(null); setOnly("all"); } else toast({ text: t("That note wasn't found. It may have been deleted.") });
    onOpenedItem?.();
  }, [openItemId, loadedFor, q]); // eslint-disable-line react-hooks/exhaustive-deps
  // Once a saved-empty notebook has notes on the server, it no longer needs remembering here.
  useEffect(() => { if (!q && notes.length) setExtraBooks((x) => x.filter((b) => !notes.some((n) => n.notebook === b))); }, [notes, q, setExtraBooks]);

  const create = async () => {
    if (creating) return;
    setCreating(true);
    try {
      const n = await api<Note>("notes", { body: { title: "", html: "", notebook: book ?? "Notes" } });
      setOpen(n);
      void load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setCreating(false); }
  };
  const isMine = (n: Note) => (n.role ?? "owner") === "owner";
  const books = [...new Set(["Notes", ...notes.filter(isMine).map((n) => n.notebook), ...extraBooks])].sort((a, b) => a.localeCompare(b));
  const inView = (n: Note, k: typeof only) => k === "all" || (k === "pinned" ? n.pinned : k === "shared" ? !isMine(n) : Boolean(n.sourceMessageId));
  const shown = notes.filter((n) => (book ? isMine(n) && n.notebook === book : inView(n, only)));
  const renameBook = async (from: string) => {
    const to = (await askPrompt(t("Rename notebook \"{name}\"", { name: bookName(from) }), from))?.trim().slice(0, 60);
    if (!to || to === from) return;
    try {
      if (notes.some((n) => isMine(n) && n.notebook === from)) await api("notes/notebooks/rename", { body: { from, to } });
      setExtraBooks((x) => x.map((b) => (b === from ? to : b)));
      setBook(to);
      await load();
    } catch (e) { toast({ text: errText(e), kind: "error" }); }
  };

  return (
    <div className="app-layout">
      <aside className="app-side">
        <button className="btn btn-primary primary" disabled={creating} onClick={() => void create()}><Plus size={17} strokeWidth={1.6} />{t("New Note")}</button>
        <div className="section-title">{t("Notes")}</div>
        {([["all", "All notes"], ["pinned", "Pinned"], ["email", "From emails"], ["shared", "Shared with me"]] as const).map(([k, l]) => (
          <button key={k} className={`navitem${!book && only === k ? " active" : ""}`} onClick={() => { setOnly(k); setBook(null); }}><span>{t(l)}</span><span className="count">{notes.filter((n) => inView(n, k)).length || ""}</span></button>
        ))}
        <div className="section-title">{t("Notebooks")}<button className="icon-btn sm" title={t("New notebook")} onClick={async () => { const n = (await askPrompt(t("Notebook name")))?.trim().slice(0, 60); if (n) { setExtraBooks((x) => [...x, n]); setBook(n); } }}><Plus size={16} strokeWidth={1.6} /></button></div>
        {books.map((b) => (
          <div key={b} className="row" style={{ gap: 0 }}>
            <button className={`navitem${book === b ? " active" : ""}`} style={{ flex: 1, minWidth: 0 }} onClick={() => setBook(b)} onDoubleClick={() => void renameBook(b)}>
              <span className="ellipsis">{bookName(b)}</span><span className="count">{notes.filter((n) => n.notebook === b).length || ""}</span>
            </button>
            <button className="icon-btn sm" title={t("Rename notebook \"{name}\"", { name: bookName(b) })} aria-label={t("Rename notebook {name}", { name: bookName(b) })} onClick={() => void renameBook(b)}><Pencil size={14} strokeWidth={1.6} /></button>
            {extraBooks.includes(b) && !notes.some((n) => n.notebook === b) && <button className="icon-btn sm" title={t("Remove empty notebook \"{name}\"", { name: b })} aria-label={t("Remove empty notebook {name}", { name: b })} onClick={() => { setExtraBooks((x) => x.filter((y) => y !== b)); if (book === b) setBook(null); }}><X size={14} strokeWidth={1.6} /></button>}
          </div>
        ))}
      </aside>
      <div className="app-main">
        <div className="app-toolbar">
          <h2>{book ? bookName(book) : t(only === "all" ? "All notes" : only === "pinned" ? "Pinned" : only === "shared" ? "Shared with me" : "From emails")}</h2>
          {book && <button className="btn btn-ghost" onClick={() => void renameBook(book)}><Pencil size={15} strokeWidth={1.6} />{t("Rename notebook")}</button>}
          <div className="search" style={{ marginLeft: "auto", width: 320 }}><Search size={16} strokeWidth={1.6} /><input placeholder={t("Search notes")} value={q} onChange={(e) => setQ(e.target.value)} /></div>
        </div>
        <div className="app-body">
          <div className="card-grid">
            {shown.map((n) => (
              <div key={n.id} className={`card${n.color !== "default" ? ` note-${n.color}` : ""}`} {...pressable(() => setOpen(n))}>
                {n.pinned && <Pin size={16} strokeWidth={1.6} className="pin" />}
                <h4>{n.title || t("Untitled note")}</h4>
                <p>{n.text || t("Empty note")}</p>
                <span className="muted" style={{ fontSize: 10.5, marginTop: "auto" }}>{!isMine(n) && n.owner ? `${t("Shared by {name}", { name: n.owner.name || n.owner.email })} · ` : ""}{fmtDate(n.updatedAt, "dateTimeLong")}</span>
              </div>
            ))}
          </div>
          {shown.length === 0 && <div className="empty"><NotebookPen size={34} strokeWidth={1.4} /><div>{q ? t("No notes match your search.") : t("No notes yet.")}</div></div>}
        </div>
      </div>
      {open && <NoteEditor note={open} allBooks={books} onClose={() => { setOpen(null); void load(); }} onDeleted={() => { setOpen(null); void load(); toast({ text: t("Note deleted") }); }} />}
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

  // The autosave timer runs a save made several keystrokes earlier, so it reads the fields from here, not from its closure.
  const latest = useRef({ title, color, pinned });
  latest.current = { title, color, pinned };
  /** True when saved (or nothing to save). */
  const save = useCallback(async (extra: Record<string, unknown> = {}): Promise<boolean> => {
    if (ro) return true;
    setStatus(t("Saving…"));
    const { title, color, pinned } = latest.current;
    try {
      await api(`notes/${note.id}`, { method: "PATCH", body: owner ? { title, html: ed.current?.innerHTML ?? "", color, pinned, ...extra } : { title, html: ed.current?.innerHTML ?? "" } });
      setStatus(t("Saved"));
      return true;
    } catch (e) { setStatus(t("Not saved: {error}", { error: (e as Error).message })); return false; }
  }, [note.id, owner, ro]);
  const schedule = () => { clearTimeout(timer.current); timer.current = setTimeout(() => void save(), 800); };
  const exec = (c: string, v?: string) => { ed.current?.focus(); document.execCommand(c, false, v); schedule(); };
  // A failed save keeps the editor open (with the reason shown), unless the person chooses to lose the changes.
  const close = async () => {
    clearTimeout(timer.current);
    if (await save() || await askConfirm(t("The note couldn't be saved. Close it and lose the changes?"), { title: "Not saved", ok: "Close without saving", danger: true })) onClose();
  };
  const box = useRef<HTMLDivElement>(null);
  const trap = useDialogFocus(box, () => void close());
  const bg = COLORS.find(([k]) => k === color)?.[1];

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && void close()}>
      <div ref={box} className="modal" style={{ maxWidth: 760, background: bg, color: color === "default" ? undefined : "#1f2329" }} role="dialog" aria-modal="true" aria-label={t("Edit note")} tabIndex={-1} onKeyDown={trap}>
        <div className="row">
          <input className="input" style={{ fontSize: 15, border: 0, background: "transparent", padding: 0 }} placeholder={t("Title")} value={title} readOnly={ro} onChange={(e) => { setTitle(e.target.value); schedule(); }} autoFocus={!note.title} />
          {owner && <button className="icon-btn" title={t("Share")} onClick={() => setSharing(!sharing)}><Share2 {...I} /></button>}
          {owner && <button className="icon-btn" title={pinned ? t("Unpin") : t("Pin")} onClick={() => { setPinned(!pinned); void save({ pinned: !pinned }); }}>{pinned ? <PinOff {...I} /> : <Pin {...I} />}</button>}
          <button className="icon-btn" title={t("Close")} onClick={() => void close()}><X {...I} /></button>
        </div>
        {!owner && note.owner && <div className="muted" style={{ fontSize: 12 }}>{t(ro ? "{name} shared this note with you to view." : "{name} shared this note with you to edit.", { name: note.owner.name || note.owner.email })}</div>}
        {sharing && <NoteSharing noteId={note.id} />}
        {!ro && <div className="fmtbar" style={{ padding: 0, border: 0 }}>
          <button title={t("Bold")} onClick={() => exec("bold")}><Bold {...I} /></button>
          <button title={t("Italic")} onClick={() => exec("italic")}><Italic {...I} /></button>
          <button title={t("Underline")} onClick={() => exec("underline")}><Underline {...I} /></button>
          <button title={t("Bulleted list")} onClick={() => exec("insertUnorderedList")}><List {...I} /></button>
          <button title={t("Numbered list")} onClick={() => exec("insertOrderedList")}><ListOrdered {...I} /></button>
          <button title={t("Link")} onClick={async () => { const u = await askPrompt(t("Link URL (https://…)")); if (u && /^https?:/i.test(u)) exec("createLink", u); }}><Link2 {...I} /></button>
        </div>}
        <div ref={ed} className="editor input" contentEditable={!ro} suppressContentEditableWarning style={{ minHeight: 260, background: "transparent" }} onInput={schedule} role="textbox" aria-multiline="true" aria-label={t("Note")} />
        <AppFiles kind="notes" id={note.id} readOnly={ro} />
        {!owner && <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="muted" style={{ fontSize: 11 }}>{status}</span>
          <button className="btn" onClick={async () => { if (await askConfirm(t("Remove this shared note from your list?"), { ok: "Remove", danger: true })) { clearTimeout(timer.current); try { await api(`notes/${note.id}/shares/me`, { method: "DELETE" }); onDeleted(); } catch (e) { setStatus(errText(e)); } } }}><UserMinus {...I} />{t("Remove from my notes")}</button>
        </div>}
        {owner && <div className="row" style={{ justifyContent: "space-between" }}>
          <label className="row muted" title={t("Remind me (notification and email)")} style={{ gap: 4 }}>
            <Bell size={16} strokeWidth={1.6} />
            <input className="input" style={{ width: "auto" }} type="datetime-local" value={remindAt ? toInput(remindAt) : ""} min={toInput(new Date())}
              onChange={(e) => { const d = e.target.value ? fromInput(e.target.value) : null; setRemindAt(d ? d.toISOString() : null); void save({ remindAt: d ? d.toISOString() : null }); }} />
          </label>
          <select className="input" style={{ width: "auto" }} title={t("Notebook")} value={notebook} onChange={async (e) => { const v = e.target.value === "__new" ? ((await askPrompt(t("New notebook name")))?.trim().slice(0, 60) ?? "") : e.target.value; if (v) { setNotebook(v); void save({ notebook: v }); } }}>
            {[...new Set([notebook, ...allBooks])].map((b) => <option key={b} value={b}>{bookName(b)}</option>)}
            <option value="__new">{t("New notebook…")}</option>
          </select>
          <div className="swatches" role="group" aria-label={t("Note colour")}>{COLORS.map(([k, c]) => <button type="button" key={k} title={t(COLOR_NAME[k] ?? k)} aria-label={t(COLOR_NAME[k] ?? k)} aria-pressed={color === k} className={`swatch${color === k ? " on" : ""}`} style={{ background: c }} onClick={() => { setColor(k); void save({ color: k }); }} />)}</div>
          <span className="muted" style={{ fontSize: 11 }}>{status}</span>
          <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Delete this note?"), { ok: "Delete", danger: true })) { clearTimeout(timer.current); try { await api(`notes/${note.id}`, { method: "DELETE" }); onDeleted(); } catch (e) { setStatus(errText(e)); } } }}><Trash2 {...I} />{t("Delete")}</button>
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
  const load = useCallback(() => { void api<Share[]>(`notes/${noteId}/shares`).then(setShares, (e: Error) => toast({ text: e.message, kind: "error" })); }, [noteId, toast]);
  useEffect(load, [load]);
  const [busy, setBusy] = useState(false);
  const add = async (addr: string, edit: boolean) => { if (busy) return; setBusy(true); try { await api(`notes/${noteId}/shares`, { body: { email: addr, canEdit: edit } }); setEmail(""); load(); } catch (e) { toast({ text: (e as Error).message, kind: "error" }); } finally { setBusy(false); } };
  return (
    <div style={{ display: "grid", gap: 6, border: "1px solid var(--border)", borderRadius: 8, padding: 10 }}>
      <form className="row" onSubmit={(e) => { e.preventDefault(); if (email.trim()) void add(email.trim(), canEdit); }}>
        <input className="input" type="email" placeholder={t("Colleague's email address")} value={email} onChange={(e) => setEmail(e.target.value)} />
        <select className="input" style={{ width: "auto" }} value={canEdit ? "edit" : "view"} onChange={(e) => setCanEdit(e.target.value === "edit")}><option value="view">{t("Can view")}</option><option value="edit">{t("Can edit")}</option></select>
        <button className="btn btn-primary" disabled={busy}>{t("Share")}</button>
      </form>
      {shares.length === 0 && <div className="muted" style={{ fontSize: 12 }}>{t("Only you can see this note.")}</div>}
      {shares.map((s) => (
        <div key={s.userId} className="row" style={{ justifyContent: "space-between" }}>
          <span>{s.name || s.email} <span className="muted">{s.email}</span></span>
          <span className="row">
            <select className="input" style={{ width: "auto" }} value={s.canEdit ? "edit" : "view"} onChange={(e) => void add(s.email, e.target.value === "edit")}><option value="view">{t("Can view")}</option><option value="edit">{t("Can edit")}</option></select>
            <button className="icon-btn sm" title={t("Stop sharing with {name}", { name: s.name || s.email })} onClick={async () => { if (!(await askConfirm(t("Stop sharing this note with {name}?", { name: s.name || s.email }), { title: "Stop sharing", ok: "Stop sharing", danger: true }))) return; try { await api(`notes/${noteId}/shares/${s.userId}`, { method: "DELETE" }); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } }}><X size={14} /></button>
          </span>
        </div>
      ))}
    </div>
  );
}
