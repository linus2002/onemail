"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, Bold, Pencil, Share2, UserMinus, Italic, Link2, List, ListOrdered, NotebookPen, Pin, PinOff, Plus, Search, Trash2, Underline, X } from "lucide-react";
import { api, ApiError } from "../api";
import { AppFiles } from "./AppFiles";
import { useDialogFocus, useToast, pressable } from "../mail/ui";
import { fmt as fmtDate, fromInput, num, toInput } from "../time";
import { askConfirm, askPrompt, errText, useUnsavedGuard } from "./dialogs";
import { useEmptyNames } from "./emptyNames";
import { fetchPages } from "./paging";
import { t } from "../i18n";

export interface Note { id: string; title: string; html: string; text: string; color: string; pinned: boolean; notebook: string; remindAt?: string | null; sourceMessageId: string | null; updatedAt: string; role?: "owner" | "editor" | "viewer"; owner?: { name: string; email: string } }
const COLORS: [string, string][] = [["default", "var(--bg)"], ["yellow", "#fff8d6"], ["green", "#e6f6ea"], ["blue", "#e7f0ff"], ["pink", "#fde8ef"], ["purple", "#f1e9fe"]];
const COLOR_NAME: Record<string, string> = { default: "Default", yellow: "Yellow", green: "Green", blue: "Blue", pink: "Pink", purple: "Purple" };
const I = { size: 18, strokeWidth: 1.6 } as const;
/** The person's own notes per page from the server (apps/routes.ts). */
const NOTES_PAGE = 500;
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
  /** The open note was just made with "New Note": closed untouched, it is removed again instead of left behind empty. */
  const [fresh, setFresh] = useState(false);
  /** The search the list was last loaded for (null until the first load succeeds). */
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const version = useRef(0); // a slow answer for an earlier search is dropped
  /** More notes than the app reads at once: only the first ones are listed. */
  const [truncated, setTruncated] = useState(false);
  const load = useCallback(() => {
    const v = ++version.current;
    // A page at a time (500 of the person's own notes per page), up to 5,000.
    return fetchPages<Note>(`notes${q ? `?q=${encodeURIComponent(q)}` : ""}`, NOTES_PAGE, 10, (n) => (n.role ?? "owner") === "owner")
      .then((r) => { if (v === version.current) { setNotes(r.items); setTruncated(r.truncated); setLoadedFor(q); } }, (e: Error) => { if (v === version.current) toast({ text: e.message, kind: "error" }); });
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
    if (n) { setFresh(false); setOpen(n); setBook(null); setOnly("all"); } else toast({ text: t("That note wasn't found. It may have been deleted.") });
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
      setFresh(true);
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
              <div key={n.id} className={`card${n.color !== "default" ? ` note-${n.color}` : ""}`} {...pressable(() => { setFresh(false); setOpen(n); })}>
                {n.pinned && <Pin size={16} strokeWidth={1.6} className="pin" />}
                <h4>{n.title || t("Untitled note")}</h4>
                <p>{n.text || t("Empty note")}</p>
                <span className="muted" style={{ fontSize: 10.5, marginTop: "auto" }}>{!isMine(n) && n.owner ? `${t("Shared by {name}", { name: n.owner.name || n.owner.email })} · ` : ""}{fmtDate(n.updatedAt, "dateTimeLong")}</span>
              </div>
            ))}
          </div>
          {truncated && shown.length > 0 && <div className="muted" style={{ padding: 10, fontSize: 12 }}>{t("Showing the first {n} notes. Search to find the others.", { n: num(NOTES_PAGE * 10) })}</div>}
          {shown.length === 0 && <div className="empty"><NotebookPen size={34} strokeWidth={1.4} /><div>{q ? t("No notes match your search.") : t("No notes yet.")}</div></div>}
        </div>
      </div>
      {open && <NoteEditor key={open.id} note={open} fresh={fresh} allBooks={books} onClose={() => { setOpen(null); void load(); }} onDeleted={() => { setOpen(null); void load(); toast({ text: t("Note deleted") }); }} />}
    </div>
  );
}

/**
 * Untouched new notes waiting to be removed after their editor went away. The removal waits a moment so that an editor
 * mounted again straight away (React's development double mount, StrictMode) cancels it instead of deleting the note
 * it is showing.
 */
const pendingDelete = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Text that couldn't be saved because the note was changed elsewhere, kept in this browser so it isn't lost when the
 * editor goes away (Back, switching app) before the person chose: offered again the next time the note opens.
 */
type Unsaved = { title: string; html: string; at: string };
const unsavedKey = (id: string) => `rm.note-unsaved.${id}`;
const readUnsaved = (id: string): Unsaved | null => {
  try { const v = JSON.parse(localStorage.getItem(unsavedKey(id)) ?? "null") as Unsaved | null; return v && typeof v.html === "string" && typeof v.title === "string" ? v : null; } catch { return null; }
};
const keepUnsaved = (id: string, v: Omit<Unsaved, "at">) => { try { localStorage.setItem(unsavedKey(id), JSON.stringify({ ...v, at: new Date().toISOString() })); } catch { /* storage full or blocked */ } };
const dropUnsaved = (id: string) => { try { localStorage.removeItem(unsavedKey(id)); } catch { /* storage unavailable */ } };

/**
 * A Streams group's shared note (GroupSpaces.tsx) in this editor: saved at `path` with the same conflict guard, edited by
 * every member; `footer` takes the place of the owner's and shared-note controls (it gets the save status).
 */
export type GroupNoteMode = { path: string; footer: (status: string) => React.ReactNode; onSaved?: (n: Note) => void };

export function NoteEditor({ note, fresh, allBooks, onClose, onDeleted, group }: { note: Note; fresh: boolean; allBooks: string[]; onClose: () => void; onDeleted: () => void; group?: GroupNoteMode }) {
  const path = group?.path ?? `notes/${note.id}`;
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
  // The body is kept here as well as in the editor, so a save that runs after the editor is gone (leaving the app
  // with Back, a timer firing late) still sends the text instead of an empty note.
  const html = useRef(note.html);
  useEffect(() => { html.current = note.html; if (ed.current) ed.current.innerHTML = note.html; }, [note.html]);
  /** Edits not saved yet (set on every change, cleared once a save that included them succeeds). */
  const dirty = useRef(false);
  const touched = useRef(false);
  /** Deleted, removed from my list, or already removed as an empty new note: leaving must not save or delete it again. */
  const gone = useRef(false);
  const edited = () => { dirty.current = true; touched.current = true; if (ed.current) html.current = ed.current.innerHTML; };

  // The autosave timer runs a save made several keystrokes earlier, so it reads the fields from here, not from its closure.
  const latest = useRef({ title, color, pinned });
  useEffect(() => { latest.current = { title, color, pinned }; });
  /**
   * The version this editor last loaded or saved: a save says so, and the server refuses it when someone else changed
   * the note since (a shared note open in two places), instead of the last save silently winning.
   */
  const base = useRef(note.updatedAt);
  /** Someone else changed the note since: nothing is saved until the person reloads it or keeps their own version. */
  const [conflict, setConflict] = useState(false);
  const conflicted = useRef(false);
  /** Text from an earlier visit that couldn't be saved (see readUnsaved), when it differs from the note now. */
  const [recovered, setRecovered] = useState<Unsaved | null>(() => {
    const v = ro ? null : readUnsaved(note.id);
    return v && (v.html !== note.html || v.title !== note.title) ? v : null;
  });
  /** Saves run one after another, so this editor's own saves never look like someone else's change. */
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  /** True when saved (or nothing to save). `force`: overwrite whatever changed elsewhere (the person chose to keep theirs). */
  const save = useCallback((extra: Record<string, unknown> = {}, force = false): Promise<boolean> => {
    const run = async (): Promise<boolean> => {
      if (ro) return true;
      if (conflicted.current && !force) { dirty.current = true; keepUnsaved(note.id, { title: latest.current.title, html: html.current }); return false; }
      setStatus(t("Saving…"));
      const { title, color, pinned } = latest.current;
      const body = html.current;
      dirty.current = false;
      try {
        const fields = owner ? { title, html: body, color, pinned, ...extra } : { title, html: body };
        const saved = await api<Note>(path, { method: "PATCH", body: force ? fields : { ...fields, baseUpdatedAt: base.current } });
        base.current = saved.updatedAt;
        group?.onSaved?.(saved);
        conflicted.current = false;
        setConflict(false);
        if (!dirty.current) dropUnsaved(note.id);
        setStatus(t("Saved"));
        return true;
      } catch (e) {
        dirty.current = true;
        if (e instanceof ApiError && e.status === 409) { conflicted.current = true; setConflict(true); setStatus(t("Not saved")); keepUnsaved(note.id, { title, html: body }); }
        else setStatus(t("Not saved: {error}", { error: errText(e) }));
        return false;
      }
    };
    const next = queue.current.then(run, run);
    queue.current = next;
    return next;
  }, [note.id, owner, ro, path, group]);
  /** Shows the version saved elsewhere (the person's own text is left on the clipboard first, when the browser allows). */
  const reloadLatest = async () => {
    try {
      const mine = ed.current?.innerText ?? "";
      if (mine.trim()) await navigator.clipboard?.writeText(`${latest.current.title}\n\n${mine}`).catch(() => undefined);
      // Also kept here, offered back below the latest version (the clipboard may be refused or overwritten).
      if (dirty.current) keepUnsaved(note.id, { title: latest.current.title, html: html.current });
      const fresh = await api<Note>(path);
      clearTimeout(timer.current);
      base.current = fresh.updatedAt;
      html.current = fresh.html;
      if (ed.current) ed.current.innerHTML = fresh.html;
      setTitle(fresh.title);
      latest.current = { ...latest.current, title: fresh.title };
      if (owner) { setColor(fresh.color); setPinned(fresh.pinned); latest.current = { title: fresh.title, color: fresh.color, pinned: fresh.pinned }; }
      dirty.current = false;
      conflicted.current = false;
      setConflict(false);
      const kept = readUnsaved(note.id);
      setRecovered(kept && (kept.html !== fresh.html || kept.title !== fresh.title) ? kept : null);
      setStatus(mine.trim() ? t("Latest version loaded. Your text was copied to the clipboard.") : t("Latest version loaded."));
    } catch (e) { setStatus(errText(e)); }
  };
  const schedule = () => { edited(); clearTimeout(timer.current); timer.current = setTimeout(() => void save(), 800); };
  const exec = (c: string, v?: string) => { ed.current?.focus(); document.execCommand(c, false, v); schedule(); };
  /** A note made with "New Note" and closed without anything in it. */
  const leftEmpty = () => fresh && !touched.current && !latest.current.title.trim() && !html.current.replace(/<[^>]*>|&nbsp;/g, "").trim();
  // Leaving without closing (Back, switching app): save what's pending, or remove the untouched new note.
  const live = useRef({ save, leftEmpty, path });
  useEffect(() => { live.current = { save, leftEmpty, path }; });
  useEffect(() => {
    // Shown again right after going away (development double mount): keep the note.
    const waiting = pendingDelete.get(note.id);
    if (waiting) { clearTimeout(waiting); pendingDelete.delete(note.id); }
    return () => {
      clearTimeout(timer.current);
      if (gone.current) return;
      if (live.current.leftEmpty()) {
        pendingDelete.set(note.id, setTimeout(() => { pendingDelete.delete(note.id); void api(live.current.path, { method: "DELETE" }).catch(() => undefined); }, 0));
      } else if (dirty.current) void live.current.save();
    };
  }, [note.id]);
  useUnsavedGuard(() => dirty.current);
  // A failed save keeps the editor open (with the reason shown), unless the person chooses to lose the changes.
  const close = async () => {
    clearTimeout(timer.current);
    if (leftEmpty()) {
      gone.current = true; // the unmount cleanup mustn't delete it a second time
      try { await api(path, { method: "DELETE" }); } catch { /* left behind empty: harmless */ }
      onClose();
      return;
    }
    if (await save() || await askConfirm(t("The note couldn't be saved. Close it and lose the changes?"), { title: "Not saved", ok: "Close without saving", danger: true })) { dirty.current = false; onClose(); }
  };
  const box = useRef<HTMLDivElement>(null);
  const trap = useDialogFocus(box, () => void close());
  const bg = COLORS.find(([k]) => k === color)?.[1];

  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && void close()}>
      <div ref={box} className={`modal${color === "default" ? "" : " note-colored"}`} style={{ maxWidth: 760, background: bg }} role="dialog" aria-modal="true" aria-label={t("Edit note")} tabIndex={-1} onKeyDown={trap}
        onChangeCapture={() => { touched.current = true; }} onDropCapture={() => { touched.current = true; }}>
        <div className="row">
          <input className="input" style={{ fontSize: 15, border: 0, background: "transparent", padding: 0 }} placeholder={t("Title")} value={title} readOnly={ro} onChange={(e) => { setTitle(e.target.value); latest.current = { ...latest.current, title: e.target.value }; schedule(); }} autoFocus={!note.title} />
          {owner && <button className="icon-btn" title={t("Share")} onClick={() => setSharing(!sharing)}><Share2 {...I} /></button>}
          {owner && <button className="icon-btn" title={pinned ? t("Unpin") : t("Pin")} onClick={() => { touched.current = true; setPinned(!pinned); void save({ pinned: !pinned }); }}>{pinned ? <PinOff {...I} /> : <Pin {...I} />}</button>}
          <button className="icon-btn" title={t("Close")} onClick={() => void close()}><X {...I} /></button>
        </div>
        {!owner && note.owner && <div className="muted" style={{ fontSize: 12 }}>{t(ro ? "{name} shared this note with you to view." : "{name} shared this note with you to edit.", { name: note.owner.name || note.owner.email })}</div>}
        {sharing && <NoteSharing noteId={note.id} />}
        {conflict && <div className="banner" role="alert">
          {t("This note was changed elsewhere. Reload to see the latest version, or keep your version to replace it.")}
          <div className="row" style={{ marginTop: 6 }}>
            <button className="btn" onClick={() => void reloadLatest()}>{t("Reload latest version")}</button>
            <button className="btn" onClick={() => void save({}, true)}>{t("Keep my version")}</button>
          </div>
        </div>}
        {recovered && !conflict && <div className="banner" role="status">
          {t("You have text from {when} that wasn't saved because this note was changed elsewhere.", { when: fmtDate(recovered.at) })}
          <div className="row" style={{ marginTop: 6 }}>
            <button className="btn" onClick={() => {
              // Back into the editor and saved over the current version: the person chose theirs.
              if (ed.current) ed.current.innerHTML = recovered.html;
              html.current = recovered.html;
              setTitle(recovered.title);
              latest.current = { ...latest.current, title: recovered.title };
              edited();
              setRecovered(null);
              void save({}, true);
            }}>{t("Restore my text")}</button>
            <button className="btn" onClick={() => { dropUnsaved(note.id); setRecovered(null); }}>{t("Discard it")}</button>
          </div>
        </div>}
        {!ro && <div className="fmtbar" style={{ padding: 0, border: 0 }}>
          <button title={t("Bold")} onClick={() => exec("bold")}><Bold {...I} /></button>
          <button title={t("Italic")} onClick={() => exec("italic")}><Italic {...I} /></button>
          <button title={t("Underline")} onClick={() => exec("underline")}><Underline {...I} /></button>
          <button title={t("Bulleted list")} onClick={() => exec("insertUnorderedList")}><List {...I} /></button>
          <button title={t("Numbered list")} onClick={() => exec("insertOrderedList")}><ListOrdered {...I} /></button>
          <button title={t("Link")} onClick={async () => { const u = await askPrompt(t("Link URL (https://…)")); if (u && /^https?:/i.test(u)) exec("createLink", u); }}><Link2 {...I} /></button>
        </div>}
        <div ref={ed} className="editor input" contentEditable={!ro} suppressContentEditableWarning style={{ minHeight: 260, background: "transparent" }} onInput={schedule} role="textbox" aria-multiline="true" aria-label={t("Note")} />
        {!group && <AppFiles kind="notes" id={note.id} readOnly={ro} />}
        {group && <div className="row" style={{ justifyContent: "space-between", flexWrap: "wrap" }}>{group.footer(status)}</div>}
        {!owner && !group && <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="muted" style={{ fontSize: 11 }}>{status}</span>
          <button className="btn" onClick={async () => { if (await askConfirm(t("Remove this shared note from your list?"), { ok: "Remove", danger: true })) { clearTimeout(timer.current); try { await api(`notes/${note.id}/shares/me`, { method: "DELETE" }); gone.current = true; dirty.current = false; onDeleted(); } catch (e) { setStatus(errText(e)); } } }}><UserMinus {...I} />{t("Remove from my notes")}</button>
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
          <div className="swatches" role="group" aria-label={t("Note colour")}>{COLORS.map(([k, c]) => <button type="button" key={k} title={t(COLOR_NAME[k] ?? k)} aria-label={t(COLOR_NAME[k] ?? k)} aria-pressed={color === k} className={`swatch${color === k ? " on" : ""}`} style={{ background: c }} onClick={() => { touched.current = true; setColor(k); void save({ color: k }); }} />)}</div>
          <span className="muted" style={{ fontSize: 11 }}>{status}</span>
          <button className="btn btn-danger" onClick={async () => { if (await askConfirm(t("Delete this note?"), { ok: "Delete", danger: true })) { clearTimeout(timer.current); try { await api(`notes/${note.id}`, { method: "DELETE" }); gone.current = true; dirty.current = false; onDeleted(); } catch (e) { setStatus(errText(e)); } } }}><Trash2 {...I} />{t("Delete")}</button>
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
  const add = async (addr: string, edit: boolean) => { if (busy) return; setBusy(true); try { await api(`notes/${noteId}/shares`, { body: { email: addr, canEdit: edit } }); setEmail(""); load(); } catch (e) { toast({ text: errText(e), kind: "error" }); } finally { setBusy(false); } };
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
